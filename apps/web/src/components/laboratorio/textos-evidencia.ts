/**
 * Los textos del informe de evidencia y de la decisión del propietario (ADR-0025 §7 y §11; PR 7 de
 * su §15; concepto de interfaz §18): cómo terminó la evaluación, por qué una versión quedó «no
 * validada», la prueba por apuestas, la línea base, lo que afirma el VPS, las limitaciones y el
 * contexto de cada cifra. Son funciones puras de la respuesta: no piden nada.
 */
import type { EvidenceReport, StrategyDecision, StrategyDecisionRequest } from '@buoh/contracts';
import type { PerformanceContext } from '@buoh/design-system/react';
import { formatUtc } from '@buoh/prototype-data';
import {
  ASSUMPTION_NAMES,
  BACKTEST_ERROR_NAMES,
  centsText,
  drawdownText,
  fixed6PercentText,
  fixed6Text,
  outcomeText,
  sharpeAndTradesText,
} from './textos-backtests';
import { intervalText, PATTERN_NAMES, percentText, shortId } from './textos-motor';

type Report = EvidenceReport;
type Code = NonNullable<Report['code']>;
type Window = Report['train'];

/** El texto que marca una candidata de demostración en cada pantalla (`F2-SEARCH-001`). */
export const DEMONSTRATION_MARK = 'Candidata de demostración, sin ventaja demostrada';

/** Por qué una versión quedó «no validada» (ADR-0025 §6, §7 y §11). */
export const NOT_VALIDATED_NAMES: Readonly<Record<Code, string>> = {
  ...BACKTEST_ERROR_NAMES,
  data_unavailable: 'los datasets de su ventana no estaban verificados 7 días después de su fin',
  definition_mismatch: 'su definición no es la de la congelación',
  filters_mismatch: 'un filtro no dio lo mismo con la réplica de buoh',
  hash_mismatch: 'la réplica de buoh no dio el mismo resultado que la repetición del VPS',
  parity_not_matched: 'las decisiones del motor en Python no coincidieron',
  pre_registration_incomplete: 'su registro previo no está completo',
  baseline_unavailable: 'no tiene línea base',
  betting_invalid:
    'la prueba por apuestas no vale: una operación perdió más que su apuesta o empezó antes de liquidarse la anterior',
  insufficient_sample: 'tuvo menos de 30 operaciones fuera de muestra',
};

/** Cómo terminó una versión congelada, en la lista de las del símbolo. */
export const OUTCOME_NAMES: Readonly<Record<Report['outcome'], string>> = {
  passed: 'Superó su criterio de promoción',
  failed: 'No superó su criterio de promoción',
  not_validated: 'No validada',
  demonstration: 'De demostración: no demuestra nada',
};

export const MECHANISM_NAMES: Readonly<Record<Report['vps_asserted']['mechanism'], string>> = {
  ...PATTERN_NAMES,
  not_identified: 'No identificado: la regla la encontró una máquina y puede no tener un porqué',
};

export const LIMITATION_NAMES: Readonly<Record<Report['limitations'][number], string>> = {
  baseline_approximate:
    'La línea base es una aproximación: el resultado esperado de las mismas operaciones con un precio sin tendencia.',
  confirmed_in_ticks:
    'Sale de una búsqueda en velas de Deriv confirmada en ticks, con las dos familias: su validación en velas es contexto, no evidencia.',
  demonstration_no_edge: `${DEMONSTRATION_MARK}: sirve solo para demostrar el motor shadow.`,
  no_neighbors: 'No tiene vecinas: su sensibilidad a los parámetros no se midió.',
  shuffled_control_only:
    'Su búsqueda en velas solo tiene el control de la serie barajada, sin el de R_100.',
  statistics_asserted:
    'Los estadísticos de su familia los afirma el VPS: alguna búsqueda ya no tenía sus listas para recalcularlos.',
  vps_asserted:
    'Las vecinas, la PBO, los controles y el mecanismo los afirma el VPS: solo pueden impedir una congelación, nunca justificarla.',
};

const CONTROL_ROLE_NAMES = { shuffled: 'La serie barajada', r_100: 'R_100' } as const;
const CONTROL_RESULT_NAMES = {
  approved: 'aprobó alguna sobre datos sin patrón',
  not_approved: 'no aprobó ninguna',
  not_computed: 'sin calcular',
} as const;

/** Si el propietario puede aprobarla: superó su criterio de promoción o es de demostración. */
export function isPromotable(report: Report): boolean {
  return report.outcome === 'passed' || report.outcome === 'demonstration';
}

