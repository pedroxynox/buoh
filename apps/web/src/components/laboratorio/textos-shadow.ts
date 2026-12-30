/**
 * Lo que liquidó una versión en `shadow` y su deriva, en palabras (`F2-POSITION-001`; PR 7c de
 * ADR-0026 §13; concepto de interfaz §18): el período, el bloque de contexto de su resultado neto,
 * con el origen `shadow`, lo demás que mide, lo que espera su base, su última prueba diaria y la
 * propuesta de retirarla tras dos pausas por deriva (ADR-0025 §9). Salen de la respuesta tal cual,
 * sin calcular cifras nuevas: los cocientes, como el ritmo por hora, los hace la prueba de la API.
 */
import type { StrategyShadowReport, StrategyVersion } from '@buoh/contracts';
import type { PerformanceContext } from '@buoh/design-system/react';
import { formatUtc } from '@buoh/prototype-data';
import {
  SHADOW_CLOSE_CAUSE_NAMES,
  SHADOW_OMIT_CAUSE_NAMES,
  SHADOW_STOP_CAUSE_NAMES,
} from '../senales/textos';
import { decimalText, durationText } from './reglas';
import {
  centsText,
  drawdownText,
  fixed6PercentText,
  fixed6Text,
  outcomeText,
} from './textos-backtests';
import { shortId } from './textos-motor';

type Results = NonNullable<StrategyShadowReport['results']>;
type Drift = StrategyShadowReport['drift'];
type Basis = NonNullable<Drift['basis']>;
type Test = NonNullable<Drift['latest_test']>;

/** Cuántas pausas por deriva bastan para que el informe proponga retirar la versión (ADR-0025 §9). */
export const DRIFT_PAUSES_TO_RETIRE = 2;

/** Por qué falla la base de la deriva (`SHADOW_DRIFT_BASIS_FAILURES`). */
export const BASIS_CODE_NAMES: Readonly<Record<NonNullable<Basis['code']>, string>> = {
  basis_mismatch: 'su validación repetida no salió como la de su réplica',
  data_unavailable: 'un dataset de su serie ya no está publicado',
  interrupted: 'se cortó seis veces',
  out_of_memory: 'pasó de su memoria',
  out_of_sample_unavailable: 'su prueba fuera de muestra no tiene resultado o no guardó sus horas',
  part_integrity_failed: 'una parte guardada no es la de su nombre',
  timeout: 'pasó de su plazo',
};

const TEST_CODE_NAMES: Readonly<Record<NonNullable<Test['code']>, string>> = {
  interrupted: 'se cortó seis veces',
  out_of_memory: 'pasó de su memoria',
  timeout: 'pasó de su plazo',
};

/** Unas horas, desde milisegundos, con un decimal como mucho: «72 h» o «72,5 h». */
export function hoursText(ms: number): string {
  const hours = Math.round(ms / 360_000) / 10;
  return `${String(hours).replace('.', ',')} h`;
}

/** El período: de la activación al corte, sin incluirlo, y hasta dónde siguió el motor. */
export function shadowPeriodText(results: Results, lastRowUtc: string | null): string {
  const after =
    lastRowUtc === null ? '' : `; el motor siguió la versión hasta el ${formatUtc(lastRowUtc)}`;
  return `de su activación, el ${formatUtc(results.from_utc)}, hasta el ${formatUtc(results.to_utc)}, sin incluirlo${after}`;
}

/** Las posiciones aparte: estimadas, con una cotización de más de 1 hora o con un supuesto. */
export function shadowApartText(results: Results): string {
  if (results.trade_count === 0) {
    return 'Ninguna: no liquidó ninguna posición.';
  }
  const of =
    results.trade_count === 1
      ? 'De su única posición'
      : `De sus ${String(results.trade_count)} posiciones`;
  return `${of}: ${String(results.estimated_positions)} con un resultado estimado, por un tramo sin datos; ${String(results.stale_quote_positions)} con una cotización de más de 1 hora; ${String(results.cost_assumption_positions)} con el costo supuesto hacia atrás; ${String(results.offer_assumption_positions)} con los contratos supuestos hacia atrás.`;
}

