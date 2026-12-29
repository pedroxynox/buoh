/**
 * Los contratos del motor de señales `shadow` (ADR-0026 §3, §6 y §7; contratos de dominio, «Motor
 * `shadow`»), todos en su versión 1.0.0: las entradas del motor (`ShadowInput`), sus decisiones
 * (`ShadowDecision`), las señales (`SignalEvent`), el estado del servicio de cada minuto
 * (`ShadowEngineStatus`) y, desde el PR 7a de su §13, las posiciones (`ShadowPosition`). Las entradas
 * y las decisiones de una versión comparten una cadena: cada fila lleva su número, su hash y el de la
 * fila anterior (§6). Nada de esto es una orden: el modo es siempre `shadow` (ADR-0002).
 */
import { z } from 'zod';

import {
  BACKTEST_VERSIONS,
  backtestPositionStructuralSchema,
  checkPositionRules,
  placeSchema,
} from './backtest.js';
import { DATA_VIEW_TICK_FLAGS } from './data-view-event.js';
import { serviceHealthSchema } from './enums.js';
import { EVALUATION_LIVE_SYMBOLS } from './evaluation.js';
import { canonicalJson, deriveEventId, sha256Hex } from './identity.js';
import {
  isSortedUnique,
  nonEmptyStringSchema,
  nonNegativeIntegerSchema,
  sha256HexSchema,
  utcTimestampMsSchema,
  uuidV7Schema,
} from './scalars.js';
import { qualityProfileIdSchema, strategyContractSchema } from './strategy-definition.js';

export const SHADOW_SCHEMA_VERSION = '1.0.0';

/** La versión del motor que nombra cada decisión (ADR-0026 §6). */
export const SHADOW_ENGINE_VERSION = 'shadow-engine-1.0.0';

/** Las versiones que guarda cada decisión: las de la vista, el anfitrión, el evaluador y el motor. */
export const SHADOW_VERSIONS = {
  data_view: BACKTEST_VERSIONS.data_view,
  shadow_engine: SHADOW_ENGINE_VERSION,
  strategy_evaluator: BACKTEST_VERSIONS.strategy_evaluator,
  strategy_host: BACKTEST_VERSIONS.strategy_host,
} as const;

/**
 * Por qué se detiene una versión en `shadow` (ADR-0022 §7 y §10; ADR-0025 §9; ADR-0026 §4): las del
 * backtest (`BACKTEST_STOP_CAUSES`) y las que solo da `shadow`, `drift`, `integrity_incident`,
 * `log_not_derivable`, `owner_pause`, `profile_mismatch` y `schema_incompatible`, que vuelven solo a
 * mano, como `max_drawdown`.
 */
export const SHADOW_STOP_CAUSES = [
  'connection_lost',
  'data_stale',
  'drift',
  'event_gap_unresolved',
  'health_not_healthy',
  'integrity_incident',
  'log_not_derivable',
  'max_drawdown',
  'owner_pause',
  'pending_continuity',
  'profile_mismatch',
  'schema_incompatible',
] as const;

/**
 * Por qué queda omitida una señal o una salida en `shadow`: las detenciones de arriba, las demás del
 * backtest (`BACKTEST_OMIT_CAUSES`) salvo `window_closing`, porque `shadow` no cierra la ventana, y la
 * falta del motor (ADR-0026 §5).
 */
export const SHADOW_OMIT_CAUSES = [
  'candle_incomplete',
  'connection_lost',
  'contract_not_offered',
  'data_stale',
  'drift',
  'engine_unavailable',
  'event_gap_unresolved',
  'health_not_healthy',
  'integrity_incident',
  'log_not_derivable',
  'market_closed',
  'max_drawdown',
  'max_entries_per_day',
  'min_seconds_between_entries',
  'owner_pause',
  'pending_continuity',
  'profile_mismatch',
  'schedule_unknown',
  'schema_incompatible',
  'signal_expired',
  'signal_pending',
  'stop_loss_below_minimum',
  'take_profit_below_minimum',
] as const;

/** Por qué se cierra una posición en `shadow`: las del backtest salvo `window_close`. */
export const SHADOW_CLOSE_CAUSES = [
  'exit_rule',
  'expiry',
  'max_duration',
  'stop_loss',
  'stop_out',
  'take_profit',
] as const;

