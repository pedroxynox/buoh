import {
  BACKTEST_VERSIONS,
  BETTING_WEALTH_THRESHOLD,
  deriveCandleVersion,
  deriveStrategyVersionId,
  EVALUATION_SCHEMA_VERSION,
  OPEN_VERSIONS_PER_SYMBOL_MAX,
  outOfSampleDays,
  PROMOTION_MIN_TRADES,
  strategyPreRegistrationSchema,
  TickVersionError,
  type ResearchBacktestVariant,
  type ResearchCandidateFreeze,
  type ResearchConfirmationFamily,
  type ResearchFamilyStats,
  type ResearchFreezeRejection,
  type ResearchSearchSpec,
  type ResearchSearchSummary,
  type StrategyDefinition,
  type StrategyPreRegistration,
} from '@buoh/contracts';
import { familyVariance } from '@buoh/backtest/estadistica';

/**
 * La congelación de una candidata del motor (ADR-0025 §5 y §7; PR 4b de su §15): sus comprobaciones,
 * en un orden fijo, y su registro previo, sin PostgreSQL ni R2. El servicio reúne lo que comparan
 * (`FreezeContext`) y las llama dentro de la transacción que la registra; los vectores de
 * `test-vectors/evaluation-freeze/v1` las prueban con contextos escritos a mano. Desde el PR 3c1 de
 * ADR-0033 §9, también la de una finalista de una búsqueda del oro en velas confirmada en ticks
 * (ADR-0033 §6).
 */

const DAY_MS = 86_400_000;
/** El arranque de la prueba fuera de muestra, como mínimo (ADR-0025 §7). */
const MIN_INDICATORS_MS = 7 * DAY_MS;
/** El intervalo de cada temporalidad, con `tick` en 2 s, como en el arranque de ADR-0024 §7. */
const TIMEFRAME_MS: Readonly<Record<StrategyDefinition['market']['timeframe'], number>> = {
  tick: 2_000,
  '5s': 5_000,
  '15s': 15_000,
  '1m': 60_000,
  '5m': 300_000,
  '15m': 900_000,
  '60m': 3_600_000,
};

/** La API no registra una congelación, por su motivo (`RESEARCH_FREEZE_REJECTIONS`). */
export class ResearchFreezeRejectedError extends Error {
  readonly reason: ResearchFreezeRejection;

  constructor(reason: ResearchFreezeRejection) {
    super(`La congelación se rechaza: ${reason}.`);
    this.name = 'ResearchFreezeRejectedError';
    this.reason = reason;
  }
}

/** Los motivos que dejan su entrada `research_freeze_rejected` (ADR-0025 §12). */
export const AUDITED_FREEZE_REJECTIONS: ReadonlySet<ResearchFreezeRejection> = new Set([
  'already_frozen',
  'demonstration_pending',
  'family_pending',
  'too_many_open',
]);

/** Lo que la congelación toma de su búsqueda registrada. */
export interface FreezeSearch {
  readonly windows: ResearchSearchSpec['windows'];
  readonly latencyMs: number;
  readonly datasetSetId: string;
  /** Su perfil de calidad, el de la búsqueda en velas con el que se invierte una versión en ticks. */
  readonly profile: {
    readonly quality_profile_id: string;
    readonly quality_profile_sha256: string;
  };
}

/**
 * La confirmación registrada que cita una congelación (ADR-0033 §3 y §6): su identidad, el conjunto
 * de datasets de su serie de ticks y cómo terminó su resumen, `null` sin él. Sus ventanas, su período
 * y su latencia son los de su búsqueda en velas, que la API comprobó al registrarla.
 */
export interface FreezeConfirmation {
  readonly confirmationId: string;
  readonly datasetSetId: string;
  readonly outcome: 'completed' | 'interrupted' | null;
}

/** Lo que compara de su resumen: las finalistas, la PBO y el resultado de cada control. */
export interface FreezeSummary {
  readonly finalists: ResearchSearchSummary['finalists'];
  readonly pbo: string | null;
  readonly controls: readonly { readonly role: string; readonly result: string | null }[];
}

