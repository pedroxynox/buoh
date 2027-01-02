import {
  canonicalJson,
  deriveBacktestResultLogicalSha256,
  deriveStrategyPreRegistrationId,
  deriveStrategyVersionId,
  researchCandidateFreezeSchema,
  sha256Hex,
  strategyPreRegistrationSchema,
  validateStrategyDefinition,
  type JsonValue,
  type REVIEW_FAILURE_CODES,
  type ResearchCandidateFilters,
  type ResearchCandidateFreeze,
  type StrategyDefinition,
  type StrategyPreRegistration,
} from '@buoh/contracts';
import { candidateFilters, fixed6 } from '@buoh/backtest/estadistica';

import { deflationFamily } from './freezes.js';
import { resultJcs, type ReplicaBacktestOutput } from './replica.js';

/**
 * La revisión técnica de una versión congelada (ADR-0025 §6; PR 5a de su §15), sin PostgreSQL, R2
 * ni el hijo: lo que comprueba antes de la réplica, lo que corre la réplica y cómo sale de lo que
 * da. La cola reúne lo registrado (`ReviewInput`) y lo que devuelve el hijo, y guarda lo que sale de
 * aquí en la transacción que pasa la versión a `reviewed` o la retira.
 */

export type ReviewFailureCode = (typeof REVIEW_FAILURE_CODES)[number];
/** Lo que falla antes de correr la réplica, y deja la revisión sin ella (ADR-0025 §12). */
export type PreReplicaFailure = 'definition_mismatch' | 'pre_registration_incomplete';

/** Las repeticiones que cita una congelación, en el orden de `ResearchCandidateFreeze.backtests`. */
export const REVIEW_BACKTEST_KEYS = [
  'train',
  'validation',
  'cost_scale_1.5',
  'cost_scale_2',
  'latency_0',
  'latency_2000',
] as const;

export type ReviewBacktestKey = (typeof REVIEW_BACKTEST_KEYS)[number];

/** Una repetición registrada del VPS que cita la congelación (`research_backtests`). */
export interface ReviewRepetition {
  readonly logicalSha256: string;
  readonly parity: 'match' | 'mismatch' | 'not_compared';
}

/** Lo registrado de una versión congelada, leído al empezar su revisión. */
export interface ReviewInput {
  readonly versionId: string;
  readonly freezeId: string;
  readonly freezeJcs: string;
  /** La definición de `strategy_versions`. */
  readonly definitionJcs: string;
  readonly preRegistrationId: string;
  readonly preRegistrationJcs: string;
}

/** Una versión que pasó lo que se comprueba antes de la réplica. */
export interface ReviewReady {
  readonly versionId: string;
  readonly freezeId: string;
  readonly preRegistrationId: string;
  readonly freeze: ResearchCandidateFreeze;
  readonly definition: StrategyDefinition;
  readonly preRegistration: StrategyPreRegistration;
}

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
};

const jcs = (value: unknown): string => canonicalJson(value as JsonValue);

/**
 * Lo que la revisión comprueba antes de la réplica (ADR-0025 §6), en este orden:
 * 1. la definición registrada es válida y es la de la congelación, en JCS, con la huella de la
 *    versión; la de sus reglas ya la comprueba el contrato de la congelación
 *    (`definition_mismatch`);
 * 2. el registro previo cumple su contrato, en JCS, con su identidad, y es el de esa congelación y
 *    esa versión, con su búsqueda, su candidata, su estrategia, si es de demostración y, desde el PR
 *    3c1 de ADR-0033 §9, la confirmación que cita, o ninguna (`pre_registration_incomplete`).
 */