/**
 * La clase de un plazo del paso del tiempo (ADR-0024 §3; ADR-0026 §2 y §3), la de `nextDeadline`:
 * los datos más viejos que `max_data_age_ms`, el fin de la gracia de una reapertura, un cambio del
 * horario y el siguiente día UTC.
 */
export const SHADOW_DEADLINE_CLASSES = [
  'data_age',
  'reopen_grace',
  'schedule_change',
  'utc_day',
] as const;

/** Los registros de los lotes que recibe el anfitrión (ADR-0024 §4; ADR-0021 §4). */
export const SHADOW_BATCH_RECORD_CLASSES = [
  'contract_offer',
  'contract_quote',
  'contract_rejected',
  'trading_session',
] as const;

/**
 * La comprobación que falló en un incidente de integridad (ADR-0026 §2 y §5): el tamaño o el SHA-256
 * del objeto de un evento, el estado vivo contra el `LiveDerivationCheckpoint` de un segmento
 * cerrado, una fila ya registrada que sale distinta al volver a aplicar tras un reinicio y el hash
 * lógico de lo aplicado contra el de su segmento.
 */
export const SHADOW_INTEGRITY_CHECKS = [
  'event_object_sha256',
  'event_object_size',
  'live_checkpoint',
  'replayed_row',
  'segment_logical_sha256',
] as const;

const MAX_COUNT = Number.MAX_SAFE_INTEGER;
const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
const STAKE = '10';

const prefixedSha256Schema = z.string().regex(/^sha256:[0-9a-f]{64}$/u);
const sequenceSchema = z.string().regex(/^[A-Za-z0-9_]{1,64}$/u);
const logNumberSchema = z.number().int().min(1).max(999_999);
const centsSchema = z.number().int().min(-MAX_COUNT).max(MAX_COUNT);
const countSchema = z.number().int().min(1).max(MAX_COUNT);

const stopCauseSchema = z.enum(SHADOW_STOP_CAUSES);
const omitCauseSchema = z.enum(SHADOW_OMIT_CAUSES);

/**
 * La posición en el log de la secuencia en vivo de la versión: la del último evento de la vista
 * aplicado antes (ADR-0026 §3), por su segmento y su posición en `source_event_index`.
 */
const logPositionSchema = z.strictObject({
  sequence: sequenceSchema,
  log_number: logNumberSchema,
  segment_index: z.number().int().min(0).max(999_999),
  position: z.number().int().min(0).max(2_147_483_647),
});

/**
 * Las causas con las que el evaluador omite una señal pendiente (`omitPending`): una detención, la
 * falta del motor y su vencimiento. `signal_expired` solo la da esa omisión.
 */
const PENDING_OMIT_CAUSES: ReadonlySet<string> = new Set([
  ...SHADOW_STOP_CAUSES,
  'engine_unavailable',
  'signal_expired',
]);

/** Lo que lleva cada fila de la cadena de una versión (§6). */
const chainFields = {
  schema_version: z.literal(SHADOW_SCHEMA_VERSION),
  /** `deriveStrategyVersionId` de la versión en `shadow`, que incluye sus parámetros. */
  strategy_version_id: prefixedSha256Schema,
  /** Su número en la cadena de la versión, desde 0, sin saltos. */
  chain_number: nonNegativeIntegerSchema,
  /** `row_sha256` de la fila anterior; `null` en la primera. */
  previous_row_sha256: sha256HexSchema.nullable(),
  /** `deriveShadowRowSha256`: el SHA-256 de su JCS sin este campo ni `processed_at_utc`. */
  row_sha256: sha256HexSchema,
  /** `null` si todavía no se aplicó ningún evento de la vista. */
  log_position: logPositionSchema.nullable(),
  instant_utc: utcTimestampMsSchema,
};

/** Una acción del registro de la API (ADR-0022 §10): su evento del ciclo de vida y su hora. */
const apiActionFields = {
  /** El `event_id` de su `StrategyLifecycleEvent`. */
  lifecycle_event_id: uuidV7Schema,
  /** Su `recorded_at_utc` en la API. */
  api_recorded_at_utc: utcTimestampMsSchema,
};