/** Una repetición registrada que cita la congelación (`research_backtests`). */
export interface CitedBacktest {
  readonly backtestId: string;
  readonly searchId: string;
  /** La confirmación que cita la repetición, o `null` (ADR-0033 §4). */
  readonly confirmationId: string | null;
  readonly strategyVersionId: string;
  readonly window: 'train' | 'validation';
  readonly variant: ResearchBacktestVariant | null;
  readonly status: 'completed' | 'failed';
  readonly parity: 'match' | 'mismatch' | 'not_compared';
}

/** La repetición de la validación, de `permanente/`: su ventana y sus operaciones. */
export interface FreezeValidation {
  readonly windowFromUtc: string;
  readonly windowToUtc: string;
  readonly tradeCount: number;
}

/** Una congelación anterior de la cuenta, con lo que deciden sus rechazos. */
export interface FrozenVersion {
  readonly rulesId: string;
  readonly symbol: string;
  readonly demonstration: boolean;
  readonly outOfSampleToUtc: string;
  /** Su versión congelada está en `retired`. */
  readonly retired: boolean;
  /** Alguna versión de `shadow` que sale de ella está en `retired`. */
  readonly shadowRetired: boolean;
  /**
   * Su evaluación terminó «no validada» sin ningún resultado fuera de muestra, con un código de
   * error de `REFREEZE_CODES`: desde el PR 5a de ADR-0025, una revisión técnica que falló así, y
   * desde el 5b, también una prueba fuera de muestra. Entonces sus reglas se vuelven a admitir
   * (ADR-0025 §5).
   */
  readonly refreezable: boolean;
}

/** Lo que comparan las comprobaciones de una congelación, leído al registrarla. */
export interface FreezeContext {
  readonly nowMs: number;
  readonly search: FreezeSearch;
  /** `null` si la búsqueda no tiene su resumen. */
  readonly summary: FreezeSummary | null;
  /** Las repeticiones registradas de la cuenta que cita, las que existen. */
  readonly backtests: readonly CitedBacktest[];
  /** `null` si la de la validación no está en `permanente/` como dice su registro. */
  readonly validation: FreezeValidation | null;
  /** La confirmación que cita, o `null` en una que no cita ninguna. */
  readonly confirmation: FreezeConfirmation | null;
  /**
   * La familia de la búsqueda (`ResearchFamilyStats`) o, en una confirmada, la familia unida de su
   * confirmación (`ResearchConfirmationFamily`, ADR-0033 §5).
   */
  readonly family: ResearchFamilyStats | ResearchConfirmationFamily;
  /** Las congelaciones anteriores de la cuenta. */
  readonly frozen: readonly FrozenVersion[];
}

/** Lo que el resumen guarda de sus controles, en el orden de sus series, sin la del mercado. */
export function summaryOfSearch(summary: ResearchSearchSummary): FreezeSummary {
  return {
    finalists: summary.finalists,
    pbo: summary.pbo,
    controls: summary.series.slice(1).map((series) => ({
      role: series.role,
      result: series.control,
    })),
  };
}

type BacktestKey = keyof ResearchCandidateFreeze['backtests'];

/**
 * La ventana y la variante de cada repetición que cita (ADR-0024 §6 y §10): la variante de la
 * latencia de la búsqueda es la repetición de la validación, sin variante (precisión del PR 5a de
 * ADR-0024 §12).
 */
function expectedBacktest(
  key: BacktestKey,
  latencyMs: number,
): { readonly window: 'train' | 'validation'; readonly variant: ResearchBacktestVariant | null } {
  if (key === 'train') {
    return { window: 'train', variant: null };
  }
  if (key === 'validation') {
    return { window: 'validation', variant: null };
  }
  const own =
    (key === 'latency_0' && latencyMs === 0) || (key === 'latency_2000' && latencyMs === 2000);
  return { window: 'validation', variant: own ? null : key };
}

const BACKTEST_KEYS: readonly BacktestKey[] = [
  'train',
  'validation',
  'cost_scale_1.5',
  'cost_scale_2',
  'latency_0',
  'latency_2000',
];

/**
 * Si cada repetición que cita está registrada para su candidata (ADR-0025 §5): de su búsqueda, de su
 * confirmación si la cita y de ninguna si no (ADR-0033 §6), y de su versión, en su ventana y su
 * variante, `completed`, con la paridad en `match` sin variante y
 * `not_compared` en una variante; la variante de la latencia de la búsqueda es la de la validación;
 * y la de la validación cubre la ventana de validación entera, de la que sale `D` (§7).
 */
