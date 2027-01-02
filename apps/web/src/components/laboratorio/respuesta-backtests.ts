/**
 * La forma de las respuestas del Laboratorio sobre los backtests (ADR-0024 §10; PR 6b de su §12),
 * comprobada en el navegador antes de dibujarla (CONTRIBUTING, «Reglas de implementación»):
 * `GET /api/v1/laboratorio/busquedas/{id}/repeticiones` (`LaboratorySearchBacktests`, ADR-0032 §5) y
 * `/backtests/{id}` (`LaboratoryBacktest`). Como la del motor (`respuesta-motor.ts`), no usa los esquemas de
 * `@buoh/contracts`, cuya entrada principal carga módulos de Node, y repite sus reglas de forma:
 * objetos estrictos y los valores, formatos, rangos y topes de cada campo de la fila, del
 * `BacktestSpec` y del `BacktestResult`. De las respuestas comprueba además las tres reglas de cada
 * fila (el código solo en las fallidas, la variante solo en la validación y `not_compared`
 * exactamente en las variantes y en las fallidas), cada repetición una vez, su orden, que la página
 * sea la pedida, de la búsqueda pedida, con sus totales y las repeticiones que le tocan, que el detalle
 * sea el pedido, y que su `BacktestSpec` y su resultado sean de su fila: la misma versión de
 * estrategia, la misma identidad y el mismo estado con el mismo código.
 *
 * No comprueba los SHA-256 de los JCS (que la identidad de la fila es la del `BacktestSpec` y que
 * `result_sha256` es la del resultado), que en el navegador solo se pueden calcular de forma
 * asíncrona, ni las reglas que el `BacktestSpec` y el resultado comprueban aparte de su forma: las
 * que relacionan campos, como el orden de sus listas, que la ventana no esté vacía, que el resultado
 * neto sea la suma de las ganancias y las pérdidas o que uno fallido no tenga métricas. La API valida
 * cada respuesta con el esquema de su ruta, que las comprueba todas, y da `internal` o `null` en lo
 * que no las cumple. Lo que no pasa es una respuesta inesperada, nunca un backtest inventado.
 * `test/laboratorio-backtests.test.tsx` la contrasta con los esquemas.
 *
 * Desde el PR 5b de ADR-0027 §9, también las 5 finalistas de una búsqueda
 * (`GET /api/v1/laboratorio/busquedas/{id}/finalistas`, `LaboratorySearchFinalists`), con las reglas
 * de su respuesta salvo las de los SHA-256: que es la búsqueda pedida, que las cuentas suman, que
 * muestra las 5 que entran o todas si entran menos, cada una una vez y en su orden, y que cada una
 * es de la búsqueda, entra y tiene su resultado, su `BacktestSpec` y su definición de su fila. La
 * definición, con la forma de `respuesta.ts`. `test/laboratorio-finalistas.test.tsx` la contrasta con
 * su esquema.
 */
import type {
  LaboratoryBacktest,
  LaboratoryBacktestEntry,
  LaboratoryConfirmationBacktests,
  LaboratorySearchBacktests,
  LaboratorySearchFinalists,
} from '@buoh/contracts';
import { isDefinition } from './respuesta';

/** Cuántas repeticiones trae cada página (`LABORATORY_BACKTESTS_PAGE_SIZE` de los contratos). */
export const LABORATORY_BACKTESTS_PAGE_SIZE = 10;
/** La página más alta que se pide (`LABORATORY_BACKTESTS_PAGE_MAX` de los contratos). */
export const LABORATORY_BACKTESTS_PAGE_MAX = 99_999;

/** Cuántas páginas tiene una lista de `count` repeticiones (`laboratoryBacktestsPageCount`). */
export function laboratoryBacktestsPageCount(count: number): number {
  return Math.max(1, Math.ceil(count / LABORATORY_BACKTESTS_PAGE_SIZE));
}

