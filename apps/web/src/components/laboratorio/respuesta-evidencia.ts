/**
 * La forma de las respuestas del informe de evidencia y de la decisión del propietario,
 * `GET /api/v1/estrategias/{id}/informe` (`StrategyEvidence`) y
 * `POST /api/v1/estrategias/{id}/decision` (`StrategyDecision`), comprobada en el navegador antes
 * de dibujarla (ADR-0025 §11; PR 7 de su §15; CONTRIBUTING, «Reglas de implementación»). Como las
 * demás del Laboratorio, no usa los esquemas de `@buoh/contracts`, cuya entrada principal carga
 * módulos de Node, y repite sus reglas de forma: objetos estrictos, los valores, formatos y rangos de
 * cada campo de `EvidenceReport` 1.0.0, con su registro previo y las métricas de cada ventana, y los
 * topes de sus listas. De las reglas entre campos comprueba las que la vista necesita para no
 * engañar: que el informe y la decisión son de la versión pedida, que solo una «no validada» lleva
 * código, que la prueba por apuestas, el contexto y la línea base van con el resultado fuera de
 * muestra, que solo una de demostración va sin criterio de promoción, que solo aprobar crea la versión
 * de `shadow`, que solo hay decisión con un informe y no antes que él, y que la respuesta de una
 * decisión es la pedida.
 *
 * No comprueba la identidad del informe, el SHA-256 de su JCS, que en el navegador solo se puede
 * calcular de forma asíncrona, ni sus demás reglas entre campos (las ventanas, las subventanas, los
 * días de la ventana fuera de muestra, el orden de las versiones congeladas o el criterio de
 * promoción): la API ya responde `internal` a una fila que no cumple el esquema de su ruta, que las
 * comprueba todas. `test/laboratorio-evidencia.test.tsx` la contrasta con el esquema.
 */
import type {
  EvidenceReport,
  StrategyDecision,
  StrategyDecisionRequest,
  StrategyEvidence,
} from '@buoh/contracts';
import { ASSUMPTIONS, ERROR_CODES, isMetrics } from './respuesta-backtests';

/** Las versiones congeladas que trae como mucho un informe (`EVIDENCE_FROZEN_VERSIONS_MAX`). */
export const EVIDENCE_FROZEN_VERSIONS_MAX = 2000;
/** Las vecinas que trae como mucho (`FREEZE_NEIGHBORS_MAX`). */
const NEIGHBORS_MAX = 24;
/** La ventana de los controles del motor (`CONTROLS_WINDOW`). */
const CONTROLS_WINDOW = 20;

/** Los patrones de los escalares del contrato (`scalars.ts`, `research.ts` y `evaluation.ts`). */
const UTC_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const SHA256_ID = /^sha256:[0-9a-f]{64}$/u;
const SHA256_HEX = /^[0-9a-f]{64}$/u;
const STRATEGY_ID = /^[a-z0-9][a-z0-9_-]{2,63}$/u;
const SEMANTIC_VERSION = /^(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})$/u;
const UNIT_FRACTION = /^(?:0\.[0-9]{6}|1\.000000)$/u;
const FIXED6 = /^(?:0|[1-9][0-9]{0,14})\.[0-9]{6}$/u;
const WEALTH = /^(?:0|[1-9][0-9]{0,308})\.[0-9]{6}$/u;
const SIGNED_FIXED6 =
  /^(?:(?:0|[1-9][0-9]{0,14})\.[0-9]{6}|-[1-9][0-9]{0,14}\.[0-9]{6}|-0\.(?:[1-9][0-9]{5}|0[1-9][0-9]{4}|00[1-9][0-9]{3}|000[1-9][0-9]{2}|0000[1-9][0-9]|00000[1-9]))$/u;