function backtestsValid(freeze: ResearchCandidateFreeze, context: FreezeContext): boolean {
  const rows = new Map(context.backtests.map((row) => [row.backtestId, row]));
  const latency = context.search.latencyMs;
  const cited = BACKTEST_KEYS.every((key) => {
    const expected = expectedBacktest(key, latency);
    const id = freeze.backtests[key];
    if (expected.variant === null && key !== 'train' && key !== 'validation') {
      return id === freeze.backtests.validation;
    }
    const row = rows.get(id);
    return (
      row?.searchId === freeze.search_id &&
      row.confirmationId === (freeze.confirmation_id ?? null) &&
      row.strategyVersionId === freeze.strategy_version_id &&
      row.window === expected.window &&
      row.variant === expected.variant &&
      row.status === 'completed' &&
      row.parity === (expected.variant === null ? 'match' : 'not_compared')
    );
  });
  const validation = context.validation;
  return (
    cited &&
    validation !== null &&
    validation.windowFromUtc === context.search.windows.validation.from_utc &&
    validation.windowToUtc === context.search.windows.validation.to_utc
  );
}

/** Si los controles y la PBO son los del resumen de su búsqueda, en orden. */
function summaryMatches(freeze: ResearchCandidateFreeze, summary: FreezeSummary): boolean {
  return (
    freeze.pbo === summary.pbo &&
    freeze.controls.length === summary.controls.length &&
    freeze.controls.every((control, index) => {
      const own = summary.controls[index];
      return control.role === own?.role && control.result === own.result;
    })
  );
}

const iso = (ms: number): string => new Date(ms).toISOString();

/**
 * Si la definición es la versión en ticks de la finalista de su número (ADR-0033 §2 y §6): su
 * inversa, `deriveCandleVersion` con el perfil de la búsqueda en velas, da la huella de esa
 * finalista en el resumen de la búsqueda.
 */
function isTickVersionOf(
  freeze: ResearchCandidateFreeze,
  summary: FreezeSummary,
  profile: FreezeSearch['profile'],
): boolean {
  const finalist = summary.finalists.find(
    (item) => item.candidate_number === freeze.candidate_number,
  );
  if (finalist === undefined) {
    return false;
  }
  try {
    return (
      deriveStrategyVersionId(deriveCandleVersion(freeze.definition, profile)) ===
      finalist.strategy_version_id
    );
  } catch (error) {
    if (error instanceof TickVersionError) {
      return false;
    }
    throw error;
  }
}

/**
 * El primer motivo por el que la API rechaza la congelación (ADR-0025 §5 y §7), o `null` si la
 * registra. En este orden:
 * 1. la búsqueda tiene su resumen (`search_not_summarized`);
 * 1a. en una confirmada (ADR-0033 §6; PR 3c1 de su §9), su confirmación tiene su resumen
 *    (`confirmation_not_summarized`) y no llegó a su tope de 12 horas (`confirmation_interrupted`,
 *    ADR-0033 §4);
 * 2. la candidata es una finalista del resumen, con su número y su huella (`not_a_finalist`); en una
 *    confirmada, su definición es la versión en ticks de la finalista de su número;
 * 3. la PBO y los controles son los del resumen (`summary_mismatch`);
 * 4. la cuenta no congeló antes la huella de sus reglas (`already_frozen`), salvo en versiones cuya
 *    evaluación terminó sin resultado fuera de muestra con un código de `REFREEZE_CODES`
 *    (`refreezable`): desde el PR 5a, las de una revisión técnica que falló así, y desde el 5b, las
 *    de una prueba fuera de muestra;
 * 5. las repeticiones que cita (`backtest_invalid`), en una confirmada, de su confirmación;
 * 6. ninguna búsqueda de la familia es inconsistente o falló (`family_blocked`), en una confirmada,
 *    de sus dos familias, también una confirmación;
 * 7. ninguna espera sus estadísticos en la cola (`family_pending`);
 * 8. la ventana fuera de muestra, que empieza ahora, no se solapa con las de la búsqueda
 *    (`window_overlap`);
 * 9. el símbolo no tiene ya 10 versiones con su ventana abierta, sin retirar (`too_many_open`);
 * 10. en una de demostración, no hay otra esperando su prueba, en `reviewed` o en `shadow`
 *    (`demonstration_pending`): una sin retirar, o en `shadow` sin retirar.
 */
