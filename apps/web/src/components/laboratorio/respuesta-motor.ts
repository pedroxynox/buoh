/**
 * La forma de las respuestas del Laboratorio sobre el motor de investigación (ADR-0023 §10; PR 6b de
 * su §14), comprobada en el navegador antes de dibujarla (CONTRIBUTING, «Reglas de implementación»):
 * `GET /api/v1/laboratorio/motor` (`LaboratoryEngine`), `/busquedas` (`LaboratorySearches`),
 * `/busquedas/{id}` (`LaboratorySearch`), `/informes` (`LaboratoryReports`) y `/informes/{id}`
 * (`LaboratoryReport`). Como la del registro de estrategias (`respuesta.ts`), no usa los esquemas de
 * `@buoh/contracts`, cuya entrada principal carga módulos de Node, y repite sus reglas de forma:
 * objetos estrictos y los valores, formatos, rangos y topes de cada campo del estado
 * (`ResearchEngineStatus`), la especificación (`ResearchSearchSpec`), el resumen
 * (`ResearchSearchSummary`) y el informe semanal (`ResearchWeeklyReport`). De las respuestas,
 * comprueba además cada elemento una vez, su orden, que con `too_many_objects` no haya nada, que el
 * detalle sea el pedido y que el resumen sea de su búsqueda.
 *
 * No comprueba los SHA-256 de los JCS (el nombre de cada objeto, la identidad de la búsqueda y la del
 * resumen), que en el navegador solo se pueden calcular de forma asíncrona, ni las reglas que esos
 * cuatro documentos comprueban aparte de su forma: las que relacionan campos, como el orden de sus
 * listas o que el disco usado no pase del total, y unos topes, como la semilla de 64 bits, la caída
 * máxima del 50 % o el stop loss menor que la apuesta. La API valida cada respuesta con el esquema
 * de su ruta, que las comprueba todas, y da `internal` o `null` en lo que no las cumple. Lo que no
 * pasa es una respuesta inesperada, nunca un estado o un informe inventado.
 * `test/laboratorio-motor.test.tsx` la contrasta con los esquemas.
 */
import type {
  LaboratoryEngine,
  LaboratoryReport,
  LaboratoryReports,
  LaboratorySearch,
  LaboratorySearchConfirmation,
  LaboratorySearches,
} from '@buoh/contracts';

/** Cuántas búsquedas trae como mucho la lista (`LABORATORY_SEARCHES_MAX` de los contratos). */
export const LABORATORY_SEARCHES_MAX = 100;
/** Cuántos informes trae como mucho la lista (`LABORATORY_REPORTS_MAX`): dos años de semanas. */
export const LABORATORY_REPORTS_MAX = 104;

/** Los patrones de los escalares de los contratos (`scalars.ts`, `research.ts` y `api.ts`). */
const UTC_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
const SHA256_ID = /^sha256:[0-9a-f]{64}$/u;
const SHA256_HEX = /^[0-9a-f]{64}$/u;
const COMMIT = /^[0-9a-f]{40}$/u;
const SEMVER = /^(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})$/u;
const SEQUENCE = /^[A-Za-z0-9_]{1,64}$/u;
const QUALITY_PROFILE_ID = /^[A-Za-z0-9_.-]{1,128}$/u;
const CONSTANT = /^(?:-?(?:[1-9][0-9]*(?:\.[0-9]*[1-9])?|0\.[0-9]*[1-9])|0)$/u;
const AMOUNT = /^(?:[1-9][0-9]{0,5}(?:\.[0-9]?[1-9])?|0\.(?:0[1-9]|[1-9][1-9]?))$/u;
const UNIT_FRACTION = /^(?:0\.[0-9]{6}|1\.000000)$/u;
const SIGNED_FIXED6 =
  /^(?:(?:0|[1-9][0-9]{0,14})\.[0-9]{6}|-[1-9][0-9]{0,14}\.[0-9]{6}|-0\.(?:[1-9][0-9]{5}|0[1-9][0-9]{4}|00[1-9][0-9]{3}|000[1-9][0-9]{2}|0000[1-9][0-9]|00000[1-9]))$/u;
const BIG_INTEGER = /^(?:0|-?[1-9][0-9]{0,39})$/u;
const NON_NEGATIVE_BIG_INTEGER = /^(?:0|[1-9][0-9]{0,39})$/u;
const SEED = /^(?:0|[1-9][0-9]{0,19})$/u;
const PYTHON_VERSION = /^3\.[0-9]{1,3}\.[0-9]{1,3}$/u;
const CPU_MODEL = /^[\x20-\x7E]{1,256}$/u;
const PACKAGE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const PACKAGE_VERSION = /^[0-9A-Za-z.+!-]{1,64}$/u;

type Latest = NonNullable<LaboratoryEngine['latest']>;
type Status = NonNullable<Extract<Latest, { source: 'status' }>['status']>;
type Note = NonNullable<Extract<Latest, { source: 'note' }>['note']>;
type NoteSearch = NonNullable<Note['search']>;
type Spec = LaboratorySearch['spec'];
type Summary = NonNullable<LaboratorySearch['summary']>['summary'];
type Report = NonNullable<LaboratoryReport['report']>;
type Grammar = Spec['grammar'];

const SYMBOLS = {
  R_100: true,
  cryBTCUSD: true,
  cryETHUSD: true,
  frxEURUSD: true,
  frxGBPUSD: true,
  frxUSDJPY: true,
  frxXAGUSD: true,
  frxXAUUSD: true,
} as const satisfies Record<Spec['market']['symbol'], true>;

const DATA = { ticks: true, deriv_candles: true } as const satisfies Record<
  Spec['market']['data'],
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
} as const satisfies Record<Grammar['timeframes'][number], true>;

const INDICATORS = {
  atr: true,
  bollinger_pct: true,
  ema: true,
  highest: true,
  hour_utc: true,
  lowest: true,
  price: true,
  return: true,
  rsi: true,
  sma: true,
  volatility: true,
  weekday_utc: true,
  zscore: true,
} as const satisfies Record<Grammar['indicators'][number]['indicator'], true>;

const BOLLINGER_K = { '1': true, '1.5': true, '2': true, '2.5': true, '3': true } as const;

const OPERATORS = {
  crosses_above: true,
  crosses_below: true,
  gt: true,
  gte: true,
  lt: true,
  lte: true,
} as const satisfies Record<Grammar['operators'][number], true>;