const AMOUNT = /^(?:[1-9][0-9]{0,5}(?:\.[0-9]?[1-9])?|0\.(?:0[1-9]|[1-9][1-9]?))$/u;
const BIG_INTEGER = /^(?:0|-?[1-9][0-9]{0,39})$/u;
const NON_NEGATIVE_BIG_INTEGER = /^(?:0|[1-9][0-9]{0,39})$/u;
/** El texto del propietario: sin controles ni marcas de dirección (`ownerTextSchema`). */
const OWNER_TEXT =
  // eslint-disable-next-line no-control-regex -- el patrón existe para rechazar esos caracteres.
  /^[^\u0000-\u0009\u000B-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\uD800-\uDFFF]*$/u;

type Outcome = EvidenceReport['outcome'];
type Code = NonNullable<EvidenceReport['code']>;

const OUTCOMES = {
  demonstration: true,
  failed: true,
  not_validated: true,
  passed: true,
} as const satisfies Record<Outcome, true>;

/** `NOT_VALIDATED_CODES`: los del backtest y los de la revisión técnica y de la prueba. */
const CODES: Readonly<Record<Code, true>> = {
  ...ERROR_CODES,
  data_unavailable: true,
  definition_mismatch: true,
  filters_mismatch: true,
  hash_mismatch: true,
  parity_not_matched: true,
  pre_registration_incomplete: true,
  baseline_unavailable: true,
  betting_invalid: true,
  insufficient_sample: true,
};

/** Los códigos con los que no hay resultado fuera de muestra (`NO_RESULT_CODES`). */
const WITH_RESULT: ReadonlySet<string> = new Set([
  'baseline_unavailable',
  'betting_invalid',
  'insufficient_sample',
]);

const VARIANTS = ['cost_scale_1.5', 'cost_scale_2', 'latency_0', 'latency_2000'] as const;
const MECHANISMS = {
  autocorrelation: true,
  cross_market: true,
  day_of_week: true,
  hour_of_day: true,
  volatility_regime: true,
  not_identified: true,
} as const satisfies Record<EvidenceReport['vps_asserted']['mechanism'], true>;
const LIMITATIONS = {
  baseline_approximate: true,
  confirmed_in_ticks: true,
  demonstration_no_edge: true,
  no_neighbors: true,
  shuffled_control_only: true,
  statistics_asserted: true,
  vps_asserted: true,
} as const satisfies Record<EvidenceReport['limitations'][number], true>;
const CONTROL_ROLES = { shuffled: true, r_100: true } as const;
const CONTROL_RESULTS = { approved: true, not_approved: true, not_computed: true } as const;
const LIVE_SYMBOLS = { R_100: true, frxXAUUSD: true } as const;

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

function isCount(value: unknown): value is number {
  return isInteger(value, 0, Number.MAX_SAFE_INTEGER);
}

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

function isInterval(value: unknown): boolean {
  return isStrict(value, ['from_utc', 'to_utc']) && isUtc(value.from_utc) && isUtc(value.to_utc);
}

function isWindow(value: unknown): boolean {
  return (
    isStrict(value, ['backtest_id', 'result_logical_sha256', 'metrics', 'daily_sharpe']) &&
    matches(SHA256_ID, value.backtest_id) &&
    matches(SHA256_HEX, value.result_logical_sha256) &&
    isMetrics(value.metrics) &&
    isStrict(value.daily_sharpe, ['days', 'sharpe', 'skewness', 'kurtosis']) &&
    isCount(value.daily_sharpe.days) &&
    isNullOr(value.daily_sharpe.sharpe, (item) => matches(SIGNED_FIXED6, item)) &&
    isNullOr(value.daily_sharpe.skewness, (item) => matches(SIGNED_FIXED6, item)) &&
    isNullOr(value.daily_sharpe.kurtosis, (item) => matches(FIXED6, item))
  );
}