export function freezeRejection(
  freeze: ResearchCandidateFreeze,
  context: FreezeContext,
): ResearchFreezeRejection | null {
  const confirmation = context.confirmation;
  const confirmed = freeze.confirmation_id !== undefined;
  if (
    confirmed
      ? confirmation?.confirmationId !== freeze.confirmation_id ||
        !('confirmation_id' in context.family)
      : confirmation !== null || 'confirmation_id' in context.family
  ) {
    throw new TypeError('El contexto es el de la confirmación que cita la congelación, o ninguna.');
  }
  const summary = context.summary;
  if (summary === null) {
    return 'search_not_summarized';
  }
  if (confirmation !== null) {
    if (confirmation.outcome === null) {
      return 'confirmation_not_summarized';
    }
    if (confirmation.outcome === 'interrupted') {
      return 'confirmation_interrupted';
    }
  }
  if (
    confirmation === null
      ? !summary.finalists.some(
          (item) =>
            item.candidate_number === freeze.candidate_number &&
            item.strategy_version_id === freeze.strategy_version_id,
        )
      : !isTickVersionOf(freeze, summary, context.search.profile)
  ) {
    return 'not_a_finalist';
  }
  if (!summaryMatches(freeze, summary)) {
    return 'summary_mismatch';
  }
  if (context.frozen.some((item) => item.rulesId === freeze.rules_id && !item.refreezable)) {
    return 'already_frozen';
  }
  if (!backtestsValid(freeze, context)) {
    return 'backtest_invalid';
  }
  if (context.family.blocked) {
    return 'family_blocked';
  }
  if (context.family.pending) {
    return 'family_pending';
  }
  const { train, validation } = context.search.windows;
  const searchEnd = Math.max(Date.parse(train.to_utc), Date.parse(validation.to_utc));
  if (context.nowMs < searchEnd) {
    return 'window_overlap';
  }
  const now = iso(context.nowMs);
  const symbol = freeze.definition.market.symbol;
  const open = context.frozen.filter(
    (item) => item.symbol === symbol && !item.retired && item.outOfSampleToUtc > now,
  );
  if (open.length >= OPEN_VERSIONS_PER_SYMBOL_MAX) {
    return 'too_many_open';
  }
  if (
    freeze.demonstration &&
    context.frozen.some((item) => item.demonstration && !item.retired && !item.shadowRetired)
  ) {
    return 'demonstration_pending';
  }
  return null;
}

/**
 * El arranque mínimo de la estrategia (ADR-0024 §7), como tiempo: `3 × (n + 1)` intervalos de su
 * temporalidad, con `n` el mayor de los parámetros `n` de sus indicadores, 1 si no tiene.
 */
export function warmupMs(definition: StrategyDefinition): number {
  const n = Math.max(
    1,
    ...definition.indicators.map((indicator) => ('n' in indicator ? indicator.n : 1)),
  );
  return 3 * (n + 1) * TIMEFRAME_MS[definition.market.timeframe];
}

/**
 * El registro previo de una congelación aceptada (ADR-0025 §5 y §7), validado con su contrato: la
 * ventana fuera de muestra empieza a la hora de la congelación y dura `D` días naturales, de las
 * operaciones de la repetición de la validación; sus indicadores arrancan el mayor de 7 días y el
 * arranque mínimo de la estrategia antes; y los estadísticos son los de la familia de la serie del
 * mercado, `asserted` si alguna de sus búsquedas usa los de su resumen.
 *
 * En una confirmada (ADR-0033 §5 y §6; PR 3c1 de su §9), la serie es la del conjunto de datasets de
 * su confirmación, y los estadísticos, los de la unión de sus dos familias, con cada una en
 * `confirmation`, `asserted` si alguna búsqueda de las dos usa los de su resumen.
 */