const ROLES = { market: true, shuffled: true, r_100: true } as const satisfies Record<
  Spec['series'][number]['role'],
  true
>;

const STAGES = {
  study: true,
  random: true,
  evolutionary: true,
  optuna: true,
  validation: true,
  summary: true,
} as const satisfies Record<NonNullable<Status['search']>['stage'], true>;

const PHASES = {
  registration: true,
  data: true,
  study: true,
  random: true,
  evolutionary: true,
  optuna: true,
  validation: true,
  summary: true,
  replay: true,
  confirmation: true,
} as const satisfies Record<NoteSearch['phases'][number]['phase'], true>;

const AGENDA_STATES = {
  running: true,
  next: true,
  waiting: true,
  done: true,
} as const satisfies Record<Note['agenda'][number]['state'], true>;

const UPDATE_RESULTS = {
  installed: true,
  unchanged: true,
  rejected: true,
  failed: true,
} as const satisfies Record<NonNullable<Status['last_update']>['result'], true>;

const UPDATE_CODES = {
  build_failed: true,
  checks_not_passed: true,
  github_unavailable: true,
  not_first_parent_descendant: true,
  not_merged_by_owner: true,
  tests_failed: true,
} as const satisfies Record<NonNullable<NonNullable<Status['last_update']>['code']>, true>;

const EXCLUSIONS = {
  manifest_hash_mismatch: true,
  object_hash_mismatch: true,
  object_missing: true,
  object_too_large: true,
  record_invalid: true,
} as const satisfies Record<Status['excluded_datasets'][number]['code'], true>;

const ENGINE_ERRORS = {
  api_rejected: true,
  api_unavailable: true,
  checkpoint_failed: true,
  dataset_excluded: true,
  internal: true,
  out_of_memory: true,
  storage_rejected: true,
  storage_unavailable: true,
} as const satisfies Record<Status['errors'][number]['code'], true>;

const AGENDA_REASONS = {
  queued: true,
  not_enough_data: true,
  other_engine_commit: true,
  datasets_not_covered: true,
  sequence_mismatch: true,
  sequence_unknown: true,
  too_many_datasets: true,
  ...ENGINE_ERRORS,
} as const satisfies Record<NonNullable<Note['agenda'][number]['reason']>, true>;

const FILTERS = {
  costs_and_latency: true,
  deflated_sharpe: true,
  min_sample: true,
  neighbors: true,
  subwindows: true,
} as const satisfies Record<Summary['series'][number]['filters'][number]['filter'], true>;

const CONTROL_RESULTS = {
  approved: true,
  not_approved: true,
  not_computed: true,
} as const satisfies Record<NonNullable<Summary['series'][number]['control']>, true>;

const PATTERNS = {
  autocorrelation: true,
  cross_market: true,
  day_of_week: true,
  hour_of_day: true,
  volatility_regime: true,
} as const satisfies Record<Report['patterns'][number]['pattern'], true>;

const REPORT_SEARCH_STATUSES = {
  running: true,
  completed: true,
  interrupted: true,
} as const satisfies Record<Report['searches'][number]['status'], true>;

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

function isInterval(value: unknown): boolean {
  return isStrict(value, ['from_utc', 'to_utc']) && isUtc(value.from_utc) && isUtc(value.to_utc);
}

function isIntRange(value: unknown, min: number, max: number): boolean {
  return (
    isStrict(value, ['min', 'max']) &&
    isInteger(value.min, min, max) &&
    isInteger(value.max, min, max)
  );
}

function isAmountRange(value: unknown): boolean {
  return (
    isStrict(value, ['min', 'max']) && matches(AMOUNT, value.min) && matches(AMOUNT, value.max)
  );
}

function isMarket(value: unknown): boolean {
  return (
    isStrict(value, ['source', 'symbol', 'data', 'quality_profile_id', 'quality_profile_sha256']) &&
    value.source === 'deriv_options' &&
    isKeyOf(SYMBOLS, value.symbol) &&
    isKeyOf(DATA, value.data) &&
    matches(QUALITY_PROFILE_ID, value.quality_profile_id) &&
    matches(SHA256_HEX, value.quality_profile_sha256)
  );
}

function isWindows(value: unknown): boolean {
  return (
    isStrict(value, ['train', 'validation']) &&
    isInterval(value.train) &&
    isInterval(value.validation)
  );
}

function isSearchIndicator(value: unknown): boolean {
  return (
    isStrict(value, ['indicator', 'n', 'k']) &&
    isKeyOf(INDICATORS, value.indicator) &&
    isNullOr(value.n, (n) => isIntRange(n, 1, 500)) &&
    isNullOr(value.k, (k) => isListOf(k, 1, 5, (item) => isKeyOf(BOLLINGER_K, item)))
  );
}

function isConstant(value: unknown): boolean {
  return typeof value === 'string' && value.length <= 40 && CONSTANT.test(value);
}

function isMultiplierSearch(value: unknown): boolean {
  return (
    isStrict(value, ['multipliers', 'stop_loss', 'take_profit', 'max_duration_ms', 'exit_rules']) &&
    isListOf(value.multipliers, 1, 5, (item) => isInteger(item, 1, 10_000)) &&
    isNullOr(value.stop_loss, isAmountRange) &&
    isNullOr(value.take_profit, isAmountRange) &&
    isIntRange(value.max_duration_ms, 1000, 86_400_000) &&
    typeof value.exit_rules === 'boolean'
  );
}

function isCallputSearch(value: unknown): boolean {
  return (
    isStrict(value, ['durations']) &&
    isListOf(
      value.durations,
      1,
      7,
      (item) =>
        isStrict(item, ['duration', 'duration_unit']) &&
        isInteger(item.duration, 1, 240) &&
        (item.duration_unit === 't' || item.duration_unit === 's' || item.duration_unit === 'm'),
    )
  );
}

const GRAMMAR_KEYS = [
  'strategy_schema_version',
  'indicator_library_version',
  'timeframes',
  'indicators',
  'max_indicators',
  'operators',
  'max_groups',
  'max_conditions_per_group',
  'constants',
  'sides',
  'entry_hours',
  'entry_weekdays',
  'multiplier',
  'callput',
  'max_drawdown_percent',
  'signal_expiry_ms',
  'min_seconds_between_entries',
  'max_entries_per_day',
  'max_data_age_ms',
] as const satisfies readonly (keyof Grammar)[];