/**
 * `ShadowInput` 1.0.0 (ADR-0026 §3): lo que el anfitrión recibe en `shadow` y no sale de la vista.
 * El motor la guarda antes de aplicarla.
 */
export const shadowInputStructuralSchema = z
  .discriminatedUnion('input', [
    z.strictObject({
      ...chainFields,
      /** El paso del tiempo, en el instante exacto de su plazo. */
      input: z.literal('time'),
      /** Las clases del plazo que caen en ese instante, en orden. */
      deadlines: z.array(z.enum(SHADOW_DEADLINE_CLASSES)).min(1).max(4),
    }),
    z.strictObject({
      ...chainFields,
      /** Un registro de los lotes, con su instante cuando el motor lo lee (§3). */
      input: z.literal('batch_record'),
      record: z.strictObject({
        record_class: z.enum(SHADOW_BATCH_RECORD_CLASSES),
        sequence: sequenceSchema,
        log_number: logNumberSchema,
        received_at_utc: utcTimestampMsSchema,
        /** El SHA-256 del JCS del registro, o de la incidencia `contract_rejected`. */
        record_sha256: sha256HexSchema,
      }),
    }),
    z.strictObject({
      ...chainFields,
      /** La promoción a `active` (ADR-0022 §10), la primera fila de la cadena. */
      input: z.literal('activation'),
      ...apiActionFields,
      /** Su arranque (ADR-0026 §2): los de la réplica de validación de la congelada, sin variantes. */
      start: z.strictObject({
        indicators_from_utc: utcTimestampMsSchema,
        execution: z.strictObject({
          latency_ms: z.number().int().min(0).max(5000),
          cost_scale: z.literal('1'),
        }),
      }),
    }),
    z.strictObject({
      ...chainFields,
      /** Una pausa del propietario o por deriva (ADR-0026 §4 y §7). */
      input: z.literal('pause'),
      ...apiActionFields,
      cause: z.enum(['drift', 'owner_pause']),
    }),
    z.strictObject({
      ...chainFields,
      /** La reanudación a mano del propietario (ADR-0026 §4). */
      input: z.literal('resume'),
      ...apiActionFields,
    }),
    z.strictObject({
      ...chainFields,
      /** La retirada de la versión (ADR-0022 §10). */
      input: z.literal('retirement'),
      ...apiActionFields,
    }),
    z.strictObject({
      ...chainFields,
      /** Un incidente de integridad o un log que no se deriva (ADR-0026 §2). */
      input: z.literal('integrity'),
      cause: z.enum(['integrity_incident', 'log_not_derivable']),
      /** La comprobación que falló, en un incidente de integridad; `null` si el log no se deriva. */
      failed_check: z.enum(SHADOW_INTEGRITY_CHECKS).nullable(),
    }),
    z.strictObject({
      ...chainFields,
      /**
       * La falta del motor (ADR-0026 §5): `instant_utc` es el del último evento aplicado antes, y el
       * intervalo va de su último registro durable a su reloj al volver.
       */
      input: z.literal('engine_unavailable'),
      unavailable_from_utc: utcTimestampMsSchema,
      unavailable_until_utc: utcTimestampMsSchema,
    }),
  ])
  .meta({ id: 'ShadowInput', title: 'ShadowInput' });

export type ShadowInput = z.infer<typeof shadowInputStructuralSchema>;

const decisionFields = {
  ...chainFields,
  versions: z.strictObject({
    data_view: z.literal(SHADOW_VERSIONS.data_view),
    shadow_engine: z.literal(SHADOW_VERSIONS.shadow_engine),
    strategy_evaluator: z.literal(SHADOW_VERSIONS.strategy_evaluator),
    strategy_host: z.literal(SHADOW_VERSIONS.strategy_host),
  }),
  /** El dato que decidió, como en `BacktestDecision`, o `null` si decidió otra entrada. */
  place: placeSchema.nullable(),
  quality_profile_id: qualityProfileIdSchema,
  quality_profile_sha256: sha256HexSchema,
  /** El esquema de la fuente del log (`source_schema_release` y su SHA-256, ADR-0004). */
  source_schema_release: nonEmptyStringSchema,
  source_schema_sha256: sha256HexSchema,
  /**
   * El reloj del motor al decidir, fuera del hash: mide el retraso entre el tick y la decisión. En
   * una fila de omisiones, el de la primera, no el de su escritura.
   */
  processed_at_utc: utcTimestampMsSchema,
};