export function composePreRegistration(
  freeze: ResearchCandidateFreeze,
  context: FreezeContext,
  ids: { readonly evaluationId: string; readonly freezeId: string },
): StrategyPreRegistration {
  const validation = context.validation;
  const family = context.family;
  const confirmation = context.confirmation;
  const searches =
    'confirmation_id' in family
      ? [...family.candles.searches, ...family.ticks.searches]
      : (family.series[0]?.searches ?? []);
  const market = 'confirmation_id' in family ? family.union : family.series[0];
  if (validation === null || market === undefined) {
    throw new TypeError('El registro previo sale de una congelación aceptada.');
  }
  const definition = freeze.definition;
  const { windows } = context.search;
  const days = outOfSampleDays(validation.tradeCount, windows.validation);
  const fromMs = context.nowMs;
  return strategyPreRegistrationSchema.parse({
    schema_version: EVALUATION_SCHEMA_VERSION,
    evaluation_id: ids.evaluationId,
    registered_at_utc: iso(fromMs),
    strategy: {
      strategy_id: definition.strategy_id,
      semantic_version: definition.semantic_version,
      version_id: freeze.strategy_version_id,
      rules_id: freeze.rules_id,
      responsible: definition.responsible,
    },
    origin: {
      search_id: freeze.search_id,
      candidate_number: freeze.candidate_number,
      freeze_id: ids.freezeId,
    },
    hypothesis: 'positive_out_of_sample_result_per_trade',
    mechanism: freeze.mechanism,
    universe: {
      source: definition.market.source,
      symbol: definition.market.symbol,
      data: definition.market.data,
    },
    dataset_set_id: confirmation?.datasetSetId ?? context.search.datasetSetId,
    windows: {
      train: windows.train,
      validation: windows.validation,
      out_of_sample: { from_utc: iso(fromMs), to_utc: iso(fromMs + days * DAY_MS), days },
      out_of_sample_indicators_from_utc: iso(
        fromMs - Math.max(MIN_INDICATORS_MS, warmupMs(definition)),
      ),
    },
    validation_trades: validation.tradeCount,
    execution: { latency_ms: context.search.latencyMs, cost_scale: '1' },
    backtest_versions: BACKTEST_VERSIONS,
    metrics: { primary: 'daily_sharpe', auxiliary: 'backtest_metrics' },
    baseline: 'no_trading_and_no_edge',
    family: {
      validation: market.validation,
      train: market.train,
      source: searches.some((search) => search.state === 'asserted') ? 'asserted' : 'recomputed',
    },
    ...('confirmation_id' in family
      ? {
          confirmation: {
            confirmation_id: family.confirmation_id,
            candles: { validation: family.candles.validation, train: family.candles.train },
            ticks: { validation: family.ticks.validation, train: family.ticks.train },
          },
        }
      : {}),
    promotion: freeze.demonstration
      ? null
      : {
          min_trades: PROMOTION_MIN_TRADES,
          wealth_threshold: BETTING_WEALTH_THRESHOLD,
          net_result: 'positive',
          max_drawdown_percent: definition.position.max_drawdown_percent,
        },
    pause: 'drift_or_max_drawdown',
    retirement: 'owner_decision',
    demonstration: freeze.demonstration,
  });
}

/**
 * `N` y los estadísticos con los que se deflacta el Sharpe de una ventana de una versión congelada,
 * de su registro previo (ADR-0025 §3 y §4): los de su familia o, en una confirmada (ADR-0033 §5;
 * PR 3c1 de su §9), `N` de la unión y los estadísticos de mayor varianza de tres, la unión y cada
 * familia sola, así que `V` es la mayor de las tres y el umbral nunca baja del que tendría con
 * cualquiera de las dos. La varianza solo depende de los estadísticos, y con menos de 2 mediciones
 * no existe: si ninguna de las tres existe, son los de la unión.
 */
export function deflationFamily(
  preRegistration: StrategyPreRegistration,
  window: 'train' | 'validation',
): {
  readonly n: number;
  readonly statistics: StrategyPreRegistration['family']['train']['statistics'];
} {
  const union = preRegistration.family[window];
  const confirmation = preRegistration.confirmation;
  if (confirmation === undefined) {
    return { n: union.n, statistics: union.statistics };
  }
  let best = union.statistics;
  let bestVariance = familyVariance(best);
  for (const part of [confirmation.candles[window], confirmation.ticks[window]]) {
    const variance = familyVariance(part.statistics);
    if (variance !== null && (bestVariance === null || variance > bestVariance)) {
      best = part.statistics;
      bestVariance = variance;
    }
  }
  return { n: union.n, statistics: best };
}
