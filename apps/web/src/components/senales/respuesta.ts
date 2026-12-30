/**
 * La forma de las respuestas de las rutas de las señales (ADR-0026 §4 y §6; PR 5 de su §13;
 * contratos de dominio, «Mensajes de la API»), comprobada en el navegador antes de dibujarla, como
 * las del Laboratorio (CONTRIBUTING, «Reglas de implementación»): el estado del motor
 * (`SignalsEngine`), las señales (`Signals`), el registro de una versión (`StrategyEngineLog`), los
 * eventos de la Auditoría (`SignalsEngineEvents`) y la respuesta de una acción del propietario
 * (`StrategyAction`). No usa los esquemas de `@buoh/contracts`, cuya entrada principal carga módulos
 * de Node, y repite su forma: objetos estrictos y los valores y formatos de cada campo. De sus reglas
 * entre campos repite las que la vista necesita para no engañar: el orden de cada lista, del que sale
 * si una señal sigue vigente, una lista cortada solo si está llena, una versión en marcha sin causas
 * y una detenida con ellas, una señal emitida sin causa de omisión, la activación en la fila 0 y la
 * acción con su estado. No comprueba la identidad de una señal ni las demás, que comprueba la API.
 * Lo que no pasa es una respuesta inesperada. `test/senales.test.tsx` las contrasta con los esquemas.
 */
import type {
  ShadowEngineStatus,
  ShadowRegistryEntry,
  SignalEvent,
  Signals,
  SignalsEngine,
  SignalsEngineEvents,
  StrategyAction,
  StrategyActionName,
  StrategyEngineLog,
} from '@buoh/contracts';
import { isContract } from '../laboratorio/respuesta';

/** Los topes de las listas (`SIGNALS_MAX`, `STRATEGY_ENGINE_LOG_MAX` y `SIGNALS_ENGINE_EVENTS_MAX`). */
export const SIGNALS_MAX = 100;
export const STRATEGY_ENGINE_LOG_MAX = 200;
export const SIGNALS_ENGINE_EVENTS_MAX = 200;
/** Lo más viejo que puede ser el último estado del motor para estar al día (`SIGNALS_ENGINE_STATUS_FRESH_MS`). */
export const SIGNALS_ENGINE_STATUS_FRESH_MS = 180_000;

const UTC_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
const SHA256 = /^[0-9a-f]{64}$/u;
const PREFIXED = /^sha256:[0-9a-f]{64}$/u;
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const SEQUENCE = /^[A-Za-z0-9_]{1,64}$/u;
const STRATEGY_ID = /^[a-z0-9][a-z0-9_-]{2,63}$/u;
const SEMANTIC_VERSION = /^(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})$/u;
const REASON = /^[a-z][a-z0-9_]{0,63}$/u;
/** El valor de un indicador en su texto decimal (`indicatorValueSchema`). */
const INDICATOR_VALUE = /^(?:-?(?:[1-9][0-9]*(?:\.[0-9]*[1-9])?|0\.[0-9]*[1-9])|0)$/u;
const MAX_COUNT = Number.MAX_SAFE_INTEGER;

type StopCause = ShadowEngineStatus['versions'][number]['stop_causes'][number];
type IntegrityCheck = ShadowEngineStatus['versions'][number]['integrity_checks'][number]['check'];
type OmitCause = NonNullable<SignalEvent['omit_cause']>;
type CloseCause = Extract<ShadowRegistryEntry, { kind: 'liquidar' }>['cause'];

export const STOP_CAUSES = {
  connection_lost: true,
  data_stale: true,
  drift: true,
  event_gap_unresolved: true,
  health_not_healthy: true,
  integrity_incident: true,
  log_not_derivable: true,
  max_drawdown: true,
  owner_pause: true,
  pending_continuity: true,
  profile_mismatch: true,
  schema_incompatible: true,
} as const satisfies Record<StopCause, true>;

