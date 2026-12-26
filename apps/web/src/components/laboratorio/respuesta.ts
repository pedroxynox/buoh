/**
 * La forma de las respuestas del registro de estrategias, `GET /api/v2/estrategias`
 * (`StrategyVersions`) y `GET /api/v1/estrategias/{id}` (`StrategyVersion`), comprobada en el
 * navegador antes de dibujarla (ADR-0022 §10 y §13; CONTRIBUTING, «Reglas de implementación»). Como
 * las de Datos y de la Auditoría, no usa los esquemas de `@buoh/contracts`, cuya entrada principal
 * carga módulos de Node, y repite sus reglas: objetos estrictos, los valores, formatos y rangos de
 * cada campo de la definición, los estados de cada modo, cada versión una vez, los topes y los eventos
 * de una versión del más nuevo al más viejo. Comprueba además que cada condición nombra un indicador
 * de la lista, porque sus reglas en palabras lo necesitan.
 *
 * No comprueba la identidad de cada versión, el SHA-256 de su JCS, que en el navegador solo se puede
 * calcular de forma asíncrona, ni las demás reglas entre campos de la definición (las unidades, el
 * orden canónico, el mercado y sus contratos): la API ya rechaza con `internal` una fila que no
 * cumple el esquema de su ruta, que las comprueba todas. Lo que no pasa es una respuesta inesperada,
 * nunca una versión inventada. `test/laboratorio.test.tsx` la contrasta con el esquema.
 */
import type {
  StrategyDefinition,
  StrategyLifecycleEvent,
  StrategyVersion,
  StrategyVersions,
} from '@buoh/contracts';

/** Cuántas versiones trae como mucho la lista (`STRATEGY_VERSIONS_MAX` de los contratos). */
export const STRATEGY_VERSIONS_MAX = 100;
/** Cuántos eventos trae como mucho una versión (`STRATEGY_LIFECYCLE_EVENTS_MAX`). */
export const STRATEGY_LIFECYCLE_EVENTS_MAX = 200;

/** Los patrones de los escalares del contrato (`scalars.ts`, `api.ts` y `strategy-definition.ts`). */
const UTC_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const SHA256_ID = /^sha256:[0-9a-f]{64}$/u;
const SHA256_HEX = /^[0-9a-f]{64}$/u;
const REASON = /^[a-z][a-z0-9_]{0,63}$/u;
const STRATEGY_ID = /^[a-z0-9][a-z0-9_-]{2,63}$/u;
const SEMANTIC_VERSION = /^(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})$/u;
const QUALITY_PROFILE_ID = /^[A-Za-z0-9_.-]{1,128}$/u;
const CANONICAL_DECIMAL = /^(?:-?(?:[1-9][0-9]*(?:\.[0-9]*[1-9])?|0\.[0-9]*[1-9])|0)$/u;
const AMOUNT = /^(?:[1-9][0-9]{0,5}(?:\.[0-9]?[1-9])?|0\.(?:0[1-9]|[1-9][1-9]?))$/u;
/** Sin caracteres de control salvo el salto de línea, sin los de dirección ni sustitutos sueltos. */
const DESCRIPTION =
  // eslint-disable-next-line no-control-regex -- el patrón existe para rechazar esos caracteres.
  /^[^\u0000-\u0009\u000B-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\uD800-\uDFFF]*$/u;

type Definition = StrategyDefinition;
type Indicator = Definition['indicators'][number];
type Condition = Definition['entry']['groups'][number][number];

const STATES = {
  draft: true,
  reviewed: true,
  active: true,
  paused: true,
  retired: true,
} as const satisfies Record<StrategyLifecycleEvent['state'], true>;

const ACTORS = {
  account: true,
  system: true,
  research_engine: true,
} as const satisfies Record<StrategyLifecycleEvent['actor'], true>;

/** Los estados de una versión en cada modo (ADR-0022 §10). */
const STATES_BY_MODE: Readonly<
  Record<Definition['execution_mode'], ReadonlySet<StrategyLifecycleEvent['state']>>
> = {
  disabled: new Set(['draft', 'reviewed', 'retired']),
  shadow: new Set(['active', 'paused', 'retired']),
};