/**
 * `ShadowDecision` 1.0.0 (ADR-0026 §6): cada decisión del evaluador en `shadow`, con lo que pide
 * `F2-REPLAY-001`. Las omisiones seguidas con la misma causa, de la misma decisión, van en una fila.
 */
export const shadowDecisionStructuralSchema = z
  .discriminatedUnion('decision', [
    z.strictObject({
      ...decisionFields,
      decision: z.literal('entrar'),
      cause: z.literal('entry_rule'),
      place: placeSchema,
      contract: strategyContractSchema,
      stake: z.literal(STAKE),
      purchase_utc: utcTimestampMsSchema,
      /** En `shadow` solo hay ticks, que entran con latencia: siempre vence. */
      signal_expires_utc: utcTimestampMsSchema,
    }),
    z.strictObject({
      ...decisionFields,
      decision: z.literal('salir'),
      cause: z.literal('exit_rule'),
      position_number: nonNegativeIntegerSchema,
    }),
    z.strictObject({
      ...decisionFields,
      decision: z.literal('liquidar'),
      cause: z.enum(SHADOW_CLOSE_CAUSES),
      position_number: nonNegativeIntegerSchema,
      contract: strategyContractSchema,
      result_cents: centsSchema,
    }),
    z.strictObject({
      ...decisionFields,
      decision: z.literal('omitir'),
      cause: omitCauseSchema,
      omitted: z.enum(['entrar', 'salir']),
      count: countSchema,
      last_instant_utc: utcTimestampMsSchema,
    }),
    z.strictObject({
      ...decisionFields,
      decision: z.literal('detener'),
      cause: stopCauseSchema,
    }),
    z.strictObject({
      ...decisionFields,
      decision: z.literal('reanudar'),
      cause: z.enum(['data_policy_met', 'owner_resume']),
    }),
  ])
  .meta({ id: 'ShadowDecision', title: 'ShadowDecision' });

export type ShadowDecision = z.infer<typeof shadowDecisionStructuralSchema>;

/** Una fila de la cadena de una versión: una entrada o una decisión. */
export type ShadowChainRow = ShadowInput | ShadowDecision;

/**
 * El hash de una fila de la cadena (ADR-0026 §6): el SHA-256 de su JCS sin `row_sha256` ni
 * `processed_at_utc`, que queda fuera para que la réplica dé el mismo hash.
 */
export function deriveShadowRowSha256(row: ShadowChainRow): string {
  const body = Object.fromEntries(
    Object.entries(row).filter(([key]) => key !== 'row_sha256' && key !== 'processed_at_utc'),
  );
  return sha256Hex(canonicalJson(body));
}

type Issue = (message: string, path: (number | string)[]) => void;

function checkChain(value: ShadowChainRow, issue: Issue): void {
  if ((value.chain_number === 0) !== (value.previous_row_sha256 === null)) {
    issue('Solo la primera fila de la cadena no tiene fila anterior.', ['previous_row_sha256']);
  }
  if (deriveShadowRowSha256(value) !== value.row_sha256) {
    issue('row_sha256 es el hash de la fila.', ['row_sha256']);
  }
}

