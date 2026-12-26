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
import { ownerTextSchema } from './evaluation.js';
import {
  compareUtc,
  nonNegativeIntegerSchema,
  sha256HexSchema,
  utcTimestampMsSchema,
  uuidV7Schema,
} from './scalars.js';
import {
  SHADOW_CLOSE_CAUSES,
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

export type SignalsEngine = z.infer<typeof signalsEngineSchema>;
export type Signals = z.infer<typeof signalsSchema>;
export type StrategyEngineLog = z.infer<typeof strategyEngineLogSchema>;
export type SignalsEngineEvents = z.infer<typeof signalsEngineEventsSchema>;
export type StrategyAction = z.infer<typeof strategyActionSchema>;
export type StrategyActionRequest = z.infer<typeof strategyActionRequestSchema>;
export type StrategyActionName = (typeof STRATEGY_ACTIONS)[number];
export type ShadowManualStopCause = (typeof SHADOW_MANUAL_STOP_CAUSES)[number];