const SYMBOLS = {
  R_100: true,
  cryBTCUSD: true,
  cryETHUSD: true,
  frxEURUSD: true,
  frxGBPUSD: true,
  frxUSDJPY: true,
  frxXAGUSD: true,
  frxXAUUSD: true,
} as const satisfies Record<Definition['market']['symbol'], true>;

const DATA = { ticks: true, deriv_candles: true } as const satisfies Record<
  Definition['market']['data'],
  true
>;

const TIMEFRAMES = {
  tick: true,
  '5s': true,
  '15s': true,
  '1m': true,
  '5m': true,
  '15m': true,
  '60m': true,
} as const satisfies Record<Definition['market']['timeframe'], true>;

const OPERATORS = {
  gt: true,
  gte: true,
  lt: true,
  lte: true,
  crosses_above: true,
  crosses_below: true,
} as const satisfies Record<Condition['operator'], true>;

const BOLLINGER_K = { '1': true, '1.5': true, '2': true, '2.5': true, '3': true } as const;

/** El tope de `n` de cada indicador con ventana, y su mínimo (§3 de ADR-0022). */
const WINDOWS: Readonly<Record<string, readonly [number, number]>> = {
  return: [1, 500],
  sma: [2, 500],
  ema: [2, 500],
  rsi: [2, 100],
  atr: [2, 100],
  volatility: [2, 500],
  highest: [2, 500],
  lowest: [2, 500],
  zscore: [2, 500],
  bollinger_pct: [2, 500],
};
const WITHOUT_PARAMETERS: ReadonlySet<string> = new Set(['price', 'hour_utc', 'weekday_utc']);

const EVENT_KEYS = [
  'event_id',
  'state',
  'actor',
  'reason',
  'recorded_at_utc',
  'audit_event_id',
] as const satisfies readonly (keyof StrategyLifecycleEvent)[];
const LIST_KEYS = ['versions', 'truncated'] as const satisfies readonly (keyof StrategyVersions)[];
const ENTRY_KEYS = [
  'version_id',
  'registered_at_utc',
  'definition',
  'state',
  'demonstration',
] as const satisfies readonly (keyof StrategyVersions['versions'][number])[];
const DETAIL_KEYS = [
  'version_id',
  'registered_at_utc',
  'definition',
  'lifecycle',
  'truncated',
] as const satisfies readonly (keyof StrategyVersion)[];
const DEFINITION_KEYS = [
  'strategy_schema_version',
  'indicator_library_version',
  'strategy_id',
  'semantic_version',
  'responsible',
  'origin',
  'description',
  'market',
  'indicators',
  'side',
  'entry',
  'exit',
  'contract',
  'position',
  'signals',
  'data_policy',
  'execution_mode',
  'promoted_from',
] as const satisfies readonly (keyof Definition)[];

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

function isListOf(value: unknown, min: number, max: number, item: (entry: unknown) => boolean) {
  return Array.isArray(value) && value.length >= min && value.length <= max && value.every(item);
}

function isIndicator(value: unknown): value is Indicator {
  if (!isRecord(value) || typeof value.indicator !== 'string') {
    return false;
  }
  const name = value.indicator;
  if (WITHOUT_PARAMETERS.has(name)) {
    return hasExactly(value, ['indicator']);
  }
  const window = Object.hasOwn(WINDOWS, name) ? WINDOWS[name] : undefined;
  if (window === undefined) {
    return false;
  }
  if (name === 'bollinger_pct') {
    return (
      hasExactly(value, ['indicator', 'n', 'k']) &&
      isInteger(value.n, window[0], window[1]) &&
      isKeyOf(BOLLINGER_K, value.k)
    );
  }
  return hasExactly(value, ['indicator', 'n']) && isInteger(value.n, window[0], window[1]);
}

/** Una condición, con sus dos lados en la lista de indicadores (`count`). */
function isCondition(value: unknown, count: number): value is Condition {
  if (
    !isRecord(value) ||
    !hasExactly(value, ['left', 'operator', 'right']) ||
    !isInteger(value.left, 0, Math.min(5, count - 1)) ||
    !isKeyOf(OPERATORS, value.operator) ||
    !isRecord(value.right)
  ) {
    return false;
  }
  const right = value.right;
  if (right.kind === 'indicator') {
    return (
      hasExactly(right, ['kind', 'index']) && isInteger(right.index, 0, Math.min(5, count - 1))
    );
  }
  return (
    right.kind === 'constant' &&
    hasExactly(right, ['kind', 'value']) &&
    typeof right.value === 'string' &&
    right.value.length <= 40 &&
    CANONICAL_DECIMAL.test(right.value)
  );
}