export const shadowInputSchema = shadowInputStructuralSchema.superRefine((value, context) => {
  const issue: Issue = (message, path) => {
    context.addIssue({ code: 'custom', message, path });
  };
  checkChain(value, issue);
  if ((value.input === 'activation') !== (value.chain_number === 0)) {
    issue('La activación es la primera fila de la cadena, y solo ella.', ['chain_number']);
  }
  switch (value.input) {
    case 'time':
      if (!isSortedUnique(value.deadlines)) {
        issue('deadlines va en orden, sin repetir.', ['deadlines']);
      }
      break;
    case 'batch_record':
      if (value.instant_utc < value.record.received_at_utc) {
        issue('Un registro de los lotes no vale antes de su recepción.', ['instant_utc']);
      }
      break;
    case 'activation':
    case 'pause':
    case 'resume':
    case 'retirement':
      if (value.instant_utc < value.api_recorded_at_utc) {
        issue('Una acción de la API no vale antes de su hora en la API.', ['instant_utc']);
      }
      if (
        value.input === 'activation' &&
        Date.parse(value.start.indicators_from_utc) >
          Date.parse(value.api_recorded_at_utc) - 7 * DAY_MS
      ) {
        issue('Los indicadores arrancan al menos 7 días antes de la activación.', [
          'start',
          'indicators_from_utc',
        ]);
      }
      break;
    case 'integrity':
      if ((value.cause === 'integrity_incident') !== (value.failed_check !== null)) {
        issue('Solo un incidente de integridad nombra la comprobación que falló.', [
          'failed_check',
        ]);
      }
      break;
    case 'engine_unavailable':
      if (!(value.unavailable_from_utc < value.unavailable_until_utc)) {
        issue('La falta del motor no es un intervalo vacío.', ['unavailable_until_utc']);
      }
      if (value.unavailable_until_utc < value.instant_utc) {
        issue('La vuelta del motor no es anterior al instante.', ['unavailable_until_utc']);
      }
      break;
  }
});

export const shadowDecisionSchema = shadowDecisionStructuralSchema.superRefine((value, context) => {
  const issue: Issue = (message, path) => {
    context.addIssue({ code: 'custom', message, path });
  };
  checkChain(value, issue);
  if (value.chain_number === 0) {
    issue('La primera fila de la cadena es la activación.', ['chain_number']);
  }
  const place = value.place;
  if (place !== null) {
    const position = value.log_position;
    if (position?.sequence !== place.sequence || position.log_number !== place.log_number) {
      issue('Una decisión que tomó un dato está en el log de ese dato.', ['log_position']);
    }
  }
  if (value.decision === 'omitir') {
    const last = value.last_instant_utc;
    if (value.count === 1 ? last !== value.instant_utc : !(last >= value.instant_utc)) {
      issue('last_instant_utc es instant_utc con una omisión, y no anterior con varias.', [
        'last_instant_utc',
      ]);
    }
  }
  if (value.decision === 'entrar') {
    if (value.purchase_utc < value.place.source_time_utc) {
      issue('La compra no es anterior al tick que decidió.', ['purchase_utc']);
    }
    if (!(value.signal_expires_utc > value.purchase_utc)) {
      issue('La señal vence después de la compra.', ['signal_expires_utc']);
    }
  }
});

/** Una fila de la cadena por su número, nunca la 0, y su hash. */
const chainRefSchema = z.strictObject({
  chain_number: z.number().int().min(1).max(MAX_COUNT),
  row_sha256: sha256HexSchema,
});

/**
 * El valor de un indicador en el texto decimal más corto que representa su binario64 (ADR-0026 §6),
 * sin exponente, sin ceros finales ni `-0`; `null` si todavía no tiene valor. Que sea el más corto
 * lo comprueba `signalEventSchema` con `shortestDecimal`.
 */
const indicatorValueSchema = z
  .string()
  .max(400)
  .regex(/^(?:-?(?:[1-9][0-9]*(?:\.[0-9]*[1-9])?|0\.[0-9]*[1-9])|0)$/u)
  .nullable();

/**
 * El texto decimal más corto que representa un binario64 finito, sin exponente: el de
 * `Number.prototype.toString` (ECMA-262, `Number::toString`), con el exponente desarrollado.
 */
export function shortestDecimal(value: number): string {
  if (!Number.isFinite(value)) {
    throw new RangeError('Solo un binario64 finito tiene un texto decimal.');
  }
  const text = String(value);
  const match = /^(-?)([0-9])(?:\.([0-9]+))?e([+-][0-9]+)$/u.exec(text);
  if (match === null) {
    return text;
  }
  const [, sign = '', lead = '', fraction = '', exponentText = ''] = match;
  const exponent = Number(exponentText);
  const digits = lead + fraction;
  return exponent < 0
    ? `${sign}0.${'0'.repeat(-exponent - 1)}${digits}`
    : `${sign}${digits}${'0'.repeat(exponent - fraction.length)}`;
}