function isGrammar(value: unknown): boolean {
  return (
    isStrict(value, GRAMMAR_KEYS) &&
    value.strategy_schema_version === '1.0.0' &&
    value.indicator_library_version === '1.0.0' &&
    isListOf(value.timeframes, 1, 7, (item) => isKeyOf(TIMEFRAMES, item)) &&
    isListOf(value.indicators, 1, 13, isSearchIndicator) &&
    isInteger(value.max_indicators, 1, 6) &&
    isListOf(value.operators, 1, 6, (item) => isKeyOf(OPERATORS, item)) &&
    isInteger(value.max_groups, 1, 2) &&
    isInteger(value.max_conditions_per_group, 1, 3) &&
    isListOf(
      value.constants,
      0,
      13,
      (item) =>
        isStrict(item, ['indicator', 'min', 'max']) &&
        isKeyOf(INDICATORS, item.indicator) &&
        isConstant(item.min) &&
        isConstant(item.max),
    ) &&
    isListOf(value.sides, 1, 2, (item) => item === 'down' || item === 'up') &&
    typeof value.entry_hours === 'boolean' &&
    typeof value.entry_weekdays === 'boolean' &&
    isNullOr(value.multiplier, isMultiplierSearch) &&
    isNullOr(value.callput, isCallputSearch) &&
    matches(AMOUNT, value.max_drawdown_percent) &&
    isIntRange(value.signal_expiry_ms, 1000, 60_000) &&
    isIntRange(value.min_seconds_between_entries, 0, 86_400) &&
    isIntRange(value.max_entries_per_day, 1, 500) &&
    isIntRange(value.max_data_age_ms, 1000, 60_000)
  );
}

function isSeriesSpec(value: unknown): boolean {
  return (
    isStrict(value, ['role', 'symbol', 'sequences', 'validation_finalists']) &&
    isKeyOf(ROLES, value.role) &&
    isKeyOf(SYMBOLS, value.symbol) &&
    isListOf(value.sequences, 1, 8, (item) => matches(SEQUENCE, item)) &&
    isInteger(value.validation_finalists, 1, 1000)
  );
}

function isMethods(value: unknown): boolean {
  if (!isStrict(value, ['random', 'evolutionary', 'optuna'])) {
    return false;
  }
  const { random, evolutionary, optuna } = value;
  return (
    isStrict(random, ['candidates']) &&
    isInteger(random.candidates, 1, 100_000_000) &&
    isStrict(evolutionary, [
      'generations',
      'population',
      'tournament_size',
      'crossover_rate',
      'mutation_rate',
    ]) &&
    isInteger(evolutionary.generations, 0, 100_000) &&
    isInteger(evolutionary.population, 2, 100_000) &&
    isInteger(evolutionary.tournament_size, 2, 64) &&
    matches(UNIT_FRACTION, evolutionary.crossover_rate) &&
    matches(UNIT_FRACTION, evolutionary.mutation_rate) &&
    isStrict(optuna, [
      'sampler',
      'objectives',
      'structures',
      'trials_per_structure',
      'batch_size',
    ]) &&
    (optuna.sampler === 'nsga2' || optuna.sampler === 'tpe') &&
    isListOf(
      optuna.objectives,
      1,
      2,
      (item) => item === 'daily_sharpe' || item === 'max_drawdown',
    ) &&
    isInteger(optuna.structures, 0, 1000) &&
    isInteger(optuna.trials_per_structure, 1, 100_000) &&
    isInteger(optuna.batch_size, 1, 1024)
  );
}

const SPEC_KEYS = [
  'schema_version',
  'market',
  'grammar',
  'period',
  'windows',
  'series',
  'primary_metric',
  'methods',
  'seed',
  'execution',
  'versions',
] as const satisfies readonly (keyof Spec)[];

/** `ResearchSearchSpec` 1.0.0, solo su forma. */
function isSpec(value: unknown): value is Spec {
  return (
    isStrict(value, SPEC_KEYS) &&
    value.schema_version === '1.0.0' &&
    isMarket(value.market) &&
    isGrammar(value.grammar) &&
    isInterval(value.period) &&
    isWindows(value.windows) &&
    isListOf(value.series, 2, 3, isSeriesSpec) &&
    value.primary_metric === 'daily_sharpe' &&
    isMethods(value.methods) &&
    matches(SEED, value.seed) &&
    isStrict(value.execution, ['latency_ms', 'cost_scale', 'before_first_quote']) &&
    isInteger(value.execution.latency_ms, 0, 5000) &&
    value.execution.cost_scale === '1' &&
    value.execution.before_first_quote === 'first_quote_backwards' &&
    isStrict(value.versions, ['engine', 'evaluator']) &&
    matches(SEMVER, value.versions.engine) &&
    matches(SEMVER, value.versions.evaluator)
  );
}

function isStatistics(value: unknown): boolean {
  return (
    isStrict(value, ['count', 'sum_micros', 'sum_squares_micros']) &&
    isCount(value.count) &&
    matches(BIG_INTEGER, value.sum_micros) &&
    matches(NON_NEGATIVE_BIG_INTEGER, value.sum_squares_micros)
  );
}

const SUMMARY_SERIES_KEYS = [
  'role',
  'symbol',
  'evaluated',
  'duplicates',
  'validation_measurements',
  'filters',
  'control',
  'list',
  'statistics',
] as const satisfies readonly (keyof Summary['series'][number])[];

function isSummarySeries(value: unknown): boolean {
  return (
    isStrict(value, SUMMARY_SERIES_KEYS) &&
    isKeyOf(ROLES, value.role) &&
    isKeyOf(SYMBOLS, value.symbol) &&
    isStrict(value.evaluated, ['random', 'evolutionary', 'optuna']) &&
    isCount(value.evaluated.random) &&
    isCount(value.evaluated.evolutionary) &&
    isCount(value.evaluated.optuna) &&
    isCount(value.duplicates) &&
    isCount(value.validation_measurements) &&
    isListOf(
      value.filters,
      0,
      5,
      (item) =>
        isStrict(item, ['filter', 'passed']) &&
        isKeyOf(FILTERS, item.filter) &&
        isCount(item.passed),
    ) &&
    isNullOr(value.control, (control) => isKeyOf(CONTROL_RESULTS, control)) &&
    isStrict(value.list, ['manifest_sha256', 'row_count', 'location']) &&
    matches(SHA256_HEX, value.list.manifest_sha256) &&
    isCount(value.list.row_count) &&
    (value.list.location === 'permanente' || value.list.location === 'temporal') &&
    isStrict(value.statistics, ['train', 'validation']) &&
    isStatistics(value.statistics.train) &&
    isStatistics(value.statistics.validation)
  );
}