function isGroup(value: unknown, count: number): boolean {
  return isListOf(value, 1, 3, (item) => isCondition(item, count));
}

function isNullableAmount(value: unknown): boolean {
  return value === null || matches(AMOUNT, value);
}

/** Un contrato de Deriv de la definición (`strategyContractSchema`), también para las señales. */
export function isContract(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }
  if (value.contract_type === 'MULTUP' || value.contract_type === 'MULTDOWN') {
    return (
      hasExactly(value, [
        'contract_type',
        'max_duration_ms',
        'multiplier',
        'stop_loss',
        'take_profit',
      ]) &&
      isInteger(value.max_duration_ms, 1000, 86_400_000) &&
      isInteger(value.multiplier, 1, 10_000) &&
      isNullableAmount(value.stop_loss) &&
      isNullableAmount(value.take_profit)
    );
  }
  if (value.contract_type === 'CALL' || value.contract_type === 'PUT') {
    const duration = value.duration;
    return (
      hasExactly(value, ['contract_type', 'duration']) &&
      isRecord(duration) &&
      hasExactly(duration, ['duration', 'duration_unit']) &&
      isInteger(duration.duration, 1, 240) &&
      (duration.duration_unit === 't' ||
        duration.duration_unit === 's' ||
        duration.duration_unit === 'm')
    );
  }
  return false;
}

/** Una lista de horas o de días UTC entre `0` y `max`, o `null`. */
function isNullableWindow(value: unknown, max: number, length: number): boolean {
  return value === null || isListOf(value, 1, length, (item) => isInteger(item, 0, max));
}

export function isDefinition(value: unknown): value is Definition {
  if (!isRecord(value) || !hasExactly(value, DEFINITION_KEYS)) {
    return false;
  }
  const { origin, market, entry, exit, position, signals, promoted_from: promoted } = value;
  const indicators = value.indicators;
  if (!isListOf(indicators, 1, 6, isIndicator) || !Array.isArray(indicators)) {
    return false;
  }
  const count = indicators.length;
  return (
    value.strategy_schema_version === '1.0.0' &&
    value.indicator_library_version === '1.0.0' &&
    matches(STRATEGY_ID, value.strategy_id) &&
    matches(SEMANTIC_VERSION, value.semantic_version) &&
    matches(UUID_V7, value.responsible) &&
    isRecord(origin) &&
    hasExactly(origin, ['kind', 'search_id', 'candidate_number']) &&
    origin.kind === 'research_engine' &&
    matches(SHA256_ID, origin.search_id) &&
    isInteger(origin.candidate_number, 0, Number.MAX_SAFE_INTEGER) &&
    typeof value.description === 'string' &&
    value.description.length >= 1 &&
    value.description.length <= 1000 &&
    DESCRIPTION.test(value.description) &&
    isRecord(market) &&
    hasExactly(market, [
      'source',
      'symbol',
      'data',
      'quality_profile_id',
      'quality_profile_sha256',
      'timeframe',
    ]) &&
    market.source === 'deriv_options' &&
    isKeyOf(SYMBOLS, market.symbol) &&
    isKeyOf(DATA, market.data) &&
    matches(QUALITY_PROFILE_ID, market.quality_profile_id) &&
    matches(SHA256_HEX, market.quality_profile_sha256) &&
    isKeyOf(TIMEFRAMES, market.timeframe) &&
    (value.side === 'up' || value.side === 'down') &&
    isRecord(entry) &&
    hasExactly(entry, ['groups', 'hours_utc', 'weekdays_utc']) &&
    isListOf(entry.groups, 1, 2, (group) => isGroup(group, count)) &&
    isNullableWindow(entry.hours_utc, 23, 23) &&
    isNullableWindow(entry.weekdays_utc, 6, 6) &&
    (exit === null ||
      (isRecord(exit) && hasExactly(exit, ['conditions']) && isGroup(exit.conditions, count))) &&
    isContract(value.contract) &&
    isRecord(position) &&
    hasExactly(position, ['currency', 'initial_capital', 'stake', 'max_drawdown_percent']) &&
    position.currency === 'USD' &&
    position.initial_capital === '1000' &&
    position.stake === '10' &&
    matches(AMOUNT, position.max_drawdown_percent) &&
    isRecord(signals) &&
    hasExactly(signals, [
      'signal_expiry_ms',
      'min_seconds_between_entries',
      'max_entries_per_day',
    ]) &&
    isInteger(signals.signal_expiry_ms, 1000, 60_000) &&
    isInteger(signals.min_seconds_between_entries, 0, 86_400) &&
    isInteger(signals.max_entries_per_day, 1, 500) &&
    isRecord(value.data_policy) &&
    hasExactly(value.data_policy, ['max_data_age_ms']) &&
    isInteger(value.data_policy.max_data_age_ms, 1000, 60_000) &&
    (value.execution_mode === 'disabled' || value.execution_mode === 'shadow') &&
    (promoted === null ||
      (isRecord(promoted) &&
        hasExactly(promoted, ['version_id', 'evaluation_id']) &&
        matches(SHA256_ID, promoted.version_id) &&
        matches(UUID_V7, promoted.evaluation_id)))
  );
}