/** Las que vuelven solo a mano (`SHADOW_MANUAL_STOP_CAUSES`). */
export const MANUAL_STOP_CAUSES = {
  drift: true,
  integrity_incident: true,
  log_not_derivable: true,
  max_drawdown: true,
  owner_pause: true,
  profile_mismatch: true,
  schema_incompatible: true,
} as const satisfies Partial<Record<StopCause, true>>;

export const OMIT_CAUSES = {
  candle_incomplete: true,
  connection_lost: true,
  contract_not_offered: true,
  data_stale: true,
  drift: true,
  engine_unavailable: true,
  event_gap_unresolved: true,
  health_not_healthy: true,
  integrity_incident: true,
  log_not_derivable: true,
  market_closed: true,
  max_drawdown: true,
  max_entries_per_day: true,
  min_seconds_between_entries: true,
  owner_pause: true,
  pending_continuity: true,
  profile_mismatch: true,
  schedule_unknown: true,
  schema_incompatible: true,
  signal_expired: true,
  signal_pending: true,
  stop_loss_below_minimum: true,
  take_profit_below_minimum: true,
} as const satisfies Record<OmitCause, true>;

export const INTEGRITY_CHECKS = {
  event_object_sha256: true,
  event_object_size: true,
  live_checkpoint: true,
  replayed_row: true,
  segment_logical_sha256: true,
} as const satisfies Record<IntegrityCheck, true>;

export const CLOSE_CAUSES = {
  exit_rule: true,
  expiry: true,
  max_duration: true,
  stop_loss: true,
  stop_out: true,
  take_profit: true,
} as const satisfies Record<CloseCause, true>;

const HEALTH = {
  starting: true,
  healthy: true,
  degraded: true,
  recovering: true,
  paused: true,
  failed: true,
} as const satisfies Record<SignalEvent['quality']['service_health'], true>;

const TICK_FLAGS = { after_unrecorded: true, delivery_delayed: true } as const satisfies Record<
  SignalEvent['quality']['tick_flags'][number],
  true
>;

const SYMBOLS = { R_100: true, frxXAUUSD: true } as const satisfies Record<
  SignalEvent['symbol'],
  true
>;

/** Las clases de fila de la Auditoría (`SIGNALS_ENGINE_EVENT_KINDS`). */
export const ENGINE_EVENT_KINDS = {
  activation: true,
  detener: true,
  engine_unavailable: true,
  integrity: true,
  reanudar: true,
  retirement: true,
} as const satisfies Partial<Record<ShadowRegistryEntry['kind'], true>>;

/** El estado y el motivo del evento de cada acción (`STRATEGY_ACTION_EVENTS`). */
const ACTION_EVENTS = {
  pause: { state: 'paused', reason: 'paused' },
  resume: { state: 'active', reason: 'resumed' },
  retire: { state: 'retired', reason: 'retired' },
} as const satisfies Record<StrategyActionName, { state: string; reason: string }>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactly(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value).sort();
  return own.length === keys.length && [...keys].sort().every((key, index) => own[index] === key);
}

function isKeyOf<T extends object>(table: T, value: unknown): value is keyof T {
  return typeof value === 'string' && Object.hasOwn(table, value);
}

function matches(pattern: RegExp, value: unknown): value is string {
  return typeof value === 'string' && pattern.test(value);
}

/** Un instante UTC real con milisegundos, que se vuelve a escribir idéntico (`UtcTimestampMs`). */
function isUtc(value: unknown): value is string {
  if (!matches(UTC_MS, value)) {
    return false;
  }
  const parsed = new Date(value);
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString() === value;
}