/**
 * `SignalEvent` 1.0.0 (ADR-0026 §6; `F2-SIGNAL-001`; seguridad y rigor §7): una por cada `entrar` y
 * una por cada fila de omisiones de `entrar`, con los datos de la primera.
 */
export const signalEventStructuralSchema = z
  .strictObject({
    schema_version: z.literal(SHADOW_SCHEMA_VERSION),
    /** `deriveSignalEventId`: `sha256:` y el SHA-256 de su JCS sin este campo. */
    signal_id: prefixedSha256Schema,
    strategy: z.strictObject({
      strategy_id: z.string().regex(/^[a-z0-9][a-z0-9_-]{2,63}$/u),
      semantic_version: z
        .string()
        .regex(/^(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})$/u),
      /** La versión en `shadow`. */
      version_id: prefixedSha256Schema,
    }),
    /** La decisión `entrar` u `omitir` de la que sale, por su número y su hash en la cadena. */
    decision: chainRefSchema,
    /**
     * En la omisión de una señal pendiente (`omitPending` del evaluador), el `entrar` que la dio;
     * `null` en una señal emitida y en una omisión de una entrada que no llegó a darse.
     */
    entry: chainRefSchema.nullable(),
    symbol: z.enum(EVALUATION_LIVE_SYMBOLS),
    /** El instante de la decisión; con varias omisiones, el de la primera. */
    instant_utc: utcTimestampMsSchema,
    last_instant_utc: utcTimestampMsSchema,
    count: countSchema,
    /**
     * El tick que decidió la señal, y su compra y su vencimiento (ADR-0024 §6): los de su `entrar`,
     * o, en una entrada que no llegó a darse, los que habría tenido.
     */
    tick: placeSchema,
    purchase_utc: utcTimestampMsSchema,
    expires_utc: utcTimestampMsSchema,
    contract: strategyContractSchema,
    /** El valor de cada indicador de la definición, en su orden, en la decisión que dio la señal. */
    condition: z.strictObject({
      indicator_values: z.array(indicatorValueSchema).min(1).max(6),
    }),
    /** La salud y la antigüedad, las de `instant_utc`; las marcas, las de `tick`. */
    quality: z.strictObject({
      service_health: serviceHealthSchema,
      /** Del último dato a `instant_utc`; `null` sin ningún dato todavía. */
      data_age_ms: nonNegativeIntegerSchema.nullable(),
      /** En orden. */
      tick_flags: z.array(z.enum(DATA_VIEW_TICK_FLAGS)),
    }),
    execution_mode: z.literal('shadow'),
    /** El informe de evidencia (`deriveEvidenceReportId`) y la entrada de auditoría de la aprobación. */
    evidence: z.strictObject({
      report_id: prefixedSha256Schema,
      approval_audit_event_id: uuidV7Schema,
    }),
    emission: z.enum(['emitted', 'omitted']),
    omit_cause: omitCauseSchema.nullable(),
  })
  .meta({ id: 'SignalEvent', title: 'SignalEvent' });