/** Los patrones de los escalares de los contratos (`scalars.ts`, `backtest.ts` y `api.ts`). */
const UTC_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
const SHA256_ID = /^sha256:[0-9a-f]{64}$/u;
const SHA256_HEX = /^[0-9a-f]{64}$/u;
const SEQUENCE = /^[A-Za-z0-9_]{1,64}$/u;
const FIXED6 = /^(?:0|[1-9][0-9]{0,14})\.[0-9]{6}$/u;
const SIGNED_FIXED6 =
  /^(?:(?:0|[1-9][0-9]{0,14})\.[0-9]{6}|-[1-9][0-9]{0,14}\.[0-9]{6}|-0\.(?:[1-9][0-9]{5}|0[1-9][0-9]{4}|00[1-9][0-9]{3}|000[1-9][0-9]{2}|0000[1-9][0-9]|00000[1-9]))$/u;
const NODE_VERSION = /^v[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}$/u;
const CPU_MODEL = /^[\x20-\x7E]{1,256}$/u;
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,127}$/u;
const PACKAGE_VERSION = /^[0-9A-Za-z.+-]{1,64}$/u;
const MIB = 1024 * 1024;

type Entry = LaboratoryBacktestEntry;
type Spec = NonNullable<LaboratoryBacktest['spec']>;
type Result = NonNullable<LaboratoryBacktest['result']>;
type Metrics = NonNullable<Result['metrics']>;

const WINDOWS = { train: true, validation: true } as const satisfies Record<Entry['window'], true>;

const VARIANTS = {
  'cost_scale_1.5': true,
  cost_scale_2: true,
  latency_0: true,
  latency_2000: true,
} as const satisfies Record<NonNullable<Entry['variant']>, true>;

const STATUSES = { completed: true, failed: true } as const satisfies Record<Entry['status'], true>;

const PARITIES = { match: true, mismatch: true, not_compared: true } as const satisfies Record<
  Entry['parity'],
  true
>;

/** Los códigos de error del backtest (`BACKTEST_ERROR_CODES`). */
export const ERROR_CODES = {
  dataset_not_verified: true,
  interrupted: true,
  log_not_derivable: true,
  out_of_memory: true,
  part_integrity_failed: true,
  part_too_large: true,
  profile_not_supported: true,
  result_too_large: true,
  schedule_missing: true,
  series_not_contiguous: true,
  timeout: true,
  version_unsupported: true,
  warmup_too_short: true,
  window_outside_series: true,
} as const satisfies Record<NonNullable<Entry['error_code']>, true>;

const COST_SCALES = { '1': true, '1.5': true, '2': true } as const satisfies Record<
  Spec['execution']['cost_scale'],
  true
>;

const CLOSE_CAUSES = {
  exit_rule: true,
  expiry: true,
  max_duration: true,
  stop_loss: true,
  stop_out: true,
  take_profit: true,
  window_close: true,
} as const satisfies Record<Metrics['trades_by_close_cause'][number]['cause'], true>;

const STOP_CAUSES = {
  connection_lost: true,
  data_stale: true,
  event_gap_unresolved: true,
  health_not_healthy: true,
  max_drawdown: true,
  pending_continuity: true,
} as const satisfies Record<Metrics['stopped_ms_by_cause'][number]['cause'], true>;

const OMIT_CAUSES = {
  ...STOP_CAUSES,
  candle_incomplete: true,
  contract_not_offered: true,
  market_closed: true,
  max_entries_per_day: true,
  min_seconds_between_entries: true,
  schedule_unknown: true,
  signal_expired: true,
  signal_pending: true,
  stop_loss_below_minimum: true,
  take_profit_below_minimum: true,
  window_closing: true,
} as const satisfies Record<Metrics['omitted_by_cause'][number]['cause'], true>;

const INCIDENT_TYPES = {
  invalid_source_frame: true,
  duplicate_exact: true,
  source_time_conflict: true,
  out_of_order: true,
  delivery_delayed: true,
  connection_lost: true,
  event_gap_unresolved: true,
  persistence_unavailable: true,
  source_limit_exceeded: true,
  contract_rejected: true,
  candle_repeated: true,
  candle_missing: true,
  tick_gap: true,
} as const satisfies Record<Metrics['dataset_incidents'][number]['incident_type'], true>;