function isDeflated(value: unknown): boolean {
  return (
    isStrict(value, ['n', 'variance', 'expected_max', 'value']) &&
    isCount(value.n) &&
    matches(FIXED6, value.variance) &&
    matches(FIXED6, value.expected_max) &&
    isNullOr(value.value, (item) => matches(UNIT_FRACTION, item))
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

function isFamilyCount(value: unknown): boolean {
  return isStrict(value, ['n', 'statistics']) && isCount(value.n) && isStatistics(value.statistics);
}

const PRE_REGISTRATION_KEYS = [
  'schema_version',
  'evaluation_id',
  'registered_at_utc',
  'strategy',
  'origin',
  'hypothesis',
  'mechanism',
  'universe',
  'dataset_set_id',
  'windows',
  'validation_trades',
  'execution',
  'backtest_versions',
  'metrics',
  'baseline',
  'family',
  'promotion',
  'pause',
  'retirement',
  'demonstration',
] as const satisfies readonly (keyof EvidenceReport['pre_registration'])[];

/**
 * Un objeto con exactamente las claves `keys` y, si la lleva, `confirmation`: la de una versión
 * confirmada en ticks (ADR-0033 §6; PR 3d3 de su §9), que las demás no llevan.
 */
function isStrictWithConfirmation(
  value: unknown,
  keys: readonly string[],
): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    (Object.hasOwn(value, 'confirmation')
      ? isStrict(value, [...keys, 'confirmation'])
      : isStrict(value, keys))
  );
}

/** Las dos familias de una versión confirmada en ticks, que suma la del registro previo. */
function isConfirmationFamilies(value: unknown): boolean {
  return (
    isStrict(value, ['confirmation_id', 'candles', 'ticks']) &&
    matches(SHA256_ID, value.confirmation_id) &&
    isStrict(value.candles, ['validation', 'train']) &&
    isFamilyCount(value.candles.validation) &&
    isFamilyCount(value.candles.train) &&
    isStrict(value.ticks, ['validation', 'train']) &&
    isFamilyCount(value.ticks.validation) &&
    isFamilyCount(value.ticks.train)
  );
}

/** La confirmación del informe: la suya, su búsqueda en velas y la validación en velas. */
function isReportConfirmation(value: unknown): boolean {
  return (
    isStrict(value, ['confirmation_id', 'search_id', 'candle_validation']) &&
    matches(SHA256_ID, value.confirmation_id) &&
    matches(SHA256_ID, value.search_id) &&
    isStrict(value.candle_validation, ['metric_micros', 'trade_count']) &&
    isInteger(
      value.candle_validation.metric_micros,
      -Number.MAX_SAFE_INTEGER,
      Number.MAX_SAFE_INTEGER,
    ) &&
    isCount(value.candle_validation.trade_count)
  );
}

/**
 * `StrategyPreRegistration` 1.0.0, con su criterio de promoción solo fuera de demostración y, en una
 * versión confirmada en ticks, sus dos familias.
 */