export const signalEventSchema = signalEventStructuralSchema.superRefine((value, context) => {
  const issue: Issue = (message, path) => {
    context.addIssue({ code: 'custom', message, path });
  };
  if (deriveSignalEventId(value) !== value.signal_id) {
    issue('signal_id es la identidad de la señal.', ['signal_id']);
  }
  if (value.emission === 'emitted') {
    if (value.omit_cause !== null || value.count !== 1 || value.entry !== null) {
      issue('Una señal emitida es una sola, sin causa de omisión ni otra entrada.', ['emission']);
    }
  } else {
    if (value.omit_cause === null) {
      issue('Una señal omitida lleva su causa.', ['omit_cause']);
    }
    if (value.entry !== null && !(value.entry.chain_number < value.decision.chain_number)) {
      issue('El entrar de una señal pendiente va antes de su omisión.', ['entry', 'chain_number']);
    }
    const cause = value.omit_cause;
    if (
      cause !== null &&
      (value.entry !== null ? !PENDING_OMIT_CAUSES.has(cause) : cause === 'signal_expired')
    ) {
      issue('Solo una señal pendiente se omite así, y cita su entrar.', ['entry']);
    }
  }
  const last = value.last_instant_utc;
  if (value.count === 1 ? last !== value.instant_utc : !(last >= value.instant_utc)) {
    issue('last_instant_utc es instant_utc con una señal, y no anterior con varias.', [
      'last_instant_utc',
    ]);
  }
  if (value.tick.sequence !== value.symbol) {
    issue('El tick es de la secuencia del símbolo.', ['tick', 'sequence']);
  }
  if (value.purchase_utc < value.tick.source_time_utc) {
    issue('La compra no es anterior al tick que decidió.', ['purchase_utc']);
  }
  if (!(value.expires_utc > value.purchase_utc)) {
    issue('La señal vence después de la compra.', ['expires_utc']);
  }
  value.condition.indicator_values.forEach((text, index) => {
    const number = text === null ? 0 : Number(text);
    if (text !== null && (!Number.isFinite(number) || shortestDecimal(number) !== text)) {
      issue('Cada valor es el texto decimal más corto de su binario64.', [
        'condition',
        'indicator_values',
        index,
      ]);
    }
  });
  if (!isSortedUnique(value.quality.tick_flags)) {
    issue('tick_flags va en orden, sin repetir.', ['quality', 'tick_flags']);
  }
});

export type SignalEvent = z.infer<typeof signalEventStructuralSchema>;

/** La identidad de una señal: `sha256:` y el SHA-256 de su JCS sin `signal_id`. */
export function deriveSignalEventId(signal: SignalEvent): `sha256:${string}` {
  return deriveEventId(
    Object.fromEntries(Object.entries(signal).filter(([key]) => key !== 'signal_id')),
  );
}

const backtestPosition = backtestPositionStructuralSchema.shape;

/** El número de una fila de la cadena que es una decisión: nunca la 0, que es la activación. */
const decisionNumberSchema = z.number().int().min(1).max(MAX_COUNT);

/**
 * `ShadowPosition` 1.0.0 (ADR-0026 §7; `F2-POSITION-001`; precisión del PR 7a de su §13): cada
 * posición hipotética de una versión en `shadow`, nunca una orden (ADR-0002). Tiene los campos de
 * `BacktestPosition` (ADR-0024 §10), con sus reglas (`checkPositionRules`), y sus decisiones `entrar`
 * y `liquidar` por su número y su hash en la cadena de la versión, y la señal emitida de su
 * `entrar`. `shadow` no cierra la ventana.
 */
export const shadowPositionStructuralSchema = z
  .strictObject({
    ...backtestPosition,
    schema_version: z.literal(SHADOW_SCHEMA_VERSION),
    /** Su `entrar`, por su número en la cadena de la versión. */
    entry_decision_number: decisionNumberSchema,
    /** Su `liquidar`. */
    close_decision_number: decisionNumberSchema,
    exit: z.strictObject({ ...backtestPosition.exit.shape, cause: z.enum(SHADOW_CLOSE_CAUSES) }),
    liquidated_at_window_close: z.literal(false),
    /** La versión en `shadow`. */
    strategy_version_id: prefixedSha256Schema,
    /** El `row_sha256` de su `entrar`. */
    entry_row_sha256: sha256HexSchema,
    /** El `row_sha256` de su `liquidar`. */
    close_row_sha256: sha256HexSchema,
    /** La señal emitida de su `entrar` (`deriveSignalEventId`). */
    signal_id: prefixedSha256Schema,
  })
  .meta({ id: 'ShadowPosition', title: 'ShadowPosition' });

export const shadowPositionSchema = shadowPositionStructuralSchema.superRefine((value, context) => {
  checkPositionRules(value, (message, path) => {
    context.addIssue({ code: 'custom', message, path });
  });
});

export type ShadowPosition = z.infer<typeof shadowPositionStructuralSchema>;

/**
 * `ShadowEngineStatus` 1.0.0 (ADR-0026 §6; `F2-SHADOW-001`): el estado del servicio de cada minuto,
 * que muestra la web.
 */