const SUMMARY_KEYS = [
  'schema_version',
  'search_id',
  'outcome',
  'started_at_utc',
  'finished_at_utc',
  'series',
  'finalists',
  'pbo',
  'environment',
] as const satisfies readonly (keyof Summary)[];

/** `ResearchSearchSummary` 1.0.0, solo su forma. */
function isSummary(value: unknown): value is Summary {
  if (!isStrict(value, SUMMARY_KEYS)) {
    return false;
  }
  const { environment } = value;
  return (
    value.schema_version === '1.0.0' &&
    matches(SHA256_ID, value.search_id) &&
    (value.outcome === 'completed' || value.outcome === 'interrupted') &&
    isUtc(value.started_at_utc) &&
    isUtc(value.finished_at_utc) &&
    isListOf(value.series, 2, 3, isSummarySeries) &&
    isListOf(
      value.finalists,
      0,
      1000,
      (item) =>
        isStrict(item, ['candidate_number', 'strategy_version_id']) &&
        isCount(item.candidate_number) &&
        matches(SHA256_ID, item.strategy_version_id),
    ) &&
    isNullOr(value.pbo, (pbo) => matches(UNIT_FRACTION, pbo)) &&
    isEnvironment(environment)
  );
}

/** El entorno de un resumen (`researchEngineEnvironmentSchema`). */
function isEnvironment(environment: unknown): boolean {
  return (
    isStrict(environment, ['python_version', 'engine_version', 'cpu_model', 'packages']) &&
    matches(PYTHON_VERSION, environment.python_version) &&
    matches(SEMVER, environment.engine_version) &&
    matches(CPU_MODEL, environment.cpu_model) &&
    isListOf(
      environment.packages,
      1,
      64,
      (item) =>
        isStrict(item, ['name', 'version']) &&
        matches(PACKAGE_NAME, item.name) &&
        matches(PACKAGE_VERSION, item.version),
    )
  );
}

type Confirmation = NonNullable<LaboratorySearchConfirmation['confirmation']>;

const CONFIRMATION_SPEC_KEYS = [
  'schema_version',
  'search_id',
  'candidate_numbers',
  'market',
  'period',
  'windows',
  'series',
  'validation_finalists',
  'lists',
  'execution',
  'versions',
  'engine_commit',
] as const satisfies readonly (keyof Confirmation['spec'])[];

/** `ResearchConfirmationSpec` 1.0.0 (ADR-0033 §3), solo su forma. */
function isConfirmationSpec(value: unknown): boolean {
  if (!isStrict(value, CONFIRMATION_SPEC_KEYS)) {
    return false;
  }
  const { market, series, lists, execution, versions } = value;
  return (
    value.schema_version === '1.0.0' &&
    matches(SHA256_ID, value.search_id) &&
    isListOf(value.candidate_numbers, 1, 1000, isCount) &&
    isMarket(market) &&
    (market as Record<string, unknown>).symbol === 'frxXAUUSD' &&
    (market as Record<string, unknown>).data === 'ticks' &&
    isInterval(value.period) &&
    isWindows(value.windows) &&
    isStrict(series, ['symbol', 'sequences']) &&
    series.symbol === 'frxXAUUSD' &&
    isListOf(series.sequences, 1, 8, (item) => matches(SEQUENCE, item)) &&
    isInteger(value.validation_finalists, 1, 1000) &&
    isStrict(lists, ['location', 'manifests']) &&
    lists.location === 'permanente' &&
    isListOf(
      lists.manifests,
      2,
      2,
      (item) =>
        isStrict(item, ['role', 'manifest_sha256']) &&
        (item.role === 'market' || item.role === 'shuffled') &&
        matches(SHA256_HEX, item.manifest_sha256),
    ) &&
    isStrict(execution, ['latency_ms', 'cost_scale', 'before_first_quote']) &&
    isInteger(execution.latency_ms, 0, 5000) &&
    execution.cost_scale === '1' &&
    execution.before_first_quote === 'first_quote_backwards' &&
    isStrict(versions, ['engine', 'evaluator']) &&
    matches(SEMVER, versions.engine) &&
    matches(SEMVER, versions.evaluator) &&
    matches(COMMIT, value.engine_commit)
  );
}

/** Una medición de una finalista en millonésimas, con sus operaciones. */
function isMeasurement(value: unknown, train: boolean): boolean {
  const keys = train
    ? ['metric_micros', 'trade_count', 'decisions_fingerprint']
    : ['metric_micros', 'trade_count'];
  return (
    isStrict(value, keys) &&
    isInteger(value.metric_micros, -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER) &&
    isCount(value.trade_count) &&
    (!train || matches(SHA256_HEX, value.decisions_fingerprint))
  );
}

const CONFIRMATION_SUMMARY_KEYS = [
  'schema_version',
  'confirmation_id',
  'outcome',
  'started_at_utc',
  'finished_at_utc',
  'finalists',
  'statistics',
  'environment',
] as const satisfies readonly (keyof NonNullable<Confirmation['summary']>['summary'])[];

/** `ResearchConfirmationSummary` 1.0.0 (ADR-0033 §4), solo su forma. */
function isConfirmationSummary(value: unknown): boolean {
  return (
    isStrict(value, CONFIRMATION_SUMMARY_KEYS) &&
    value.schema_version === '1.0.0' &&
    matches(SHA256_ID, value.confirmation_id) &&
    (value.outcome === 'completed' || value.outcome === 'interrupted') &&
    isUtc(value.started_at_utc) &&
    isUtc(value.finished_at_utc) &&
    isListOf(
      value.finalists,
      1,
      1000,
      (item) =>
        isStrict(item, ['candidate_number', 'strategy_version_id', 'train', 'validation']) &&
        isCount(item.candidate_number) &&
        matches(SHA256_ID, item.strategy_version_id) &&
        isNullOr(item.train, (train) => isMeasurement(train, true)) &&
        isNullOr(item.validation, (validation) => isMeasurement(validation, false)),
    ) &&
    isStrict(value.statistics, ['train', 'validation']) &&
    isStatistics(value.statistics.train) &&
    isStatistics(value.statistics.validation) &&
    isEnvironment(value.environment)
  );
}