function isEvent(value: unknown): value is StrategyLifecycleEvent {
  return (
    isRecord(value) &&
    hasExactly(value, EVENT_KEYS) &&
    matches(UUID_V7, value.event_id) &&
    isKeyOf(STATES, value.state) &&
    isKeyOf(ACTORS, value.actor) &&
    matches(REASON, value.reason) &&
    isUtc(value.recorded_at_utc) &&
    matches(UUID_V7, value.audit_event_id)
  );
}

/** Cada estado es de los de su modo: `disabled` o `shadow` (ADR-0022 §10). */
function statesFitMode(definition: Definition, events: readonly StrategyLifecycleEvent[]): boolean {
  const allowed = STATES_BY_MODE[definition.execution_mode];
  return events.every((event) => allowed.has(event.state));
}

/** La lista de versiones como `StrategyVersions` si cumple el contrato, o `null`. */
export function readStrategyVersions(value: unknown): StrategyVersions | null {
  if (!isRecord(value) || !hasExactly(value, LIST_KEYS) || typeof value.truncated !== 'boolean') {
    return null;
  }
  const { versions } = value;
  if (
    !isListOf(
      versions,
      0,
      STRATEGY_VERSIONS_MAX,
      (item) =>
        isRecord(item) &&
        hasExactly(item, ENTRY_KEYS) &&
        matches(SHA256_ID, item.version_id) &&
        isUtc(item.registered_at_utc) &&
        isDefinition(item.definition) &&
        isEvent(item.state) &&
        statesFitMode(item.definition, [item.state]) &&
        typeof item.demonstration === 'boolean',
    ) ||
    !Array.isArray(versions)
  ) {
    return null;
  }
  // Cada versión una vez.
  const ids = versions.map((item) => (item as { version_id: string }).version_id);
  return new Set(ids).size === ids.length ? (value as unknown as StrategyVersions) : null;
}

/**
 * Una versión con su ciclo de vida como `StrategyVersion` si cumple el contrato y es la pedida, o
 * `null`.
 */
export function readStrategyVersion(value: unknown, versionId: string): StrategyVersion | null {
  if (
    !isRecord(value) ||
    !hasExactly(value, DETAIL_KEYS) ||
    value.version_id !== versionId ||
    !matches(SHA256_ID, value.version_id) ||
    !isUtc(value.registered_at_utc) ||
    !isDefinition(value.definition) ||
    typeof value.truncated !== 'boolean' ||
    !isListOf(value.lifecycle, 1, STRATEGY_LIFECYCLE_EVENTS_MAX, isEvent) ||
    !Array.isArray(value.lifecycle)
  ) {
    return null;
  }
  const lifecycle = value.lifecycle as StrategyLifecycleEvent[];
  const valid =
    statesFitMode(value.definition, lifecycle) &&
    // Del más nuevo al más viejo.
    lifecycle.every(
      (event, index) =>
        index === 0 || (lifecycle[index - 1]?.recorded_at_utc ?? '') >= event.recorded_at_utc,
    );
  return valid ? (value as unknown as StrategyVersion) : null;
}