function isPreRegistration(value: unknown): boolean {
  if (!isStrictWithConfirmation(value, PRE_REGISTRATION_KEYS)) {
    return false;
  }
  // Solo se confirman en ticks las búsquedas del oro en velas (ADR-0033 §1).
  if (
    value.confirmation !== undefined &&
    (!isConfirmationFamilies(value.confirmation) ||
      !isRecord(value.universe) ||
      value.universe.symbol !== 'frxXAUUSD')
  ) {
    return false;
  }
  const { strategy, origin, universe, windows, execution, family, promotion } = value;
  const versions = value.backtest_versions;
  return (
    value.schema_version === '1.0.0' &&
    matches(UUID_V7, value.evaluation_id) &&
    isUtc(value.registered_at_utc) &&
    isStrict(strategy, [
      'strategy_id',
      'semantic_version',
      'version_id',
      'rules_id',
      'responsible',
    ]) &&
    matches(STRATEGY_ID, strategy.strategy_id) &&
    matches(SEMANTIC_VERSION, strategy.semantic_version) &&
    matches(SHA256_ID, strategy.version_id) &&
    matches(SHA256_ID, strategy.rules_id) &&
    matches(UUID_V7, strategy.responsible) &&
    isStrict(origin, ['search_id', 'candidate_number', 'freeze_id']) &&
    matches(SHA256_ID, origin.search_id) &&
    isCount(origin.candidate_number) &&
    matches(SHA256_ID, origin.freeze_id) &&
    value.hypothesis === 'positive_out_of_sample_result_per_trade' &&
    isKeyOf(MECHANISMS, value.mechanism) &&
    isStrict(universe, ['source', 'symbol', 'data']) &&
    universe.source === 'deriv_options' &&
    isKeyOf(LIVE_SYMBOLS, universe.symbol) &&
    universe.data === 'ticks' &&
    matches(SHA256_ID, value.dataset_set_id) &&
    isStrict(windows, [
      'train',
      'validation',
      'out_of_sample',
      'out_of_sample_indicators_from_utc',
    ]) &&
    isInterval(windows.train) &&
    isInterval(windows.validation) &&
    isStrict(windows.out_of_sample, ['from_utc', 'to_utc', 'days']) &&
    isUtc(windows.out_of_sample.from_utc) &&
    isUtc(windows.out_of_sample.to_utc) &&
    isInteger(windows.out_of_sample.days, 14, 56) &&
    isUtc(windows.out_of_sample_indicators_from_utc) &&
    isCount(value.validation_trades) &&
    isStrict(execution, ['latency_ms', 'cost_scale']) &&
    isInteger(execution.latency_ms, 0, 5000) &&
    execution.cost_scale === '1' &&
    isStrict(versions, ['backtest', 'data_view', 'strategy_evaluator', 'strategy_host']) &&
    versions.backtest === 'backtest-1.0.0' &&
    versions.data_view === 'data-view-1.0.0' &&
    versions.strategy_evaluator === 'strategy-evaluator-1.0.0' &&
    versions.strategy_host === 'strategy-host-1.0.0' &&
    isStrict(value.metrics, ['primary', 'auxiliary']) &&
    value.metrics.primary === 'daily_sharpe' &&
    value.metrics.auxiliary === 'backtest_metrics' &&
    value.baseline === 'no_trading_and_no_edge' &&
    isStrict(family, ['validation', 'train', 'source']) &&
    isFamilyCount(family.validation) &&
    isFamilyCount(family.train) &&
    (family.source === 'recomputed' || family.source === 'asserted') &&
    isNullOr(
      promotion,
      (item) =>
        isStrict(item, ['min_trades', 'wealth_threshold', 'net_result', 'max_drawdown_percent']) &&
        item.min_trades === 30 &&
        item.wealth_threshold === '200' &&
        item.net_result === 'positive' &&
        matches(AMOUNT, item.max_drawdown_percent),
    ) &&
    value.pause === 'drift_or_max_drawdown' &&
    value.retirement === 'owner_decision' &&
    typeof value.demonstration === 'boolean' &&
    value.demonstration === (promotion === null)
  );
}

const REPORT_KEYS = [
  'schema_version',
  'evaluation_id',
  'version_id',
  'composed_at_utc',
  'outcome',
  'code',
  'train',
  'validation',
  'out_of_sample',
  'deflated_sharpe',
  'betting',
  'context',
  'baseline',
  'variants',
  'subwindows',
  'vps_asserted',
  'frozen_versions',
  'pre_registration',
  'assumptions',
  'limitations',
] as const satisfies readonly (keyof EvidenceReport)[];

/** El código va solo con una «no validada»; sin resultado, solo con un código sin resultado. */
function codeFits(outcome: unknown, code: unknown): boolean {
  return (
    (outcome === 'not_validated') === (code !== null) &&
    isNullOr(code, (item) => isKeyOf(CODES, item))
  );
}

/**
 * La confirmación del informe es la de su registro previo, con su búsqueda en velas, que es el
 * origen de la versión; sin una, tampoco la otra (ADR-0033 §6).
 */
function sameConfirmation(report: unknown, pre: Record<string, unknown>): boolean {
  const families = pre.confirmation;
  if (report === undefined || families === undefined) {
    return report === families;
  }
  return (
    isRecord(report) &&
    isRecord(families) &&
    isRecord(pre.origin) &&
    report.confirmation_id === families.confirmation_id &&
    report.search_id === pre.origin.search_id
  );
}