const STATUS_KEYS = [
  'schema_version',
  'written_at_utc',
  'engine_version',
  'search',
  'candidates_per_hour',
  'last_checkpoint_utc',
  'last_update',
  'disk',
  'memory',
  'excluded_datasets',
  'errors',
] as const satisfies readonly (keyof Status)[];

function isStatusSearch(value: unknown): boolean {
  return (
    isStrict(value, ['search_id', 'started_at_utc', 'stage', 'role', 'candidates_evaluated']) &&
    matches(SHA256_ID, value.search_id) &&
    isUtc(value.started_at_utc) &&
    isKeyOf(STAGES, value.stage) &&
    isKeyOf(ROLES, value.role) &&
    isCount(value.candidates_evaluated)
  );
}

function isUpdate(value: unknown): boolean {
  return (
    isStrict(value, ['checked_at_utc', 'commit', 'result', 'code']) &&
    isUtc(value.checked_at_utc) &&
    isNullOr(value.commit, (commit) => matches(COMMIT, commit)) &&
    isKeyOf(UPDATE_RESULTS, value.result) &&
    isNullOr(value.code, (code) => isKeyOf(UPDATE_CODES, code))
  );
}

/** `ResearchEngineStatus` 1.0.0, solo su forma. */
function isStatus(value: unknown): value is Status {
  return (
    isStrict(value, STATUS_KEYS) &&
    value.schema_version === '1.0.0' &&
    isNullOr(value.search, isStatusSearch) &&
    hasEngineFields(value)
  );
}

/** Los campos que la nota comparte con el estado de cada hora, solo su forma. */
function hasEngineFields(value: Record<string, unknown>): boolean {
  return (
    isUtc(value.written_at_utc) &&
    matches(SEMVER, value.engine_version) &&
    isCount(value.candidates_per_hour) &&
    isNullOr(value.last_checkpoint_utc, isUtc) &&
    isNullOr(value.last_update, isUpdate) &&
    isStrict(value.disk, ['used_bytes', 'total_bytes']) &&
    isCount(value.disk.used_bytes) &&
    isCount(value.disk.total_bytes) &&
    isStrict(value.memory, ['anon_bytes', 'max_bytes']) &&
    isCount(value.memory.anon_bytes) &&
    isCount(value.memory.max_bytes) &&
    isListOf(
      value.excluded_datasets,
      0,
      1000,
      (item) =>
        isStrict(item, ['dataset_id', 'code']) &&
        matches(SHA256_ID, item.dataset_id) &&
        isKeyOf(EXCLUSIONS, item.code),
    ) &&
    isListOf(
      value.errors,
      0,
      100,
      (item) =>
        isStrict(item, ['code', 'count', 'last_at_utc']) &&
        isKeyOf(ENGINE_ERRORS, item.code) &&
        isInteger(item.count, 1, Number.MAX_SAFE_INTEGER) &&
        isUtc(item.last_at_utc),
    )
  );
}

const NOTE_KEYS = [
  'schema_version',
  'written_at_utc',
  'engine_version',
  'main',
  'search',
  'candidates_per_hour',
  'last_checkpoint_utc',
  'last_update',
  'disk',
  'memory',
  'excluded_datasets',
  'agenda',
  'hourly',
  'errors',
] as const satisfies readonly (keyof Note)[];

const AGENDA_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;

function isNoteSearch(value: unknown): boolean {
  return (
    isStrict(value, ['search_id', 'started_at_utc', 'phases', 'series']) &&
    matches(SHA256_ID, value.search_id) &&
    isUtc(value.started_at_utc) &&
    // Las tres fases de toda la búsqueda, las cuatro de cada una de sus tres series como mucho, y
    // el resumen, la repetición y la confirmación en ticks (ADR-0033 §8).
    isListOf(
      value.phases,
      1,
      18,
      (item) =>
        isStrict(item, ['phase', 'role', 'started_at_utc']) &&
        isKeyOf(PHASES, item.phase) &&
        isNullOr(item.role, (role) => isKeyOf(ROLES, role)) &&
        isUtc(item.started_at_utc),
    ) &&
    isListOf(
      value.series,
      2,
      3,
      (item) =>
        isStrict(item, ['role', 'budget', 'candidates_evaluated']) &&
        isKeyOf(ROLES, item.role) &&
        isCount(item.budget) &&
        isCount(item.candidates_evaluated),
    )
  );
}

/** `ResearchEngineNote`, la 2.0.0 de `ResearchEngineStatus` (ADR-0027 §2), solo su forma. */
function isNote(value: unknown): value is Note {
  return (
    isStrict(value, NOTE_KEYS) &&
    value.schema_version === '2.0.0' &&
    isStrict(value.main, ['last_at_utc', 'next_by_utc']) &&
    isUtc(value.main.last_at_utc) &&
    isUtc(value.main.next_by_utc) &&
    isNullOr(value.search, isNoteSearch) &&
    hasEngineFields(value) &&
    isListOf(
      value.agenda,
      0,
      64,
      (item) =>
        isStrict(item, ['name', 'state', 'reason', 'search_id']) &&
        matches(AGENDA_NAME, item.name) &&
        item.name.length <= 64 &&
        isKeyOf(AGENDA_STATES, item.state) &&
        isNullOr(item.reason, (reason) => isKeyOf(AGENDA_REASONS, reason)) &&
        isNullOr(item.search_id, (id) => matches(SHA256_ID, id)),
    ) &&
    isListOf(
      value.hourly,
      0,
      48,
      (item) =>
        isStrict(item, ['at_utc', 'candidates', 'anon_bytes', 'disk_used_bytes']) &&
        isUtc(item.at_utc) &&
        isCount(item.candidates) &&
        isCount(item.anon_bytes) &&
        isCount(item.disk_used_bytes),
    )
  );
}