/**
 * El bloque de contexto del resultado neto en `shadow` (concepto de interfaz §4, «Métrica con
 * contexto»): el origen `shadow`, el período, la muestra, los costos, las pérdidas, la peor caída de
 * lo liquidado, las versiones y las limitaciones.
 */
export function shadowContext(
  report: StrategyShadowReport,
  results: Results,
  version: StrategyVersion | null,
): PerformanceContext {
  const strategy =
    version === null
      ? shortId(report.version_id)
      : `${version.definition.strategy_id} v${version.definition.semantic_version} (${shortId(report.version_id)})`;
  const symbol = version === null ? '' : ` de ${version.definition.market.symbol}`;
  const payout =
    results.mean_quoted_payout_cents === null
      ? ''
      : `; pago medio cotizado en un sube/baja, ${centsText(results.mean_quoted_payout_cents)}`;
  return {
    source: 'shadow',
    period: shadowPeriodText(results, report.last_row_utc),
    sample: `${String(results.trade_count)} ${results.trade_count === 1 ? 'operación liquidada' : 'operaciones liquidadas'}, con los ticks en vivo${symbol} de la captura de buoh; ${String(results.daily_sharpe.days)} ${results.daily_sharpe.days === 1 ? 'día' : 'días'} en su Sharpe diario`,
    costs: `Lo que cobraba Deriv en cada momento, con una latencia de ${String(results.execution.latency_ms)} ms, la de su validación; comisiones pagadas ${centsText(results.commissions_paid_cents)}${payout}`,
    losses: outcomeText(results.losses),
    drawdown: `${drawdownText(results.max_drawdown)}. Es la de lo liquidado, tomado en cada liquidación: sin la posición abierta a su último precio, que el motor no guarda`,
    version: `${strategy}, ${report.engine_version}`,
    limitations:
      'Posiciones hipotéticas en vivo, sin órdenes ni dinero, con un capital imaginario de 1000 USD y apuestas de 10 USD. Cuentan solo las liquidadas antes del corte: una abierta en él, o que la retirada deja abierta, no. El día de la activación entra en el Sharpe diario solo si liquidó alguna, porque su horario no está en la cadena del motor. Un resultado del pasado no promete nada.',
  };
}

/** Una lista de causas con su número, o «Ninguna». */
function countedText<T extends string>(
  items: readonly { readonly cause: T; readonly count: number }[],
  names: Readonly<Record<T, string>>,
): string {
  return items.length === 0
    ? 'Ninguna'
    : items.map((item) => `${names[item.cause]}: ${String(item.count)}`).join('; ');
}

/** Lo demás que mide en `shadow`, para la tabla debajo de su bloque de contexto. */
export function shadowRows(results: Results): [string, string][] {
  return [
    ['Ganancias', outcomeText(results.wins)],
    [
      'Tasa de acierto',
      results.hit_rate_percent === null
        ? 'Sin operaciones'
        : fixed6PercentText(results.hit_rate_percent),
    ],
    [
      'Por su causa de cierre',
      countedText(results.trades_by_close_cause, SHADOW_CLOSE_CAUSE_NAMES),
    ],
    ['Decisiones omitidas', countedText(results.omitted_by_cause, SHADOW_OMIT_CAUSE_NAMES)],
    [
      'Tiempo detenida',
      results.stopped_ms_by_cause.length === 0
        ? 'Nunca'
        : results.stopped_ms_by_cause
            .map((item) => `${SHADOW_STOP_CAUSE_NAMES[item.cause]}: ${durationText(item.ms)}`)
            .join('; '),
    ],
    [
      'Faltas del motor',
      results.engine_unavailable_ms === 0 ? 'Ninguna' : durationText(results.engine_unavailable_ms),
    ],
    ['Aparte', shadowApartText(results)],
  ];
}