/**
 * `EvidenceReport` 1.0.0, con las reglas de su §11 que necesita la vista y, en una versión
 * confirmada en ticks, su confirmación, que es la de su registro previo, con su búsqueda en velas.
 */
export function isEvidenceReport(value: unknown): value is EvidenceReport {
  if (!isStrictWithConfirmation(value, REPORT_KEYS)) {
    return false;
  }
  if (value.confirmation !== undefined && !isReportConfirmation(value.confirmation)) {
    return false;
  }
  const result = value.out_of_sample;
  const { betting, context, baseline } = value;
  const asserted = value.vps_asserted;
  const pre = value.pre_registration;
  const withResult = value.code === null || WITH_RESULT.has(value.code as string);
  return (
    value.schema_version === '1.0.0' &&
    matches(UUID_V7, value.evaluation_id) &&
    matches(SHA256_ID, value.version_id) &&
    isUtc(value.composed_at_utc) &&
    isKeyOf(OUTCOMES, value.outcome) &&
    codeFits(value.outcome, value.code) &&
    isWindow(value.train) &&
    isWindow(value.validation) &&
    isNullOr(result, isWindow) &&
    withResult === (result !== null) &&
    isStrict(value.deflated_sharpe, ['train', 'validation']) &&
    isDeflated(value.deflated_sharpe.train) &&
    isDeflated(value.deflated_sharpe.validation) &&
    isNullOr(
      betting,
      (item) =>
        isStrict(item, ['trades', 'wealth', 'threshold', 'invalid']) &&
        isCount(item.trades) &&
        matches(WEALTH, item.wealth) &&
        item.threshold === '200' &&
        (item.invalid === null ||
          item.invalid === 'loss_beyond_stake' ||
          item.invalid === 'overlapping_trades'),
    ) &&
    isNullOr(
      context,
      (item) =>
        isStrict(item, ['probabilistic_sharpe', 'validation_comparison']) &&
        isNullOr(item.probabilistic_sharpe, (entry) => matches(UNIT_FRACTION, entry)) &&
        matches(UNIT_FRACTION, item.validation_comparison),
    ) &&
    isNullOr(
      baseline,
      (item) =>
        isStrict(item, ['no_edge_cents', 'tie_fraction']) &&
        isCents(item.no_edge_cents) &&
        isNullOr(item.tie_fraction, (entry) => matches(UNIT_FRACTION, entry)),
    ) &&
    (result === null) === (betting === null) &&
    (result === null) === (context === null) &&
    (result !== null || baseline === null) &&
    Array.isArray(value.variants) &&
    value.variants.length === VARIANTS.length &&
    value.variants.every(
      (item, index) =>
        isStrict(item, ['variant', 'backtest_id', 'net_result_cents']) &&
        item.variant === VARIANTS[index] &&
        matches(SHA256_ID, item.backtest_id) &&
        isCents(item.net_result_cents),
    ) &&
    isListOf(
      value.subwindows,
      3,
      3,
      (item) =>
        isStrict(item, ['from_utc', 'to_utc', 'net_result_cents']) &&
        isUtc(item.from_utc) &&
        isUtc(item.to_utc) &&
        isCents(item.net_result_cents),
    ) &&
    isStrict(asserted, ['neighbors', 'pbo', 'controls', 'recent_controls', 'mechanism']) &&
    isListOf(
      asserted.neighbors,
      0,
      NEIGHBORS_MAX,
      (item) =>
        isStrict(item, ['strategy_version_id', 'validation_net_result_cents']) &&
        matches(SHA256_ID, item.strategy_version_id) &&
        isCents(item.validation_net_result_cents),
    ) &&
    isNullOr(asserted.pbo, (item) => matches(UNIT_FRACTION, item)) &&
    isListOf(
      asserted.controls,
      1,
      2,
      (item) =>
        isStrict(item, ['role', 'result']) &&
        isKeyOf(CONTROL_ROLES, item.role) &&
        isKeyOf(CONTROL_RESULTS, item.result),
    ) &&
    isStrict(asserted.recent_controls, ['considered', 'approved']) &&
    isInteger(asserted.recent_controls.considered, 0, CONTROLS_WINDOW) &&
    isInteger(asserted.recent_controls.approved, 0, CONTROLS_WINDOW) &&
    isKeyOf(MECHANISMS, asserted.mechanism) &&
    isListOf(
      value.frozen_versions,
      1,
      EVIDENCE_FROZEN_VERSIONS_MAX,
      (item) =>
        isStrict(item, ['version_id', 'frozen_at_utc', 'same_family', 'outcome', 'code']) &&
        matches(SHA256_ID, item.version_id) &&
        isUtc(item.frozen_at_utc) &&
        typeof item.same_family === 'boolean' &&
        isNullOr(item.outcome, (entry) => isKeyOf(OUTCOMES, entry)) &&
        codeFits(item.outcome, item.code),
    ) &&
    isPreRegistration(pre) &&
    isRecord(pre) &&
    isRecord(pre.strategy) &&
    pre.strategy.version_id === value.version_id &&
    pre.evaluation_id === value.evaluation_id &&
    sameConfirmation(value.confirmation, pre) &&
    isListOf(
      value.assumptions,
      0,
      Object.keys(ASSUMPTIONS).length,
      (item) =>
        isStrict(item, ['assumption', 'decisions']) &&
        isKeyOf(ASSUMPTIONS, item.assumption) &&
        isCount(item.decisions),
    ) &&
    isListOf(value.limitations, 0, Object.keys(LIMITATIONS).length, (item) =>
      isKeyOf(LIMITATIONS, item),
    )
  );
}