/** Cómo terminó la evaluación, con su tono, en la primera línea del informe (ADR-0025 §11). */
export function headline(report: Report): {
  readonly tone: 'aurora' | 'naranja' | 'rojo' | 'violeta';
  readonly icon: 'check' | 'alertTriangle' | 'xOctagon' | 'flask';
  readonly title: string;
  readonly text: string;
} {
  switch (report.outcome) {
    case 'passed':
      return {
        tone: 'aurora',
        icon: 'check',
        title: 'Superó su criterio de promoción',
        text: 'Fuera de muestra, con datos posteriores a su congelación: al menos 30 operaciones, la riqueza de la prueba por apuestas en 200 o más, un resultado neto positivo y la caída por debajo de su tope. No es una promesa: con muchas versiones, alguna pasa por azar.',
      };
    case 'failed':
      return {
        tone: 'rojo',
        icon: 'xOctagon',
        title: 'No superó su criterio de promoción',
        text: 'Fuera de muestra no cumplió alguna de sus condiciones. Se puede rechazar, no aprobar.',
      };
    case 'not_validated':
      return {
        tone: 'naranja',
        icon: 'alertTriangle',
        title: 'No validada',
        text:
          report.code === null
            ? 'Se puede rechazar, no aprobar.'
            : `${capitalized(NOT_VALIDATED_NAMES[report.code])} (${report.code}). Se puede rechazar, no aprobar.`,
      };
    case 'demonstration':
      return {
        tone: 'violeta',
        icon: 'flask',
        title: DEMONSTRATION_MARK,
        text: 'Ninguna finalista superó las correcciones de su búsqueda: el motor congeló la de mayor Sharpe diario en validación, solo para demostrar el motor shadow. Su prueba fuera de muestra se informa igual, pero no demuestra nada, y aprobarla no dice que funcione.',
      };
  }
}