export function checkRegistered(
  input: ReviewInput,
): ReviewReady | { readonly failed: PreReplicaFailure } {
  const freeze = researchCandidateFreezeSchema.safeParse(parseJson(input.freezeJcs));
  const definitionValue = parseJson(input.definitionJcs);
  const validation =
    definitionValue === undefined ? null : validateStrategyDefinition(definitionValue);
  if (
    !freeze.success ||
    jcs(freeze.data) !== input.freezeJcs ||
    validation === null ||
    !validation.ok ||
    jcs(validation.definition) !== input.definitionJcs ||
    jcs(freeze.data.definition) !== input.definitionJcs ||
    deriveStrategyVersionId(validation.definition) !== input.versionId ||
    freeze.data.strategy_version_id !== input.versionId
  ) {
    return { failed: 'definition_mismatch' };
  }
  const definition = validation.definition;
  const parsed = strategyPreRegistrationSchema.safeParse(parseJson(input.preRegistrationJcs));
  if (!parsed.success) {
    return { failed: 'pre_registration_incomplete' };
  }
  const preRegistration = parsed.data;
  const { strategy, origin } = preRegistration;
  if (
    jcs(preRegistration) !== input.preRegistrationJcs ||
    deriveStrategyPreRegistrationId(preRegistration) !== input.preRegistrationId ||
    strategy.version_id !== input.versionId ||
    strategy.rules_id !== freeze.data.rules_id ||
    strategy.strategy_id !== definition.strategy_id ||
    strategy.semantic_version !== definition.semantic_version ||
    strategy.responsible !== definition.responsible ||
    origin.freeze_id !== input.freezeId ||
    origin.search_id !== freeze.data.search_id ||
    origin.candidate_number !== freeze.data.candidate_number ||
    preRegistration.universe.symbol !== definition.market.symbol ||
    preRegistration.demonstration !== freeze.data.demonstration ||
    (preRegistration.confirmation?.confirmation_id ?? null) !==
      (freeze.data.confirmation_id ?? null)
  ) {
    return { failed: 'pre_registration_incomplete' };
  }
  return {
    versionId: input.versionId,
    freezeId: input.freezeId,
    preRegistrationId: input.preRegistrationId,
    freeze: freeze.data,
    definition,
    preRegistration,
  };
}

/**
 * Los backtests distintos que corre la réplica, en el orden de las claves: seis, o cinco con una
 * búsqueda de 0 o de 2000 ms, cuya variante de esa latencia es la validación (precisión del PR 5a
 * de ADR-0024 §12).
 */
export function replicaBacktestIds(freeze: ResearchCandidateFreeze): readonly string[] {
  return [...new Set(REVIEW_BACKTEST_KEYS.map((key) => freeze.backtests[key]))];
}

/** Un backtest de la réplica, con su repetición, como lo guarda su documento. */
export interface ReplicaBacktestRecord {
  readonly key: ReviewBacktestKey;
  readonly backtest_id: string;
  readonly status: 'completed' | 'failed';
  readonly error_code: string | null;
  /** El SHA-256 del JCS de su `BacktestResult`; `null` si el hijo no dio uno. */
  readonly result_sha256: string | null;
  readonly logical_sha256: string | null;
  readonly repetition_logical_sha256: string | null;
  readonly repetition_parity: 'match' | 'mismatch' | 'not_compared' | null;
}

/**
 * Lo que la réplica guarda para el informe y la prueba fuera de muestra (ADR-0025 §7 y §11; PR 5b de
 * su §15): los centavos de cada día de su entrenamiento y de su validación, para su Sharpe diario y
 * su Sharpe deflactado, y el resultado de cada operación de la validación, en su orden, que
 * remuestrea la comparación con la validación.
 */
export interface ReplicaSeries {
  readonly train_daily_cents: readonly number[];
  readonly validation_daily_cents: readonly number[];
  readonly validation_trade_cents: readonly number[];
}

/**
 * La réplica de una versión, como la guarda la API en `strategy_reviews` (ADR-0025 §10), en JCS: su
 * versión, su congelación y su registro previo; cada repetición que cita la congelación, en el
 * orden de sus claves, con la réplica y la repetición del VPS; los filtros de §4 calculados con la
 * réplica; y, desde la versión 1.1.0 (PR 5b de ADR-0025), sus series (`ReplicaSeries`). Los filtros
 * y las series son `null` si algún backtest falló. La 1.0.0, del PR 5a, no tiene series.
 */
export interface ReplicaRecord {
  readonly schema_version: '1.1.0';
  readonly version_id: string;
  readonly freeze_id: string;
  readonly pre_registration_id: string;
  readonly backtests: readonly ReplicaBacktestRecord[];
  readonly filters: ResearchCandidateFilters | null;
  readonly series: ReplicaSeries | null;
}

/** Las series de una réplica sin backtests fallidos, de lo que devolvió el hijo. */
function seriesOf(
  ready: ReviewReady,
  outputs: ReadonlyMap<string, ReplicaBacktestOutput>,
): ReplicaSeries {
  const train = outputs.get(ready.freeze.backtests.train);
  const validation = outputs.get(ready.freeze.backtests.validation);
  const trades = validation?.trade_cents ?? null;
  if (
    train?.daily === null ||
    train?.daily === undefined ||
    validation?.daily === null ||
    validation?.daily === undefined ||
    trades === null ||
    trades.length !== validation.result.metrics?.trade_count
  ) {
    throw new TypeError('La réplica no dio las series de su entrenamiento y su validación.');
  }
  return {
    train_daily_cents: train.daily.daily_cents,
    validation_daily_cents: validation.daily.daily_cents,
    validation_trade_cents: trades,
  };
}