/** El Sharpe diario en `shadow`, con sus días, o «sin definir». */
export function shadowSharpeText(results: Results): string {
  const { sharpe, days } = results.daily_sharpe;
  return `${sharpe === null ? 'sin definir' : fixed6Text(sharpe)}, con ${String(days)} ${days === 1 ? 'día' : 'días'}`;
}

/** Lo que espera la base de la deriva, de la validación y la prueba fuera de muestra de su congelada. */
export function basisText(basis: Basis | null): string {
  if (basis === null) {
    return 'Todavía sin calcular: buoh la calcula una vez, en su cola, al día siguiente de la aprobación.';
  }
  if (basis.reference === null) {
    return `Sin pruebas de deriva: su base falló porque ${basis.code === null ? 'no se pudo calcular' : BASIS_CODE_NAMES[basis.code]}.`;
  }
  const { reference } = basis;
  return `En la validación y la prueba fuera de muestra de su versión congelada, ${String(reference.trades)} ${reference.trades === 1 ? 'operación' : 'operaciones'} en ${hoursText(reference.decidable_ms)} en que podía decidir, que suman ${centsText(reference.net_result_cents)}.`;
}

/** La última prueba diaria de la deriva: cómo salió y lo que comparó, cada prueba con su nivel. */
export function latestTestText(test: Test | null): string {
  if (test === null) {
    return 'Todavía ninguna: la primera corre después de las 00:00 UTC del día siguiente al de la aprobación.';
  }
  const day = `La del ${test.test_date}`;
  if (test.statistics === null) {
    return `${day} falló: ${test.code === null ? 'sin su código' : TEST_CODE_NAMES[test.code]}.`;
  }
  const { statistics } = test;
  const outcome =
    test.reason === null
      ? 'sin deriva'
      : test.reason === 'frequency'
        ? 'con deriva en su ritmo, y la pausó si seguía activa'
        : 'con deriva en su resultado, y la pausó si seguía activa';
  const sample = `Miró de shadow desde el ${formatUtc(statistics.sample_from_utc)} hasta el ${formatUtc(statistics.cutoff_utc)}: ${String(statistics.shadow.trades)} ${statistics.shadow.trades === 1 ? 'operación' : 'operaciones'} en ${hoursText(statistics.shadow.decidable_ms)} en que podía decidir, que suman ${centsText(statistics.shadow.net_result_cents)}, frente a ${String(statistics.reference.trades)} en ${hoursText(statistics.reference.decidable_ms)} de lo esperado.`;
  const frequency =
    statistics.frequency === null
      ? 'El ritmo, sin probar: le faltan las 72 horas mínimas.'
      : `El ritmo: p = ${decimalText(statistics.frequency.p_value)}; hay deriva por debajo de ${decimalText(statistics.levels.frequency)}.`;
  const result =
    statistics.result === null
      ? 'El resultado, sin probar: le faltan las 10 operaciones mínimas.'
      : `El resultado: en ${String(statistics.result.at_or_below)} de ${String(statistics.result.permutations)} permutaciones la suma da lo mismo o menos que en shadow; hay deriva por debajo de ${decimalText(statistics.levels.result)} de ellas.`;
  return `${day}, ${outcome}. ${sample} ${frequency} ${result}`;
}

/** Cuántas veces la pausó la deriva. */
export function driftPausesText(drift: Drift): string {
  return drift.drift_pauses === 0
    ? 'Ninguna pausa por deriva.'
    : `Pausada por deriva ${String(drift.drift_pauses)} ${drift.drift_pauses === 1 ? 'vez' : 'veces'}, en ${String(drift.tests)} ${drift.tests === 1 ? 'prueba diaria' : 'pruebas diarias'}.`;
}

/**
 * Si el informe propone retirarla (ADR-0025 §9): pausada por deriva dos veces o más, y sin retirar.
 * La retira solo el propietario.
 */
export function proposesRetirement(drift: Drift, version: StrategyVersion | null): boolean {
  return (
    drift.drift_pauses >= DRIFT_PAUSES_TO_RETIRE &&
    version !== null &&
    version.lifecycle[0]?.state !== 'retired'
  );
}