function isFinding(value: unknown): boolean {
  return (
    isStrict(value, ['search_id', 'candidate_number', 'strategy_version_id']) &&
    matches(SHA256_ID, value.search_id) &&
    isCount(value.candidate_number) &&
    matches(SHA256_ID, value.strategy_version_id)
  );
}

function isProposal(value: unknown): boolean {
  return (
    isStrict(value, [
      'search_id',
      'candidate_number',
      'strategy_version_id',
      'demonstration',
      'frozen_at_utc',
    ]) &&
    matches(SHA256_ID, value.search_id) &&
    isCount(value.candidate_number) &&
    matches(SHA256_ID, value.strategy_version_id) &&
    typeof value.demonstration === 'boolean' &&
    isUtc(value.frozen_at_utc)
  );
}

type ReportOf<V extends Report['schema_version']> = Extract<Report, { schema_version: V }>;

const REPORT_COMMON_KEYS = [
  'schema_version',
  'week',
  'engine_versions',
  'searches',
  'candidates_evaluated',
  'controls',
  'inconsistent_searches',
  'patterns',
  'proposals',
  'not_live_findings',
  'not_found',
] as const satisfies readonly (keyof Report)[];

const REPORT_SEARCH_KEYS = [
  'search_id',
  'engine_version',
  'symbol',
  'data',
  'status',
  'summary_sha256',
  'candidates_evaluated',
  'finalists',
  'controls',
] as const satisfies readonly (keyof Report['searches'][number])[];

const CONTROLS_KEYS = ['engine_version', 'considered', 'approved', 'failing'] as const;

function isReportSearchFields(value: Record<string, unknown>): boolean {
  return (
    matches(SHA256_ID, value.search_id) &&
    matches(SEMVER, value.engine_version) &&
    isKeyOf(SYMBOLS, value.symbol) &&
    isKeyOf(DATA, value.data) &&
    isKeyOf(REPORT_SEARCH_STATUSES, value.status) &&
    isNullOr(value.summary_sha256, (sha) => matches(SHA256_HEX, sha)) &&
    isCount(value.candidates_evaluated) &&
    isCount(value.finalists) &&
    isListOf(
      value.controls,
      0,
      2,
      (item) =>
        isStrict(item, ['role', 'result']) &&
        (item.role === 'shuffled' || item.role === 'r_100') &&
        isKeyOf(CONTROL_RESULTS, item.result),
    )
  );
}

function isMarketFilters(value: unknown): boolean {
  return (
    isStrict(value, ['measured', 'filters']) &&
    isCount(value.measured) &&
    isListOf(
      value.filters,
      5,
      5,
      (item) =>
        isStrict(item, ['filter', 'passed']) &&
        isKeyOf(FILTERS, item.filter) &&
        isCount(item.passed),
    )
  );
}

function isPattern(value: unknown): boolean {
  return (
    isStrict(value, ['pattern', 'symbol', 'other_symbol', 'bucket', 'window', 'value', 'sample']) &&
    isKeyOf(PATTERNS, value.pattern) &&
    isKeyOf(SYMBOLS, value.symbol) &&
    isNullOr(value.other_symbol, (symbol) => isKeyOf(SYMBOLS, symbol)) &&
    isNullOr(value.bucket, (bucket) => isInteger(bucket, 0, 1000)) &&
    isInterval(value.window) &&
    matches(SIGNED_FIXED6, value.value) &&
    isCount(value.sample)
  );
}

function isControlsFields(value: Record<string, unknown>): boolean {
  return (
    matches(SEMVER, value.engine_version) &&
    isInteger(value.considered, 0, 20) &&
    isInteger(value.approved, 0, 20) &&
    typeof value.failing === 'boolean'
  );
}

/** Lo que comparten la 1.0.0 y la 1.1.0, sin las búsquedas, los controles y las candidatas. */
function isReportCommon(value: Record<string, unknown>): boolean {
  return (
    isInterval(value.week) &&
    isListOf(value.engine_versions, 1, 16, (item) => matches(SEMVER, item)) &&
    isCount(value.candidates_evaluated) &&
    isListOf(value.inconsistent_searches, 0, 500, (item) => matches(SHA256_ID, item)) &&
    isListOf(value.patterns, 0, 2000, isPattern) &&
    isListOf(value.not_live_findings, 0, 100, isFinding) &&
    isListOf(
      value.not_found,
      0,
      16,
      (item) =>
        isStrict(item, ['symbol', 'data']) &&
        isKeyOf(SYMBOLS, item.symbol) &&
        isKeyOf(DATA, item.data),
    )
  );
}

/** `ResearchWeeklyReport` 1.0.0 o 1.1.0, solo su forma. */
function isReport(value: unknown): value is Report {
  if (isStrict(value, [...REPORT_COMMON_KEYS, 'parity_mismatch_versions'])) {
    return (
      value.schema_version === '1.0.0' &&
      isReportCommon(value) &&
      isListOf(
        value.searches,
        0,
        500,
        (item) => isStrict(item, REPORT_SEARCH_KEYS) && isReportSearchFields(item),
      ) &&
      isStrict(value.controls, CONTROLS_KEYS) &&
      isControlsFields(value.controls) &&
      isListOf(value.parity_mismatch_versions, 0, 16, (item) => matches(SEMVER, item)) &&
      isListOf(value.proposals, 0, 100, isFinding)
    );
  }
  if (!isStrict(value, [...REPORT_COMMON_KEYS, 'parity_mismatches'])) {
    return false;
  }
  return (
    value.schema_version === '1.1.0' &&
    isReportCommon(value) &&
    isListOf(
      value.searches,
      0,
      500,
      (item) =>
        isStrict(item, [...REPORT_SEARCH_KEYS, 'market_filters']) &&
        isReportSearchFields(item) &&
        isNullOr(item.market_filters, isMarketFilters),
    ) &&
    isStrict(value.controls, [...CONTROLS_KEYS, 'stopped_since_utc']) &&
    isControlsFields(value.controls) &&
    isNullOr(value.controls.stopped_since_utc, isUtc) &&
    isListOf(
      value.parity_mismatches,
      0,
      16,
      (item) =>
        isStrict(item, ['engine_version', 'found_at_utc']) &&
        matches(SEMVER, item.engine_version) &&
        isUtc(item.found_at_utc),
    ) &&
    isListOf(value.proposals, 0, 100, isProposal)
  );
}