/** Cómo sale una revisión técnica, con lo que guarda la API. */
export interface ReviewOutcome {
  readonly outcome: 'passed' | 'failed';
  readonly code: ReviewFailureCode | null;
  /** `null` solo si falló antes de la réplica. */
  readonly replica: ReplicaRecord | null;
  /** Los `BacktestResult` de la réplica, en JCS, con su SHA-256, sin repetirlos. */
  readonly results: readonly { readonly sha256: string; readonly jcs: string }[];
}

/** La identidad de una réplica, la de su objeto `strategy_replica`: el SHA-256 de su JCS. */
export function deriveReplicaId(replica: ReplicaRecord): `sha256:${string}` {
  return `sha256:${sha256Hex(jcs(replica))}`;
}

/** Los filtros de ADR-0025 §4 que dependen de la candidata y que la revisión exige (§6). */
const REVIEWED_FILTERS: ReadonlySet<string> = new Set([
  'costs_and_latency',
  'deflated_sharpe',
  'min_sample',
  'subwindows',
]);

const netCents = (output: ReplicaBacktestOutput | undefined): number | null =>
  output?.result.metrics?.net_result_cents ?? null;

/**
 * Los filtros de §4 con la réplica, como los calcula `buoh-backtest` en el VPS: la validación, sus
 * dos variantes, los estadísticos de la familia fijados en el registro previo (§3), en una
 * confirmada los de mayor varianza de su unión y de sus dos familias (`deflationFamily`, ADR-0033
 * §5), y las vecinas de la congelación, que afirma el VPS (§4). `null` si `N_val` no es positivo.
 */
function filtersOf(
  ready: ReviewReady,
  outputs: ReadonlyMap<string, ReplicaBacktestOutput>,
): ResearchCandidateFilters | null {
  const { freeze, preRegistration } = ready;
  const family = deflationFamily(preRegistration, 'validation');
  if (family.n < 1) {
    return null;
  }
  const validation = outputs.get(freeze.backtests.validation);
  const daily = validation?.result.status === 'completed' ? validation.daily : null;
  const costs = netCents(outputs.get(freeze.backtests['cost_scale_1.5']));
  const latency = netCents(outputs.get(freeze.backtests.latency_2000));
  const computed = candidateFilters({
    family: { n: family.n, statistics: family.statistics },
    neighbors: freeze.neighbors.map((item) => item.validation_net_result_cents),
    validation: daily,
    variants: { cost_scale_1_5: costs, latency_2000: latency },
  });
  const optional = (value: number | null) => (value === null ? null : fixed6(value));
  const { deflated, moments } = computed;
  const iso = (ms: number) => new Date(ms).toISOString();
  return {
    backtest_id: freeze.backtests.validation,
    failed: [...computed.failed],
    sample: daily === null ? null : { schedule_days: daily.schedule_days, trades: daily.trades },
    daily_sharpe:
      daily === null
        ? null
        : {
            days: daily.daily_cents.length,
            sharpe: optional(moments?.sharpe ?? null),
            skewness: optional(moments?.skewness ?? null),
            kurtosis: optional(moments?.kurtosis ?? null),
          },
    deflated_sharpe: {
      n: deflated.n,
      variance: optional(deflated.variance),
      expected_max: optional(deflated.expected_max),
      value: optional(deflated.value),
    },
    variants: { 'cost_scale_1.5': costs, latency_2000: latency },
    subwindows:
      daily?.subwindows?.map((item) => ({
        from_utc: iso(item.from_ms),
        to_utc: iso(item.to_ms),
        net_result_cents: item.net_result_cents,
      })) ?? null,
    neighbors: freeze.neighbors.map((item) => ({
      strategy_version_id: item.strategy_version_id,
      validation_net_result_cents: item.validation_net_result_cents,
    })),
  };
}

/**
 * Cómo sale la revisión con lo que dio la réplica (ADR-0025 §6), en este orden: un backtest de la
 * réplica que falló, con su código de ADR-0024 §7, el primero en el orden de las claves; un hash
 * lógico que no es el de la repetición del VPS (`hash_mismatch`); una repetición de entrenamiento o
 * de validación sin la paridad en `match` (`parity_not_matched`); y, salvo en una de demostración,
 * que no los pasa, un filtro de la candidata que no pasa con la réplica (`filters_mismatch`): con
 * los mismos hashes lógicos, los filtros de la réplica son los de la repetición, y la congelación
 * afirma que los pasa (§4). Las vecinas las afirma el VPS, y no cuentan aquí.
 *
 * `outputs` da, por la identidad de su backtest, lo que devolvió el hijo, que el padre ya comprobó.
 */