const DECISION_KEYS = [
  'version_id',
  'decision',
  'shadow_version_id',
  'decided_at_utc',
  'audit_event_id',
] as const satisfies readonly (keyof StrategyDecision)[];

function isDecision(value: unknown, versionId: string): value is StrategyDecision {
  return (
    isStrict(value, DECISION_KEYS) &&
    value.version_id === versionId &&
    (value.decision === 'approve' || value.decision === 'reject') &&
    isNullOr(value.shadow_version_id, (item) => matches(SHA256_ID, item)) &&
    (value.decision === 'approve') === (value.shadow_version_id !== null) &&
    isUtc(value.decided_at_utc) &&
    matches(UUID_V7, value.audit_event_id)
  );
}

/**
 * El informe de la versión pedida y su decisión, o `null` si la respuesta no es un
 * `StrategyEvidence` de ella con las reglas de arriba.
 */
export function readStrategyEvidence(value: unknown, versionId: string): StrategyEvidence | null {
  if (!isStrict(value, ['version_id', 'evidence', 'decision']) || value.version_id !== versionId) {
    return null;
  }
  const { evidence, decision } = value;
  if (
    !isNullOr(
      evidence,
      (item) =>
        isStrict(item, ['report_id', 'completed_at_utc', 'report']) &&
        matches(SHA256_ID, item.report_id) &&
        isUtc(item.completed_at_utc) &&
        isEvidenceReport(item.report) &&
        item.report.version_id === versionId,
    ) ||
    !isNullOr(decision, (item) => isDecision(item, versionId))
  ) {
    return null;
  }
  const typed = value as StrategyEvidence;
  if (
    typed.decision !== null &&
    (typed.evidence === null || typed.decision.decided_at_utc < typed.evidence.completed_at_utc)
  ) {
    return null;
  }
  return typed;
}

/** La respuesta de una decisión, o `null` si no es la pedida, de la versión pedida. */
export function readStrategyDecision(
  value: unknown,
  versionId: string,
  decision: StrategyDecisionRequest['decision'],
): StrategyDecision | null {
  return isDecision(value, versionId) && value.decision === decision ? value : null;
}

/**
 * Si el texto del propietario cabe en su contrato: de 1 a 1000 unidades UTF-16, como cuenta Zod,
 * sin controles ni marcas de dirección.
 */
export function isOwnerText(text: string): boolean {
  return text.length >= 1 && text.length <= 1000 && OWNER_TEXT.test(text);
}