function capitalized(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

/** La prueba por apuestas: la riqueza, su umbral y si vale (ADR-0025 §7). */
export function bettingText(betting: NonNullable<Report['betting']>): string {
  const invalid =
    betting.invalid === null
      ? ''
      : betting.invalid === 'loss_beyond_stake'
        ? '; no vale: una operación perdió más que su apuesta'
        : '; no vale: una operación empezó antes de liquidarse la anterior';
  const reached = Number(betting.wealth) >= Number(betting.threshold) ? 'llega' : 'no llega';
  return `Riqueza de ${fixed6Text(betting.wealth)} con ${String(betting.trades)} ${betting.trades === 1 ? 'operación' : 'operaciones'}: ${reached} a su umbral de ${betting.threshold}, que sin ventaja se alcanza como mucho un 0,5 % de las veces${invalid}.`;
}

/** La línea base: «no operar» da 0, y operar sin ventaja, su costo (ADR-0025 §11). */
export function baselineText(baseline: NonNullable<Report['baseline']>): string {
  const ties =
    baseline.tie_fraction === null
      ? ''
      : `, con un ${percentText(baseline.tie_fraction)} de empates, que pierden`;
  return `No operar da 0,00 USD; las mismas operaciones con un precio sin tendencia darían ${centsText(baseline.no_edge_cents)}${ties} (una aproximación).`;
}

/** El Sharpe diario de una ventana, con sus días, o «sin definir». */
export function dailySharpeText(window: Window): string {
  const { sharpe, days } = window.daily_sharpe;
  return `${sharpe === null ? 'sin definir' : fixed6Text(sharpe)}, con ${String(days)} ${days === 1 ? 'día' : 'días'}`;
}

/** El Sharpe deflactado y lo que lo calcula: `N`, `V` y el máximo esperado por azar. */
export function deflatedText(deflated: Report['deflated_sharpe']['train']): string {
  const value =
    deflated.value === null
      ? 'sin definir: su radicando no es positivo'
      : fixed6Text(deflated.value);
  return `${value}; con ${String(deflated.n)} ${deflated.n === 1 ? 'medición' : 'mediciones'} en su familia, su varianza de ${fixed6Text(deflated.variance)} y un máximo esperado por azar de ${fixed6Text(deflated.expected_max)}`;
}

/** Las vecinas: cuántas, y cuántas dieron un resultado neto positivo en validación. */
export function neighborsText(neighbors: Report['vps_asserted']['neighbors']): string {
  if (neighbors.length === 0) {
    return 'Ninguna';
  }
  const positive = neighbors.filter((item) => item.validation_net_result_cents > 0).length;
  return `${String(neighbors.length)}, ${String(positive)} con resultado neto positivo en validación`;
}

/** Los controles de su búsqueda y los últimos de la versión del motor. */
export function controlsText(asserted: Report['vps_asserted']): string {
  const own = asserted.controls
    .map((item) => `${CONTROL_ROLE_NAMES[item.role]}: ${CONTROL_RESULT_NAMES[item.result]}`)
    .join('; ');
  const { considered, approved } = asserted.recent_controls;
  return `${own}. De los últimos ${String(considered)} controles de la versión del motor, ${String(approved)} aprobaron alguna.`;
}

/** Los supuestos de sus tres ventanas, cada uno con cuántas decisiones tocó. */
export function assumptionsText(assumptions: Report['assumptions']): string {
  return assumptions.length === 0
    ? 'Ninguno'
    : assumptions
        .map(
          (item) =>
            `${ASSUMPTION_NAMES[item.assumption]} (${String(item.decisions)} ${item.decisions === 1 ? 'decisión' : 'decisiones'})`,
        )
        .join('; ');
}

/** Cómo terminó una de las versiones congeladas del símbolo. */
export function frozenOutcomeText(item: Report['frozen_versions'][number]): string {
  if (item.outcome === null) {
    return 'Espera su prueba fuera de muestra';
  }
  return item.code === null
    ? OUTCOME_NAMES[item.outcome]
    : `${OUTCOME_NAMES[item.outcome]}: ${NOT_VALIDATED_NAMES[item.code]}`;
}

/** Cuántas versiones congeladas del símbolo hay, y cuántas superaron su criterio. */
export function frozenSummaryText(report: Report): string {
  const versions = report.frozen_versions;
  const passed = versions.filter((item) => item.outcome === 'passed').length;
  const waiting = versions.filter((item) => item.outcome === null).length;
  return `${String(versions.length)} ${versions.length === 1 ? 'versión congelada' : 'versiones congeladas'} de ${report.pre_registration.universe.symbol} desde la primera, con esta: ${String(passed)} ${passed === 1 ? 'superó' : 'superaron'} su criterio de promoción y ${String(waiting)} ${waiting === 1 ? 'espera' : 'esperan'} su prueba. Con muchas versiones, alguna puede pasar por azar.`;
}

/**
 * El contexto, que no decide (ADR-0025 §7): el Sharpe probabilístico fuera de muestra y la
 * comparación con la validación, la fracción de 10 000 remuestreos de las operaciones de la
 * validación, tantas como fuera de muestra, que suman lo mismo o menos que la ventana.
 */
export function contextText(context: NonNullable<Report['context']>): string {
  const probabilistic =
    context.probabilistic_sharpe === null
      ? 'sin definir'
      : percentText(context.probabilistic_sharpe);
  return `Sharpe probabilístico fuera de muestra ${probabilistic}. En un ${percentText(context.validation_comparison)} de 10 000 remuestreos de las operaciones de la validación, tantas como fuera de muestra, la suma da lo mismo o menos que fuera de muestra: un valor bajo dice que empeoró.`;
}

/** El contexto de la cifra de una ventana (concepto de interfaz §4): siempre un backtest. */
export function windowContext(report: Report, window: Window, period: string): PerformanceContext {
  const { metrics } = window;
  const pre = report.pre_registration;
  const limitations = report.limitations.map((item) => LIMITATION_NAMES[item]).join(' ');
  return {
    source: 'backtest',
    period,
    sample: `${String(metrics.trade_count)} ${metrics.trade_count === 1 ? 'operación' : 'operaciones'} en ${String(metrics.sample.days_with_data)} ${metrics.sample.days_with_data === 1 ? 'día' : 'días'} con datos de ${pre.universe.symbol}, ticks de buoh`,
    costs: `Lo que cobraba Deriv en cada momento, con una latencia de ${String(pre.execution.latency_ms)} ms; comisiones pagadas ${centsText(metrics.commissions_paid_cents)}`,
    losses: outcomeText(metrics.losses),
    drawdown: drawdownText(metrics.max_drawdown),
    version: `${pre.strategy.strategy_id} v${pre.strategy.semantic_version} (${shortId(pre.strategy.version_id)}), ${pre.backtest_versions.backtest}`,
    limitations: `Simulación con hipótesis declaradas, no un resultado de shadow ni real. ${limitations}`,
  };
}

/** El período de cada ventana, del registro previo. */
export function windowPeriods(report: Report): {
  readonly train: string;
  readonly validation: string;
  readonly outOfSample: string;
} {
  const { windows } = report.pre_registration;
  return {
    train: `Entrenamiento, ${intervalText(windows.train)}`,
    validation: `Validación, ${intervalText(windows.validation)}`,
    outOfSample: `Fuera de muestra, ${intervalText(windows.out_of_sample)} (${String(windows.out_of_sample.days)} días, posteriores a su congelación)`,
  };
}

/** El criterio de promoción del registro previo, o que una de demostración no lo tiene. */
export function promotionText(report: Report): string {
  const { promotion } = report.pre_registration;
  return promotion === null
    ? 'Ninguno: una candidata de demostración no tiene criterio de ventaja.'
    : `Al menos ${String(promotion.min_trades)} operaciones fuera de muestra, la riqueza de la prueba por apuestas en ${promotion.wealth_threshold} o más, un resultado neto positivo y la caída máxima por debajo del ${promotion.max_drawdown_percent.replace('.', ',')} % del capital.`;
}

/** La caída máxima fuera de muestra frente a su tope. */
export function drawdownAgainstCap(report: Report): string | null {
  const result = report.out_of_sample;
  const { promotion } = report.pre_registration;
  if (result === null) {
    return null;
  }
  const cap =
    promotion === null
      ? ''
      : `, frente a su tope del ${promotion.max_drawdown_percent.replace('.', ',')} %`;
  return `${fixed6PercentText(result.metrics.max_drawdown.percent)}${cap}`;
}

/** Lo que ya decidió el propietario, en una frase. */
export function decisionText(decision: StrategyDecision): string {
  return decision.decision === 'approve'
    ? `Aprobada el ${formatUtc(decision.decided_at_utc)}: su versión de shadow es ${shortId(decision.shadow_version_id ?? '')}, con sus mismas reglas.`
    : `Rechazada el ${formatUtc(decision.decided_at_utc)}: está retirada, su último estado.`;
}

/** Lo que hace cada decisión, que la confirmación dice antes de aplicarla. */
export function confirmationText(
  decision: StrategyDecisionRequest['decision'],
  report: Report,
): string {
  if (decision === 'reject') {
    return 'Rechazarla la retira: es su último estado y no se puede deshacer. Si es una candidata de demostración, deja de impedir que el motor congele otra. El motivo queda en la auditoría.';
  }
  const demonstration = report.pre_registration.demonstration
    ? ` Es una ${DEMONSTRATION_MARK.toLowerCase()}: solo sirve para demostrar el motor shadow.`
    : '';
  return `Aprobarla crea una versión nueva en shadow, igual salvo su modo y la referencia a esta y a su evaluación, que seguirá el motor shadow con señales y posiciones hipotéticas, sin enviar órdenes ni usar dinero.${demonstration} No se puede deshacer: después solo se podrá pausar o retirar. El texto, si lo escribes, queda en la auditoría.`;
}

/** Desde cuándo y hasta cuándo se midió fuera de muestra, para la línea de la decisión. */
export function completedText(completedAtUtc: string): string {
  return `Informe compuesto el ${formatUtc(completedAtUtc)}, al terminar su prueba fuera de muestra.`;
}

type Families = NonNullable<Report['pre_registration']['confirmation']>;

/**
 * De dónde sale una versión confirmada en ticks (ADR-0033 §1, §2 y §6): de una búsqueda del oro en
 * velas de Deriv, cuyas finalistas se midieron otra vez en ticks del oro, y es la versión en ticks
 * de la finalista de su número, con las mismas reglas.
 */
export function confirmedOriginText(report: Report): string {
  return `Sale de una búsqueda del oro en velas de Deriv confirmada en ticks: la confirmación midió otra vez sus finalistas en ticks del oro, y esta es la versión en ticks de la finalista ${String(report.pre_registration.origin.candidate_number)}, con las mismas reglas. Su prueba fuera de muestra y shadow van en ticks.`;
}

/**
 * Una de las dos familias de una versión confirmada: cuántas mediciones cuenta en cada ventana, la
 * `N` de su Sharpe deflactado, como «mediciones en su familia» (`deflatedText`).
 */
export function familyPartText(part: Families['candles']): string {
  const count = (n: number) => `${String(n)} ${n === 1 ? 'medición' : 'mediciones'}`;
  return `${count(part.validation.n)} en validación y ${count(part.train.n)} en entrenamiento`;
}

/** La validación en velas de una versión confirmada, que afirma el VPS: su Sharpe diario y sus operaciones. */
export function candleValidationText(
  validation: NonNullable<Report['confirmation']>['candle_validation'],
): string {
  return sharpeAndTradesText(validation.metric_micros, validation.trade_count);
}