export function reviewOf(
  ready: ReviewReady,
  repetitions: ReadonlyMap<string, ReviewRepetition>,
  outputs: ReadonlyMap<string, ReplicaBacktestOutput>,
): ReviewOutcome {
  const results = new Map<string, string>();
  const backtests = REVIEW_BACKTEST_KEYS.map((key): ReplicaBacktestRecord => {
    const backtestId = ready.freeze.backtests[key];
    const output = outputs.get(backtestId);
    const repetition = repetitions.get(backtestId) ?? null;
    if (output === undefined) {
      throw new TypeError('Falta un backtest de la réplica.');
    }
    const text = resultJcs(output.result);
    const sha256 = sha256Hex(text);
    results.set(sha256, text);
    return {
      key,
      backtest_id: backtestId,
      status: output.result.status,
      error_code: output.result.error_code,
      result_sha256: sha256,
      logical_sha256: deriveBacktestResultLogicalSha256(output.result),
      repetition_logical_sha256: repetition?.logicalSha256 ?? null,
      repetition_parity: repetition?.parity ?? null,
    };
  });
  const failedBacktest = backtests.find((item) => item.status === 'failed');
  const filters = failedBacktest === undefined ? filtersOf(ready, outputs) : null;
  const replica: ReplicaRecord = {
    schema_version: '1.1.0',
    version_id: ready.versionId,
    freeze_id: ready.freezeId,
    pre_registration_id: ready.preRegistrationId,
    backtests,
    filters,
    series: failedBacktest === undefined ? seriesOf(ready, outputs) : null,
  };
  const sortedResults = [...results]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([sha256, text]) => ({ sha256, jcs: text }));
  const failed = (code: ReviewFailureCode): ReviewOutcome => ({
    outcome: 'failed',
    code,
    replica,
    results: sortedResults,
  });
  if (failedBacktest !== undefined) {
    return failed((failedBacktest.error_code ?? 'interrupted') as ReviewFailureCode);
  }
  if (backtests.some((item) => item.logical_sha256 !== item.repetition_logical_sha256)) {
    return failed('hash_mismatch');
  }
  if (
    backtests.some(
      (item) =>
        (item.key === 'train' || item.key === 'validation') && item.repetition_parity !== 'match',
    )
  ) {
    return failed('parity_not_matched');
  }
  if (
    !ready.freeze.demonstration &&
    (filters === null || filters.failed.some((name) => REVIEWED_FILTERS.has(name)))
  ) {
    return failed('filters_mismatch');
  }
  return { outcome: 'passed', code: null, replica, results: sortedResults };
}

/**
 * La revisión de una réplica que no dio resultados, con el código de su fallo: el hijo terminó por
 * su memoria o su plazo, o se cortó en sus seis intentos (`interrupted`), o lo que lee el padre para
 * lanzarla no está (`part_integrity_failed`, un `BacktestSpec` de `permanente/` que no es el de su
 * nombre, o `data_unavailable`, un dataset de la serie que ya no está publicado). Cada repetición
 * queda fallida con ese código y sin resultado (ADR-0025 §7, «Si falla»).
 */
export function failedReview(
  ready: ReviewReady,
  repetitions: ReadonlyMap<string, ReviewRepetition>,
  code: ReviewFailureCode,
): ReviewOutcome {
  const backtests = REVIEW_BACKTEST_KEYS.map((key): ReplicaBacktestRecord => {
    const backtestId = ready.freeze.backtests[key];
    const repetition = repetitions.get(backtestId) ?? null;
    return {
      key,
      backtest_id: backtestId,
      status: 'failed',
      error_code: code,
      result_sha256: null,
      logical_sha256: null,
      repetition_logical_sha256: repetition?.logicalSha256 ?? null,
      repetition_parity: repetition?.parity ?? null,
    };
  });
  return {
    outcome: 'failed',
    code,
    replica: {
      schema_version: '1.1.0',
      version_id: ready.versionId,
      freeze_id: ready.freezeId,
      pre_registration_id: ready.preRegistrationId,
      backtests,
      filters: null,
      series: null,
    },
    results: [],
  };
}

/** La revisión que falla antes de la réplica, sin ella. */
export function preReplicaReview(code: PreReplicaFailure): ReviewOutcome {
  return { outcome: 'failed', code, replica: null, results: [] };
}