function isInteger(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function isListOf(value: unknown, max: number, item: (entry: unknown) => boolean): boolean {
  return Array.isArray(value) && value.length <= max && value.every(item);
}

function isPosition(value: unknown): boolean {
  return (
    isRecord(value) &&
    hasExactly(value, ['log_number', 'segment_index', 'position']) &&
    isInteger(value.log_number, 1, 999_999) &&
    isInteger(value.segment_index, 0, 999_999) &&
    isInteger(value.position, 0, 2_147_483_647)
  );
}

function isStatusVersion(value: unknown): boolean {
  if (
    !isRecord(value) ||
    !hasExactly(value, ['strategy_version_id', 'running', 'stop_causes', 'integrity_checks']) ||
    !matches(PREFIXED, value.strategy_version_id) ||
    typeof value.running !== 'boolean' ||
    !isListOf(value.stop_causes, 12, (cause) => isKeyOf(STOP_CAUSES, cause)) ||
    !isListOf(
      value.integrity_checks,
      5,
      (check) =>
        isRecord(check) &&
        hasExactly(check, ['check', 'passes_again']) &&
        isKeyOf(INTEGRITY_CHECKS, check.check) &&
        typeof check.passes_again === 'boolean',
    )
  ) {
    return false;
  }
  const causes = value.stop_causes as readonly string[];
  const checks = value.integrity_checks as readonly unknown[];
  // Lo que la vista dice de cada versión: en marcha sin causas, y las comprobaciones solo con un
  // incidente de integridad abierto.
  return (
    value.running === (causes.length === 0) &&
    causes.includes('integrity_incident') === checks.length > 0
  );
}

/** El estado del motor de un minuto (`ShadowEngineStatus` 1.0.0). */
export function isEngineStatus(value: unknown): value is ShadowEngineStatus {
  return (
    isRecord(value) &&
    hasExactly(value, [
      'schema_version',
      'engine_version',
      'execution_mode',
      'minute_utc',
      'recorded_at_utc',
      'sequences',
      'delay_ms',
      'versions',
    ]) &&
    value.schema_version === '1.0.0' &&
    value.engine_version === 'shadow-engine-1.0.0' &&
    value.execution_mode === 'shadow' &&
    isUtc(value.minute_utc) &&
    isUtc(value.recorded_at_utc) &&
    isListOf(
      value.sequences,
      8,
      (item) =>
        isRecord(item) &&
        hasExactly(item, ['sequence', 'last_applied']) &&
        matches(SEQUENCE, item.sequence) &&
        (item.last_applied === null || isPosition(item.last_applied)),
    ) &&
    (value.delay_ms === null ||
      (isRecord(value.delay_ms) &&
        hasExactly(value.delay_ms, ['decisions', 'mean', 'max']) &&
        isInteger(value.delay_ms.decisions, 1, MAX_COUNT) &&
        isInteger(value.delay_ms.mean, 0, MAX_COUNT) &&
        isInteger(value.delay_ms.max, 0, MAX_COUNT))) &&
    isListOf(value.versions, 10, isStatusVersion)
  );
}

/** La respuesta de `GET /api/v1/senales/motor`, o `null` si no tiene su forma. */
export function readSignalsEngine(value: unknown): SignalsEngine | null {
  if (
    !isRecord(value) ||
    !hasExactly(value, ['read_at_utc', 'status']) ||
    !isUtc(value.read_at_utc) ||
    !(value.status === null || isEngineStatus(value.status))
  ) {
    return null;
  }
  return value as unknown as SignalsEngine;
}

function isChainRef(value: unknown): boolean {
  return (
    isRecord(value) &&
    hasExactly(value, ['chain_number', 'row_sha256']) &&
    isInteger(value.chain_number, 1, MAX_COUNT) &&
    matches(SHA256, value.row_sha256)
  );
}

function isPlace(value: unknown): boolean {
  return (
    isRecord(value) &&
    hasExactly(value, ['sequence', 'log_number', 'observation_id', 'source_time_utc']) &&
    matches(SEQUENCE, value.sequence) &&
    isInteger(value.log_number, 1, 999_999) &&
    matches(UUID_V7, value.observation_id) &&
    isUtc(value.source_time_utc)
  );
}

const SIGNAL_KEYS = [
  'schema_version',
  'signal_id',
  'strategy',
  'decision',
  'entry',
  'symbol',
  'instant_utc',
  'last_instant_utc',
  'count',
  'tick',
  'purchase_utc',
  'expires_utc',
  'contract',
  'condition',
  'quality',
  'execution_mode',
  'evidence',
  'emission',
  'omit_cause',
] as const satisfies readonly (keyof SignalEvent)[];

/** Una señal (`SignalEvent` 1.0.0), sin su identidad, que comprueba la API. */
export function isSignal(value: unknown): value is SignalEvent {
  if (
    !isRecord(value) ||
    !hasExactly(value, SIGNAL_KEYS) ||
    value.schema_version !== '1.0.0' ||
    !matches(PREFIXED, value.signal_id) ||
    !isRecord(value.strategy) ||
    !hasExactly(value.strategy, ['strategy_id', 'semantic_version', 'version_id']) ||
    !matches(STRATEGY_ID, value.strategy.strategy_id) ||
    !matches(SEMANTIC_VERSION, value.strategy.semantic_version) ||
    !matches(PREFIXED, value.strategy.version_id) ||
    !isChainRef(value.decision) ||
    !(value.entry === null || isChainRef(value.entry)) ||
    !isKeyOf(SYMBOLS, value.symbol) ||
    !isUtc(value.instant_utc) ||
    !isUtc(value.last_instant_utc) ||
    !isInteger(value.count, 1, MAX_COUNT) ||
    !isPlace(value.tick) ||
    !isUtc(value.purchase_utc) ||
    !isUtc(value.expires_utc) ||
    !isContract(value.contract) ||
    !isRecord(value.condition) ||
    !hasExactly(value.condition, ['indicator_values']) ||
    !Array.isArray(value.condition.indicator_values) ||
    value.condition.indicator_values.length < 1 ||
    !isListOf(
      value.condition.indicator_values,
      6,
      (item) => item === null || (matches(INDICATOR_VALUE, item) && item.length <= 400),
    ) ||
    !isRecord(value.quality) ||
    !hasExactly(value.quality, ['service_health', 'data_age_ms', 'tick_flags']) ||
    !isKeyOf(HEALTH, value.quality.service_health) ||
    !(value.quality.data_age_ms === null || isInteger(value.quality.data_age_ms, 0, MAX_COUNT)) ||
    !Array.isArray(value.quality.tick_flags) ||
    !value.quality.tick_flags.every((flag) => isKeyOf(TICK_FLAGS, flag)) ||
    value.execution_mode !== 'shadow' ||
    !isRecord(value.evidence) ||
    !hasExactly(value.evidence, ['report_id', 'approval_audit_event_id']) ||
    !matches(PREFIXED, value.evidence.report_id) ||
    !matches(UUID_V7, value.evidence.approval_audit_event_id) ||
    !(value.emission === 'emitted' || value.emission === 'omitted') ||
    !(value.omit_cause === null || isKeyOf(OMIT_CAUSES, value.omit_cause))
  ) {
    return false;
  }
  // Lo que la vista dice de cada señal: una emitida no tiene causa de omisión ni cita otro
  // `entrar`, y una omitida dice su causa.
  return value.emission === 'emitted'
    ? value.omit_cause === null && value.entry === null && value.count === 1
    : value.omit_cause !== null;
}

interface OrderKey {
  readonly instant: string;
  readonly version: string;
  readonly chain: number;
}

/** Si `newer` va antes que `older`: por su instante, por la versión y por el número, de mayor a menor. */
function goesBefore(newer: OrderKey, older: OrderKey): boolean {
  if (newer.instant !== older.instant) {
    return newer.instant > older.instant;
  }
  if (newer.version !== older.version) {
    return newer.version < older.version;
  }
  return newer.chain > older.chain;
}

function inOrder(keys: readonly OrderKey[]): boolean {
  return keys.every((key, index) => {
    const newer = keys[index - 1];
    return newer === undefined || goesBefore(newer, key);
  });
}

/** La respuesta de `GET /api/v1/senales`, o `null` si no tiene su forma o su orden. */
export function readSignals(value: unknown): Signals | null {
  if (
    !isRecord(value) ||
    !hasExactly(value, ['read_at_utc', 'signals', 'truncated']) ||
    !isUtc(value.read_at_utc) ||
    !isListOf(value.signals, SIGNALS_MAX, isSignal) ||
    typeof value.truncated !== 'boolean'
  ) {
    return null;
  }
  const signals = value.signals as readonly SignalEvent[];
  const ordered = inOrder(
    signals.map((signal) => ({
      instant: signal.instant_utc,
      version: signal.strategy.version_id,
      chain: signal.decision.chain_number,
    })),
  );
  return ordered && (!value.truncated || signals.length === SIGNALS_MAX)
    ? (value as unknown as Signals)
    : null;
}

const COMMON_KEYS = ['strategy_version_id', 'chain_number', 'row_sha256', 'instant_utc', 'kind'];

/** Los campos propios de cada clase de fila, y si valen. */
const ENTRY_FIELDS: Readonly<
  Record<ShadowRegistryEntry['kind'], (row: Record<string, unknown>) => boolean>
> = {
  activation: (row) =>
    hasExactly(row, [...COMMON_KEYS, 'lifecycle_event_id', 'indicators_from_utc']) &&
    matches(UUID_V7, row.lifecycle_event_id) &&
    isUtc(row.indicators_from_utc),
  pause: (row) =>
    hasExactly(row, [...COMMON_KEYS, 'lifecycle_event_id', 'cause']) &&
    matches(UUID_V7, row.lifecycle_event_id) &&
    (row.cause === 'drift' || row.cause === 'owner_pause'),
  resume: (row) =>
    hasExactly(row, [...COMMON_KEYS, 'lifecycle_event_id']) &&
    matches(UUID_V7, row.lifecycle_event_id),
  retirement: (row) =>
    hasExactly(row, [...COMMON_KEYS, 'lifecycle_event_id']) &&
    matches(UUID_V7, row.lifecycle_event_id),
  integrity: (row) =>
    hasExactly(row, [...COMMON_KEYS, 'cause', 'failed_check']) &&
    (row.cause === 'integrity_incident' || row.cause === 'log_not_derivable') &&
    (row.failed_check === null || isKeyOf(INTEGRITY_CHECKS, row.failed_check)),
  engine_unavailable: (row) =>
    hasExactly(row, [...COMMON_KEYS, 'unavailable_from_utc', 'unavailable_until_utc']) &&
    isUtc(row.unavailable_from_utc) &&
    isUtc(row.unavailable_until_utc),
  entrar: (row) =>
    hasExactly(row, [...COMMON_KEYS, 'purchase_utc', 'signal_expires_utc']) &&
    isUtc(row.purchase_utc) &&
    isUtc(row.signal_expires_utc),
  salir: (row) =>
    hasExactly(row, [...COMMON_KEYS, 'position_number']) &&
    isInteger(row.position_number, 0, MAX_COUNT),
  liquidar: (row) =>
    hasExactly(row, [...COMMON_KEYS, 'cause', 'position_number', 'result_cents']) &&
    isKeyOf(CLOSE_CAUSES, row.cause) &&
    isInteger(row.position_number, 0, MAX_COUNT) &&
    isInteger(row.result_cents, -MAX_COUNT, MAX_COUNT),
  omitir: (row) =>
    hasExactly(row, [...COMMON_KEYS, 'cause', 'omitted', 'count', 'last_instant_utc']) &&
    isKeyOf(OMIT_CAUSES, row.cause) &&
    (row.omitted === 'entrar' || row.omitted === 'salir') &&
    isInteger(row.count, 1, MAX_COUNT) &&
    isUtc(row.last_instant_utc),
  detener: (row) => hasExactly(row, [...COMMON_KEYS, 'cause']) && isKeyOf(STOP_CAUSES, row.cause),
  reanudar: (row) =>
    hasExactly(row, [...COMMON_KEYS, 'cause']) &&
    (row.cause === 'data_policy_met' || row.cause === 'owner_resume'),
};

/** Una fila del registro del motor (`ShadowRegistryEntry`), con la activación en la fila 0. */
export function isRegistryEntry(value: unknown): value is ShadowRegistryEntry {
  return (
    isRecord(value) &&
    matches(PREFIXED, value.strategy_version_id) &&
    isInteger(value.chain_number, 0, MAX_COUNT) &&
    matches(SHA256, value.row_sha256) &&
    isUtc(value.instant_utc) &&
    isKeyOf(ENTRY_FIELDS, value.kind) &&
    ENTRY_FIELDS[value.kind](value) &&
    (value.kind === 'activation') === (value.chain_number === 0)
  );
}

/** La respuesta de `GET /api/v1/estrategias/{id}/registro` de `versionId`, o `null`. */
export function readStrategyEngineLog(value: unknown, versionId: string): StrategyEngineLog | null {
  if (
    !isRecord(value) ||
    !hasExactly(value, ['version_id', 'read_at_utc', 'rows', 'truncated']) ||
    value.version_id !== versionId ||
    !isUtc(value.read_at_utc) ||
    !isListOf(value.rows, STRATEGY_ENGINE_LOG_MAX, isRegistryEntry) ||
    typeof value.truncated !== 'boolean'
  ) {
    return null;
  }
  const rows = value.rows as readonly ShadowRegistryEntry[];
  const ordered = rows.every((row, index) => {
    const newer = rows[index - 1];
    return (
      row.strategy_version_id === versionId &&
      (newer === undefined || newer.chain_number > row.chain_number)
    );
  });
  return ordered && (!value.truncated || rows.length === STRATEGY_ENGINE_LOG_MAX)
    ? (value as unknown as StrategyEngineLog)
    : null;
}

/** La respuesta de `GET /api/v1/senales/eventos`, o `null`. */
export function readSignalsEngineEvents(value: unknown): SignalsEngineEvents | null {
  if (
    !isRecord(value) ||
    !hasExactly(value, ['events', 'truncated']) ||
    !isListOf(
      value.events,
      SIGNALS_ENGINE_EVENTS_MAX,
      (event) => isRegistryEntry(event) && isKeyOf(ENGINE_EVENT_KINDS, event.kind),
    ) ||
    typeof value.truncated !== 'boolean'
  ) {
    return null;
  }
  const events = value.events as readonly ShadowRegistryEntry[];
  const ordered = inOrder(
    events.map((event) => ({
      instant: event.instant_utc,
      version: event.strategy_version_id,
      chain: event.chain_number,
    })),
  );
  return ordered && (!value.truncated || events.length === SIGNALS_ENGINE_EVENTS_MAX)
    ? (value as unknown as SignalsEngineEvents)
    : null;
}

/** La respuesta de `POST /api/v1/estrategias/{id}/accion` de esa versión y esa acción, o `null`. */
export function readStrategyAction(
  value: unknown,
  versionId: string,
  action: StrategyActionName,
): StrategyAction | null {
  const expected = ACTION_EVENTS[action];
  if (
    !isRecord(value) ||
    !hasExactly(value, ['version_id', 'action', 'event']) ||
    value.version_id !== versionId ||
    value.action !== action ||
    !isRecord(value.event)
  ) {
    return null;
  }
  const event = value.event;
  return hasExactly(event, [
    'event_id',
    'state',
    'actor',
    'reason',
    'recorded_at_utc',
    'audit_event_id',
  ]) &&
    matches(UUID_V7, event.event_id) &&
    event.state === expected.state &&
    event.actor === 'account' &&
    event.reason === expected.reason &&
    matches(REASON, event.reason) &&
    isUtc(event.recorded_at_utc) &&
    matches(UUID_V7, event.audit_event_id)
    ? (value as unknown as StrategyAction)
    : null;
}

/** Si las causas abiertas de una versión tienen alguna que vuelve solo a mano. */
export function hasManualCause(causes: readonly StopCause[]): boolean {
  return causes.some((cause) => isKeyOf(MANUAL_STOP_CAUSES, cause));
}