export const shadowEngineStatusStructuralSchema = z
  .strictObject({
    schema_version: z.literal(SHADOW_SCHEMA_VERSION),
    engine_version: z.literal(SHADOW_ENGINE_VERSION),
    execution_mode: z.literal('shadow'),
    /** El minuto que describe, desde su segundo 0; se guarda cuando termina. */
    minute_utc: utcTimestampMsSchema,
    recorded_at_utc: utcTimestampMsSchema,
    /** La última posición aplicada de cada secuencia que lee, en orden; `null` sin ninguna. */
    sequences: z
      .array(
        z.strictObject({
          sequence: sequenceSchema,
          last_applied: logPositionSchema.omit({ sequence: true }).nullable(),
        }),
      )
      .max(8),
    /** El retraso entre el instante y `processed_at_utc` de las decisiones del minuto; `null` sin ellas. */
    delay_ms: z
      .strictObject({
        decisions: countSchema,
        /** Redondeado al milisegundo, al par. */
        mean: nonNegativeIntegerSchema,
        max: nonNegativeIntegerSchema,
      })
      .nullable(),
    /** Cada versión que sigue, en orden de `strategy_version_id`. */
    versions: z
      .array(
        z.strictObject({
          strategy_version_id: prefixedSha256Schema,
          running: z.boolean(),
          /** Las causas abiertas de su detención, en orden; vacías en marcha. */
          stop_causes: z.array(stopCauseSchema),
          /** Tras un incidente de integridad, cada comprobación que falló y si vuelve a pasar. */
          integrity_checks: z.array(
            z.strictObject({
              check: z.enum(SHADOW_INTEGRITY_CHECKS),
              passes_again: z.boolean(),
            }),
          ),
        }),
      )
      .max(10),
  })
  .meta({ id: 'ShadowEngineStatus', title: 'ShadowEngineStatus' });

export const shadowEngineStatusSchema = shadowEngineStatusStructuralSchema.superRefine(
  (value, context) => {
    const issue: Issue = (message, path) => {
      context.addIssue({ code: 'custom', message, path });
    };
    if (!value.minute_utc.endsWith(':00.000Z')) {
      issue('minute_utc empieza en su segundo 0.', ['minute_utc']);
    }
    if (Date.parse(value.recorded_at_utc) < Date.parse(value.minute_utc) + MINUTE_MS) {
      issue('El estado de un minuto se guarda cuando termina.', ['recorded_at_utc']);
    }
    if (!isSortedUnique(value.sequences.map((item) => item.sequence))) {
      issue('sequences va en orden, sin repetir.', ['sequences']);
    }
    if (value.delay_ms !== null && value.delay_ms.mean > value.delay_ms.max) {
      issue('El retraso medio no pasa del mayor.', ['delay_ms', 'mean']);
    }
    if (!isSortedUnique(value.versions.map((item) => item.strategy_version_id))) {
      issue('versions va en orden de strategy_version_id, sin repetir.', ['versions']);
    }
    value.versions.forEach((version, index) => {
      if (!isSortedUnique(version.stop_causes)) {
        issue('stop_causes va en orden, sin repetir.', ['versions', index, 'stop_causes']);
      }
      if (version.running !== (version.stop_causes.length === 0)) {
        issue('Una versión en marcha no tiene causas abiertas, y una detenida sí.', [
          'versions',
          index,
          'running',
        ]);
      }
      if (!isSortedUnique(version.integrity_checks.map((item) => item.check))) {
        issue('integrity_checks va en orden de check, sin repetir.', [
          'versions',
          index,
          'integrity_checks',
        ]);
      }
      if (
        version.stop_causes.includes('integrity_incident') !==
        version.integrity_checks.length > 0
      ) {
        issue('Solo un incidente de integridad abierto nombra sus comprobaciones.', [
          'versions',
          index,
          'integrity_checks',
        ]);
      }
    });
  },
);

export type ShadowEngineStatus = z.infer<typeof shadowEngineStatusStructuralSchema>;
export type ShadowStopCause = (typeof SHADOW_STOP_CAUSES)[number];
export type ShadowOmitCause = (typeof SHADOW_OMIT_CAUSES)[number];
export type ShadowIntegrityCheck = (typeof SHADOW_INTEGRITY_CHECKS)[number];