export const ASSUMPTIONS = {
  deriv_candles_decision_price: true,
  first_offer_backwards: true,
  first_quote_backwards: true,
  history_profile: true,
  schedule_from_midnight: true,
} as const satisfies Record<NonNullable<Result['assumptions']>[number]['assumption'], true>;

const PART_CLASSES = { decisions: true, positions: true } as const satisfies Record<
  Result['parts'][number]['part_class'],
  true
>;

const RUNNERS = { vps: true, api: true } as const satisfies Record<
  Result['environment']['runner'],
  true
>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactly(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value).sort();
  return own.length === keys.length && [...keys].sort().every((key, index) => own[index] === key);
}

/** Un objeto con exactamente esas claves. */
function isStrict(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return isRecord(value) && hasExactly(value, keys);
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

/** Un entero de 0 en adelante que cabe en un entero seguro (`nonNegativeIntegerSchema`). */
function isCount(value: unknown): value is number {
  return isInteger(value, 0, Number.MAX_SAFE_INTEGER);
}

/** De 1 en adelante, un entero seguro. */
function isPositive(value: unknown): value is number {
  return isInteger(value, 1, Number.MAX_SAFE_INTEGER);
}

/** Centavos con signo, un entero seguro. */
function isCents(value: unknown): value is number {
  return isInteger(value, -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
}

function isListOf(
  value: unknown,
  min: number,
  max: number,
  item: (entry: unknown) => boolean,
): value is unknown[] {
  return Array.isArray(value) && value.length >= min && value.length <= max && value.every(item);
}

function isNullOr(value: unknown, check: (entry: unknown) => boolean): boolean {
  return value === null || check(value);
}

const ENTRY_KEYS = [
  'backtest_id',
  'search_id',
  'confirmation_id',
  'strategy_version_id',
  'window',
  'variant',
  'status',
  'error_code',
  'parity',
  'result_sha256',
  'registered_at_utc',
] as const satisfies readonly (keyof Entry)[];

/** Una fila de `research_backtests`, con las tres reglas de su tabla (migración 0008). */
function isEntry(value: unknown): value is Entry {
  if (
    !isStrict(value, ENTRY_KEYS) ||
    !matches(SHA256_ID, value.backtest_id) ||
    !matches(SHA256_ID, value.search_id) ||
    !isNullOr(value.confirmation_id, (id) => matches(SHA256_ID, id)) ||
    !matches(SHA256_ID, value.strategy_version_id) ||
    !isKeyOf(WINDOWS, value.window) ||
    !isNullOr(value.variant, (variant) => isKeyOf(VARIANTS, variant)) ||
    !isKeyOf(STATUSES, value.status) ||
    !isNullOr(value.error_code, (code) => isKeyOf(ERROR_CODES, code)) ||
    !isKeyOf(PARITIES, value.parity) ||
    !matches(SHA256_HEX, value.result_sha256) ||
    !isUtc(value.registered_at_utc)
  ) {
    return false;
  }
  const failed = value.status === 'failed';
  return (
    failed === (value.error_code !== null) &&
    (value.variant === null || value.window === 'validation') &&
    (value.parity === 'not_compared') === (failed || value.variant !== null)
  );
}

const SPEC_KEYS = [
  'schema_version',
  'strategy_version_id',
  'series',
  'indicators_from_utc',
  'window_from_utc',
  'window_to_utc',
  'execution',
  'versions',
] as const satisfies readonly (keyof Spec)[];

/** `BacktestSpec` 1.0.0, solo su forma. */
function isSpec(value: unknown): value is Spec {
  return (
    isStrict(value, SPEC_KEYS) &&
    value.schema_version === '1.0.0' &&
    matches(SHA256_ID, value.strategy_version_id) &&
    isListOf(
      value.series,
      1,
      8,
      (item) =>
        isStrict(item, ['sequence', 'dataset_ids']) &&
        matches(SEQUENCE, item.sequence) &&
        isListOf(item.dataset_ids, 1, 10_000, (id) => matches(SHA256_ID, id)),
    ) &&
    isUtc(value.indicators_from_utc) &&
    isUtc(value.window_from_utc) &&
    isUtc(value.window_to_utc) &&
    isStrict(value.execution, ['latency_ms', 'cost_scale']) &&
    isInteger(value.execution.latency_ms, 0, 5000) &&
    isKeyOf(COST_SCALES, value.execution.cost_scale) &&
    isStrict(value.versions, ['backtest', 'data_view', 'strategy_evaluator', 'strategy_host']) &&
    value.versions.backtest === 'backtest-1.0.0' &&
    value.versions.data_view === 'data-view-1.0.0' &&
    value.versions.strategy_evaluator === 'strategy-evaluator-1.0.0' &&
    value.versions.strategy_host === 'strategy-host-1.0.0'
  );
}

function isOutcome(value: unknown): boolean {
  return (
    isStrict(value, ['count', 'sum_cents', 'mean_cents', 'median_cents', 'largest_cents']) &&
    isCount(value.count) &&
    isCents(value.sum_cents) &&
    isNullOr(value.mean_cents, isCents) &&
    isNullOr(value.median_cents, isCents) &&
    isNullOr(value.largest_cents, isCents)
  );
}

/** Una lista de `{ <clave>: <nombre>, <cifra>: positivo }`, como las de las métricas. */
function isCountedList(value: unknown, key: string, names: object, amount: string): boolean {
  return isListOf(
    value,
    0,
    Number.MAX_SAFE_INTEGER,
    (item) =>
      isStrict(item, [key, amount]) && isKeyOf(names, item[key]) && isPositive(item[amount]),
  );
}

const METRICS_KEYS = [
  'sample',
  'trade_count',
  'trades_by_close_cause',
  'net_result_cents',
  'net_result_percent',
  'commissions_paid_cents',
  'mean_quoted_payout_cents',
  'max_drawdown',
  'exposure_percent',
  'trades_per_day',
  'wins',
  'losses',
  'hit_rate_percent',
  'omitted_by_cause',
  'stopped_ms_by_cause',
  'estimated_positions',
  'window_close_positions',
  'stale_quote_positions',
  'cost_assumption_positions',
  'offer_assumption_positions',
  'dataset_incidents',
] as const satisfies readonly (keyof Metrics)[];

/** La forma de `BacktestMetrics`, que comprueba también el informe de evidencia (`respuesta-evidencia.ts`). */
export function isMetrics(value: unknown): boolean {
  if (!isStrict(value, METRICS_KEYS)) {
    return false;
  }
  const { sample, max_drawdown: drawdown } = value;
  return (
    isStrict(sample, ['event_count', 'used_ticks', 'used_candles', 'days_with_data']) &&
    isCount(sample.event_count) &&
    isCount(sample.used_ticks) &&
    isCount(sample.used_candles) &&
    isCount(sample.days_with_data) &&
    isCount(value.trade_count) &&
    isCountedList(value.trades_by_close_cause, 'cause', CLOSE_CAUSES, 'count') &&
    isCents(value.net_result_cents) &&
    matches(SIGNED_FIXED6, value.net_result_percent) &&
    isCount(value.commissions_paid_cents) &&
    isNullOr(value.mean_quoted_payout_cents, isCount) &&
    isStrict(drawdown, ['percent', 'peak_utc', 'trough_utc', 'recovery_ms']) &&
    matches(FIXED6, drawdown.percent) &&
    isNullOr(drawdown.peak_utc, isUtc) &&
    isNullOr(drawdown.trough_utc, isUtc) &&
    isNullOr(drawdown.recovery_ms, isCount) &&
    matches(FIXED6, value.exposure_percent) &&
    isNullOr(value.trades_per_day, (perDay) => matches(FIXED6, perDay)) &&
    isOutcome(value.wins) &&
    isOutcome(value.losses) &&
    isNullOr(value.hit_rate_percent, (rate) => matches(FIXED6, rate)) &&
    isCountedList(value.omitted_by_cause, 'cause', OMIT_CAUSES, 'count') &&
    isCountedList(value.stopped_ms_by_cause, 'cause', STOP_CAUSES, 'ms') &&
    isCount(value.estimated_positions) &&
    isCount(value.window_close_positions) &&
    isCount(value.stale_quote_positions) &&
    isCount(value.cost_assumption_positions) &&
    isCount(value.offer_assumption_positions) &&
    isCountedList(value.dataset_incidents, 'incident_type', INCIDENT_TYPES, 'count')
  );
}

const PART_KEYS = [
  'part_class',
  'part_index',
  'row_count',
  'object_sha256',
  'object_bytes',
  'logical_sha256',
  'logical_bytes',
] as const satisfies readonly (keyof Result['parts'][number])[];

function isPart(value: unknown): boolean {
  return (
    isStrict(value, PART_KEYS) &&
    isKeyOf(PART_CLASSES, value.part_class) &&
    isInteger(value.part_index, 0, 19) &&
    isInteger(value.row_count, 1, 50_000) &&
    matches(SHA256_HEX, value.object_sha256) &&
    isInteger(value.object_bytes, 1, 16 * MIB) &&
    matches(SHA256_HEX, value.logical_sha256) &&
    isInteger(value.logical_bytes, 1, 64 * MIB)
  );
}

const RESULT_KEYS = [
  'schema_version',
  'backtest_id',
  'status',
  'error_code',
  'metrics',
  'assumptions',
  'parts',
  'environment',
] as const satisfies readonly (keyof Result)[];

/** `BacktestResult` 1.0.0, solo su forma. */
function isResult(value: unknown): value is Result {
  if (!isStrict(value, RESULT_KEYS)) {
    return false;
  }
  const { environment } = value;
  return (
    value.schema_version === '1.0.0' &&
    matches(SHA256_ID, value.backtest_id) &&
    isKeyOf(STATUSES, value.status) &&
    isNullOr(value.error_code, (code) => isKeyOf(ERROR_CODES, code)) &&
    isNullOr(value.metrics, isMetrics) &&
    isNullOr(value.assumptions, (assumptions) =>
      isListOf(
        assumptions,
        0,
        Number.MAX_SAFE_INTEGER,
        (item) =>
          isStrict(item, ['assumption', 'decisions']) &&
          isKeyOf(ASSUMPTIONS, item.assumption) &&
          isCount(item.decisions),
      ),
    ) &&
    isListOf(value.parts, 0, 40, isPart) &&
    isStrict(environment, ['runner', 'node_version', 'cpu_model', 'packages']) &&
    isKeyOf(RUNNERS, environment.runner) &&
    matches(NODE_VERSION, environment.node_version) &&
    matches(CPU_MODEL, environment.cpu_model) &&
    isListOf(
      environment.packages,
      1,
      32,
      (item) =>
        isStrict(item, ['name', 'version']) &&
        matches(PACKAGE_NAME, item.name) &&
        matches(PACKAGE_VERSION, item.version),
    )
  );
}

/**
 * Una página de las repeticiones de una búsqueda como `LaboratorySearchBacktests` si cumple el
 * contrato y es la pedida, de la búsqueda pedida, o `null`.
 */
export function readLaboratorySearchBacktests(
  value: unknown,
  searchId: string,
  page: number,
): LaboratorySearchBacktests | null {
  return isStrict(value, ['search_id', 'page', 'page_count', 'backtest_count', 'backtests']) &&
    isPage(value, searchId, page, null)
    ? (value as unknown as LaboratorySearchBacktests)
    : null;
}

/**
 * Una página de las repeticiones de la confirmación en ticks de la búsqueda `searchId` como
 * `LaboratoryConfirmationBacktests` si cumple el contrato, es la pedida y cada una es de su
 * confirmación, o `null`; sin confirmación, vacía (ADR-0033 §4; PR 3d2 de su §9).
 */
export function readLaboratoryConfirmationBacktests(
  value: unknown,
  searchId: string,
  page: number,
): LaboratoryConfirmationBacktests | null {
  if (
    !isStrict(value, [
      'search_id',
      'confirmation_id',
      'page',
      'page_count',
      'backtest_count',
      'backtests',
    ]) ||
    !isNullOr(value.confirmation_id, (id) => matches(SHA256_ID, id))
  ) {
    return null;
  }
  const confirmationId = value.confirmation_id as string | null;
  return isPage(value, searchId, page, confirmationId) &&
    (confirmationId !== null || value.backtest_count === 0)
    ? (value as unknown as LaboratoryConfirmationBacktests)
    : null;
}

/**
 * Las reglas de una página de repeticiones: la pedida, sus totales, las que le tocan, cada una una
 * vez, de la búsqueda y de `confirmationId`, y de la más nueva a la más vieja.
 */
function isPage(
  value: Record<string, unknown>,
  searchId: string,
  page: number,
  confirmationId: string | null,
): boolean {
  if (
    value.search_id !== searchId ||
    value.page !== page ||
    !isInteger(value.page, 1, LABORATORY_BACKTESTS_PAGE_MAX) ||
    !isPositive(value.page_count) ||
    !isCount(value.backtest_count) ||
    value.page_count !== laboratoryBacktestsPageCount(value.backtest_count) ||
    !isListOf(value.backtests, 0, LABORATORY_BACKTESTS_PAGE_SIZE, isEntry)
  ) {
    return false;
  }
  const backtests = value.backtests as Entry[];
  const expected =
    page > value.page_count
      ? 0
      : Math.min(
          LABORATORY_BACKTESTS_PAGE_SIZE,
          value.backtest_count - (page - 1) * LABORATORY_BACKTESTS_PAGE_SIZE,
        );
  const ids = backtests.map((item) => item.backtest_id);
  const ordered = backtests.every((item, index) => {
    const newer = index === 0 ? undefined : backtests[index - 1];
    return (
      newer === undefined ||
      newer.registered_at_utc > item.registered_at_utc ||
      (newer.registered_at_utc === item.registered_at_utc && newer.backtest_id > item.backtest_id)
    );
  });
  return (
    backtests.length === expected &&
    new Set(ids).size === ids.length &&
    ordered &&
    backtests.every(
      (item) => item.search_id === searchId && item.confirmation_id === confirmationId,
    )
  );
}

/**
 * Una repetición con su `BacktestSpec` y su resultado como `LaboratoryBacktest` si cumple el
 * contrato, es la pedida y los dos son de su fila, o `null`.
 */
export function readLaboratoryBacktest(
  value: unknown,
  backtestId: string,
): LaboratoryBacktest | null {
  if (
    !isStrict(value, ['backtest', 'spec', 'result']) ||
    !isEntry(value.backtest) ||
    value.backtest.backtest_id !== backtestId ||
    !isNullOr(value.spec, isSpec) ||
    !isNullOr(value.result, isResult)
  ) {
    return null;
  }
  const { backtest } = value;
  const spec = value.spec as Spec | null;
  const result = value.result as Result | null;
  const ofItsRow =
    (spec === null || spec.strategy_version_id === backtest.strategy_version_id) &&
    (result === null ||
      (result.backtest_id === backtest.backtest_id &&
        result.status === backtest.status &&
        result.error_code === backtest.error_code));
  return ofItsRow ? (value as unknown as LaboratoryBacktest) : null;
}

/** Cuántas finalistas muestra la tarjeta (`LABORATORY_FINALISTS_SHOWN` de los contratos). */
export const LABORATORY_FINALISTS_SHOWN = 5;
/** Las operaciones mínimas de una finalista que entra (`LABORATORY_FINALISTS_MIN_TRADES`). */
export const LABORATORY_FINALISTS_MIN_TRADES = 30;

const EXCLUDED_KEYS = [
  'not_registered',
  'failed',
  'mismatch',
  'unreadable',
  'few_trades',
] as const satisfies readonly (keyof LaboratorySearchFinalists['excluded'])[];

type Finalist = LaboratorySearchFinalists['shown'][number];

/** Un decimal de 6 cifras en millonésimas. */
function micros(value: string): bigint {
  return BigInt(value.replace('.', ''));
}

/**
 * El orden de las finalistas que entran (ADR-0027 §6, «El orden», como
 * `compareLaboratoryFinalists` de los contratos): la menor peor caída, el mayor resultado después de
 * costos y el menor número de candidata. Negativo si `a` va antes.
 */
export function compareFinalists(a: Finalist, b: Finalist): number {
  const left = a.result.metrics;
  const right = b.result.metrics;
  if (left === null || right === null) {
    return 0;
  }
  const drawdown = micros(left.max_drawdown.percent) - micros(right.max_drawdown.percent);
  if (drawdown !== 0n) {
    return drawdown < 0n ? -1 : 1;
  }
  if (left.net_result_cents !== right.net_result_cents) {
    return right.net_result_cents - left.net_result_cents;
  }
  return a.candidate_number - b.candidate_number;
}

function isExcluded(value: unknown): value is LaboratorySearchFinalists['excluded'] {
  return (
    isStrict(value, EXCLUDED_KEYS) && EXCLUDED_KEYS.every((key) => isInteger(value[key], 0, 1000))
  );
}

function isFinalist(value: unknown): value is Finalist {
  return (
    isStrict(value, ['candidate_number', 'backtest', 'result', 'spec', 'definition']) &&
    isCount(value.candidate_number) &&
    isEntry(value.backtest) &&
    isResult(value.result) &&
    isNullOr(value.spec, isSpec) &&
    isNullOr(value.definition, isDefinition)
  );
}

/** Una finalista que entra, con sus documentos de su fila. */
function entersWithItsRow(item: Finalist, searchId: string): boolean {
  const { backtest, result, spec } = item;
  return (
    backtest.search_id === searchId &&
    backtest.confirmation_id === null &&
    backtest.window === 'validation' &&
    backtest.variant === null &&
    backtest.status === 'completed' &&
    backtest.parity === 'match' &&
    result.backtest_id === backtest.backtest_id &&
    result.status === backtest.status &&
    result.metrics !== null &&
    result.metrics.trade_count >= LABORATORY_FINALISTS_MIN_TRADES &&
    // La de la definición es su SHA-256, que aquí no se calcula: de ella, solo su forma.
    (spec === null || spec.strategy_version_id === backtest.strategy_version_id)
  );
}

/**
 * Las 5 finalistas de la búsqueda `searchId` como `LaboratorySearchFinalists` si cumplen el
 * contrato, salvo sus SHA-256, o `null`.
 */
export function readLaboratorySearchFinalists(
  value: unknown,
  searchId: string,
): LaboratorySearchFinalists | null {
  if (
    !isStrict(value, ['search_id', 'finalists', 'eligible', 'excluded', 'shown']) ||
    value.search_id !== searchId ||
    !isInteger(value.finalists, 0, 1000) ||
    !isInteger(value.eligible, 0, 1000) ||
    !isExcluded(value.excluded) ||
    !isListOf(value.shown, 0, LABORATORY_FINALISTS_SHOWN, isFinalist)
  ) {
    return null;
  }
  const { excluded } = value;
  const shown = value.shown as Finalist[];
  const out = EXCLUDED_KEYS.reduce((sum, key) => sum + excluded[key], 0);
  const numbers = new Set(shown.map((item) => item.candidate_number));
  const valid =
    value.eligible + out === value.finalists &&
    shown.length === Math.min(LABORATORY_FINALISTS_SHOWN, value.eligible) &&
    numbers.size === shown.length &&
    shown.every((item, index) => {
      const before = shown[index - 1];
      return (
        entersWithItsRow(item, searchId) &&
        (before === undefined || compareFinalists(before, item) < 0)
      );
    });
  return valid ? (value as unknown as LaboratorySearchFinalists) : null;
}