/** Las versiones con una diferencia de paridad que nombra un informe, de las dos versiones. */
export function parityMismatchVersions(report: Report): readonly string[] {
  return report.schema_version === '1.0.0'
    ? report.parity_mismatch_versions
    : report.parity_mismatches.map((item) => item.engine_version);
}

export type ReportV1 = ReportOf<'1.0.0'>;
export type ReportV11 = ReportOf<'1.1.0'>;

/** Cada uno una vez y del más nuevo al más viejo por `time`. */
function isUniqueNewestFirst<T>(
  items: readonly T[],
  id: (item: T) => string,
  time: (item: T) => string,
) {
  const ids = items.map(id);
  return (
    new Set(ids).size === ids.length &&
    items.every((item, index) => {
      const newer = index === 0 ? undefined : items[index - 1];
      return newer === undefined || time(newer) >= time(item);
    })
  );
}

/** La carpeta de una hora UTC que existe, como `isNoteHour` de `@buoh/contracts`. */
function isNoteHour(value: unknown): boolean {
  if (!matches(/^\d{4}-\d{2}-\d{2}T\d{2}$/u, value)) {
    return false;
  }
  const ms = Date.parse(`${value}:00:00.000Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 13) === value;
}

/** Cuántas secuencias traen como mucho los datos del motor (`LABORATORY_DATASETS_SEQUENCES_MAX`). */
export const LABORATORY_DATASETS_SEQUENCES_MAX = 64;

const SEQUENCE_DATA = { candles: true, records: true, ticks: true } as const;
/** El tope de tramos de una secuencia (`RESEARCH_DATASET_SET_MAX`). */
const DATASETS_INTERVALS_MAX = 10_000;

/**
 * Un tramo verificado de una secuencia, como en `ResearchDatasets`: sus logs, sus datasets y sus
 * instantes, los dos o ninguno y en orden, sin ellos en una de registros.
 */
function isDatasetsInterval(value: unknown, data: unknown): boolean {
  if (
    !isStrict(value, ['first_log', 'last_log', 'dataset_count', 'from_utc', 'to_utc']) ||
    !isInteger(value.first_log, 1, 999_999) ||
    !isInteger(value.last_log, value.first_log, 999_999) ||
    !isInteger(value.dataset_count, 1, Number.MAX_SAFE_INTEGER) ||
    !isNullOr(value.from_utc, isUtc) ||
    !isNullOr(value.to_utc, isUtc)
  ) {
    return false;
  }
  const from = value.from_utc as string | null;
  const to = value.to_utc as string | null;
  return (
    (from === null) === (to === null) &&
    (from === null || to === null || to >= from) &&
    (data !== 'records' || from === null)
  );
}

/**
 * Una secuencia de los datos del motor (PR 2b de ADR-0027 §9), con las reglas de su esquema: los
 * instantes, los dos o ninguno y en orden, sin ellos en una de registros o sin datasets; los tramos,
 * por sus logs y sin solaparse, sin pasar de lo publicado y dentro de los instantes de la secuencia.
 */
function isDatasetsSequence(value: unknown): boolean {
  if (
    !isStrict(value, ['sequence', 'data', 'dataset_count', 'from_utc', 'to_utc', 'intervals']) ||
    !matches(SEQUENCE, value.sequence) ||
    !isKeyOf(SEQUENCE_DATA, value.data) ||
    !isCount(value.dataset_count) ||
    !isNullOr(value.from_utc, isUtc) ||
    !isNullOr(value.to_utc, isUtc) ||
    !isListOf(value.intervals, 0, DATASETS_INTERVALS_MAX, (item) =>
      isDatasetsInterval(item, value.data),
    )
  ) {
    return false;
  }
  const from = value.from_utc as string | null;
  const to = value.to_utc as string | null;
  if (
    (from === null) !== (to === null) ||
    (from !== null && to !== null && to < from) ||
    ((value.data === 'records' || value.dataset_count === 0) && from !== null)
  ) {
    return false;
  }
  const intervals = value.intervals as {
    first_log: number;
    last_log: number;
    dataset_count: number;
    from_utc: string | null;
    to_utc: string | null;
  }[];
  const verified = intervals.reduce((sum, interval) => sum + interval.dataset_count, 0);
  return (
    verified <= value.dataset_count &&
    intervals.every((interval, index) => {
      const previous = index === 0 ? undefined : intervals[index - 1];
      const inside =
        interval.from_utc === null ||
        interval.to_utc === null ||
        (from !== null && to !== null && interval.from_utc >= from && interval.to_utc <= to);
      return (previous === undefined || interval.first_log > previous.last_log) && inside;
    })
  );
}

/** Los datos del motor (`LaboratoryEngine.datasets`), por el nombre de su secuencia, sin repetir. */
function isDatasets(value: unknown): boolean {
  if (
    !isStrict(value, ['read_at_utc', 'sequences']) ||
    !isUtc(value.read_at_utc) ||
    !isListOf(value.sequences, 0, LABORATORY_DATASETS_SEQUENCES_MAX, isDatasetsSequence)
  ) {
    return false;
  }
  const names = value.sequences.map((item) => (item as { sequence: string }).sequence);
  return names.every((name, index) => index === 0 || (names[index - 1] ?? '') < name);
}

/**
 * Lo más nuevo del motor como `LaboratoryEngine` si cumple el contrato, o `null`: la nota de cada
 * minuto con la carpeta de su hora, o el estado de cada hora (ADR-0027 §6), y los datos que puede
 * usar el motor (su PR 2b).
 */
export function readLaboratoryEngine(value: unknown): LaboratoryEngine | null {
  if (
    !isStrict(value, ['read_at_utc', 'latest', 'too_many_objects', 'future_notes', 'datasets']) ||
    !isUtc(value.read_at_utc) ||
    typeof value.too_many_objects !== 'boolean' ||
    typeof value.future_notes !== 'boolean' ||
    !isNullOr(value.datasets, isDatasets)
  ) {
    return null;
  }
  const { latest } = value;
  if (latest === null) {
    return value as unknown as LaboratoryEngine;
  }
  const named = (item: Record<string, unknown>) =>
    matches(SHA256_HEX, item.object_sha256) && isUtc(item.stored_at_utc);
  const valid =
    !value.too_many_objects &&
    (isStrict(latest, ['source', 'hour', 'object_sha256', 'stored_at_utc', 'note'])
      ? latest.source === 'note' &&
        isNoteHour(latest.hour) &&
        named(latest) &&
        isNullOr(latest.note, isNote)
      : isStrict(latest, ['source', 'object_sha256', 'stored_at_utc', 'status']) &&
        latest.source === 'status' &&
        named(latest) &&
        isNullOr(latest.status, isStatus));
  return valid ? (value as unknown as LaboratoryEngine) : null;
}

const SEARCH_ENTRY_KEYS = [
  'search_id',
  'registered_at_utc',
  'market',
  'windows',
  'summary',
] as const satisfies readonly (keyof LaboratorySearches['searches'][number])[];

function isSearchEntry(value: unknown): boolean {
  return (
    isStrict(value, SEARCH_ENTRY_KEYS) &&
    matches(SHA256_ID, value.search_id) &&
    isUtc(value.registered_at_utc) &&
    isMarket(value.market) &&
    isWindows(value.windows) &&
    isNullOr(
      value.summary,
      (summary) =>
        isStrict(summary, ['summary_id', 'summarized_at_utc', 'outcome', 'finalists']) &&
        matches(SHA256_ID, summary.summary_id) &&
        isUtc(summary.summarized_at_utc) &&
        (summary.outcome === 'completed' || summary.outcome === 'interrupted') &&
        isCount(summary.finalists),
    )
  );
}

/** La lista de búsquedas como `LaboratorySearches` si cumple el contrato, o `null`. */
export function readLaboratorySearches(value: unknown): LaboratorySearches | null {
  if (
    !isStrict(value, ['searches', 'truncated']) ||
    typeof value.truncated !== 'boolean' ||
    !isListOf(value.searches, 0, LABORATORY_SEARCHES_MAX, isSearchEntry)
  ) {
    return null;
  }
  const searches = value.searches as LaboratorySearches['searches'];
  return isUniqueNewestFirst(
    searches,
    (item) => item.search_id,
    (item) => item.registered_at_utc,
  )
    ? (value as unknown as LaboratorySearches)
    : null;
}

/**
 * Una búsqueda con su especificación y su resumen como `LaboratorySearch` si cumple el contrato, es
 * la pedida y su resumen es de ella, o `null`.
 */
export function readLaboratorySearch(value: unknown, searchId: string): LaboratorySearch | null {
  if (
    !isStrict(value, ['search_id', 'registered_at_utc', 'spec', 'summary']) ||
    value.search_id !== searchId ||
    !matches(SHA256_ID, value.search_id) ||
    !isUtc(value.registered_at_utc) ||
    !isSpec(value.spec)
  ) {
    return null;
  }
  const { summary } = value;
  const valid =
    summary === null ||
    (isStrict(summary, ['summary_id', 'summarized_at_utc', 'summary']) &&
      matches(SHA256_ID, summary.summary_id) &&
      isUtc(summary.summarized_at_utc) &&
      isSummary(summary.summary) &&
      summary.summary.search_id === searchId);
  return valid ? (value as unknown as LaboratorySearch) : null;
}

/**
 * La confirmación en ticks de una búsqueda como `LaboratorySearchConfirmation` si cumple el
 * contrato, salvo sus SHA-256 y las reglas entre los campos de sus dos documentos, es la de la
 * búsqueda pedida y su resumen es de ella, o `null` (ADR-0033 §3 y §4; PR 3d2 de su §9).
 */
export function readLaboratorySearchConfirmation(
  value: unknown,
  searchId: string,
): LaboratorySearchConfirmation | null {
  if (!isStrict(value, ['search_id', 'confirmation']) || value.search_id !== searchId) {
    return null;
  }
  const { confirmation } = value;
  if (confirmation === null) {
    return value as unknown as LaboratorySearchConfirmation;
  }
  if (
    !isStrict(confirmation, ['confirmation_id', 'registered_at_utc', 'spec', 'summary']) ||
    !matches(SHA256_ID, confirmation.confirmation_id) ||
    !isUtc(confirmation.registered_at_utc) ||
    !isConfirmationSpec(confirmation.spec) ||
    (confirmation.spec as Record<string, unknown>).search_id !== searchId
  ) {
    return null;
  }
  const { summary } = confirmation;
  const valid =
    summary === null ||
    (isStrict(summary, ['summary_id', 'summarized_at_utc', 'statistics', 'summary']) &&
      matches(SHA256_ID, summary.summary_id) &&
      isUtc(summary.summarized_at_utc) &&
      (summary.statistics === 'consistent' || summary.statistics === 'inconsistent') &&
      isConfirmationSummary(summary.summary) &&
      (summary.summary as Record<string, unknown>).confirmation_id ===
        confirmation.confirmation_id);
  return valid ? (value as unknown as LaboratorySearchConfirmation) : null;
}

/** La lista de informes como `LaboratoryReports` si cumple el contrato, o `null`. */
export function readLaboratoryReports(value: unknown): LaboratoryReports | null {
  if (
    !isStrict(value, ['reports', 'truncated', 'too_many_objects']) ||
    typeof value.truncated !== 'boolean' ||
    typeof value.too_many_objects !== 'boolean' ||
    !isListOf(
      value.reports,
      0,
      LABORATORY_REPORTS_MAX,
      (item) =>
        isStrict(item, ['object_sha256', 'stored_at_utc']) &&
        matches(SHA256_HEX, item.object_sha256) &&
        isUtc(item.stored_at_utc),
    )
  ) {
    return null;
  }
  const reports = value.reports as LaboratoryReports['reports'];
  if (value.too_many_objects && (reports.length > 0 || value.truncated)) {
    return null;
  }
  return isUniqueNewestFirst(
    reports,
    (item) => item.object_sha256,
    (item) => item.stored_at_utc,
  )
    ? (value as unknown as LaboratoryReports)
    : null;
}

/** Un informe semanal como `LaboratoryReport` si cumple el contrato y es el pedido, o `null`. */
export function readLaboratoryReport(
  value: unknown,
  objectSha256: string,
): LaboratoryReport | null {
  return isStrict(value, ['object_sha256', 'report']) &&
    value.object_sha256 === objectSha256 &&
    matches(SHA256_HEX, value.object_sha256) &&
    isNullOr(value.report, isReport)
    ? (value as unknown as LaboratoryReport)
    : null;
}
