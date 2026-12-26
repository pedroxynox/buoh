/**
 * El motor de señales en palabras (ADR-0026 §4 y §6; concepto de interfaz §19): los nombres de sus
 * causas y de sus comprobaciones de integridad, el estado de cada versión, si su último estado está
 * al día, lo que dice cada fila de su registro y si una señal sigue vigente. Salen de las respuestas
 * tal cual, sin interpretarlas: una señal no es una orden, y el modo es siempre `shadow`.
 */
import type {
  ShadowEngineStatus,
  ShadowRegistryEntry,
  SignalEvent,
  Signals,
  StrategyDefinition,
} from '@buoh/contracts';
import { formatUtc } from '@buoh/prototype-data';
import { decimalText } from '../laboratorio/reglas';
import { receivedAgoText } from '../laboratorio/store-motor';
import {
  CLOSE_CAUSE_NAMES,
  centsText,
  OMIT_CAUSE_NAMES,
  STOP_CAUSE_NAMES,
} from '../laboratorio/textos-backtests';
import { MANUAL_STOP_CAUSES, SIGNALS_ENGINE_STATUS_FRESH_MS } from './respuesta';

type StatusVersion = ShadowEngineStatus['versions'][number];
type StopCause = StatusVersion['stop_causes'][number];
type IntegrityCheck = StatusVersion['integrity_checks'][number]['check'];
type OmitCause = NonNullable<SignalEvent['omit_cause']>;
type CloseCause = Extract<ShadowRegistryEntry, { kind: 'liquidar' }>['cause'];

/** Las causas de una detención: las del backtest y las que solo da `shadow`. */
export const SHADOW_STOP_CAUSE_NAMES: Readonly<Record<StopCause, string>> = {
  ...STOP_CAUSE_NAMES,
  drift: 'deriva',
  integrity_incident: 'incidente de integridad',
  log_not_derivable: 'log que no se deriva',
  owner_pause: 'pausa del propietario',
  profile_mismatch: 'perfil de los datos distinto del declarado',
  schema_incompatible: 'esquema de los datos distinto del de su evaluación',
};

/** Las causas de una omisión: las del backtest salvo el cierre de la ventana, las de `shadow` y la falta del motor. */
export const SHADOW_OMIT_CAUSE_NAMES: Readonly<Record<OmitCause, string>> = {
  ...SHADOW_STOP_CAUSE_NAMES,
  candle_incomplete: OMIT_CAUSE_NAMES.candle_incomplete,
  contract_not_offered: OMIT_CAUSE_NAMES.contract_not_offered,
  engine_unavailable: 'el motor no estaba en marcha',
  market_closed: OMIT_CAUSE_NAMES.market_closed,
  max_entries_per_day: OMIT_CAUSE_NAMES.max_entries_per_day,
  min_seconds_between_entries: OMIT_CAUSE_NAMES.min_seconds_between_entries,
  schedule_unknown: OMIT_CAUSE_NAMES.schedule_unknown,
  signal_expired: OMIT_CAUSE_NAMES.signal_expired,
  signal_pending: OMIT_CAUSE_NAMES.signal_pending,
  stop_loss_below_minimum: OMIT_CAUSE_NAMES.stop_loss_below_minimum,
  take_profit_below_minimum: OMIT_CAUSE_NAMES.take_profit_below_minimum,
};

/** Cómo se cierra una posición hipotética en `shadow`: las del backtest salvo el cierre de la ventana. */
export const SHADOW_CLOSE_CAUSE_NAMES: Readonly<Record<CloseCause, string>> = {
  exit_rule: CLOSE_CAUSE_NAMES.exit_rule,
  expiry: CLOSE_CAUSE_NAMES.expiry,
  max_duration: CLOSE_CAUSE_NAMES.max_duration,
  stop_loss: CLOSE_CAUSE_NAMES.stop_loss,
  stop_out: CLOSE_CAUSE_NAMES.stop_out,
  take_profit: CLOSE_CAUSE_NAMES.take_profit,
};

/** La comprobación que falló en un incidente de integridad (ADR-0026 §2 y §5). */
export const INTEGRITY_CHECK_NAMES: Readonly<Record<IntegrityCheck, string>> = {
  event_object_sha256: 'el SHA-256 del objeto de un evento',
  event_object_size: 'el tamaño del objeto de un evento',
  live_checkpoint: 'el estado vivo frente al punto de control de su segmento',
  replayed_row: 'una fila ya registrada que salió distinta tras un reinicio',
  segment_logical_sha256: 'el hash lógico de un segmento cerrado',
};

/** Los nombres de las causas, en una frase. */
export function causesText(causes: readonly StopCause[]): string {
  return causes.map((cause) => SHADOW_STOP_CAUSE_NAMES[cause]).join(', ');
}

/** Si el último estado del motor está al día: de los últimos 3 minutos según la hora de la lectura. */
export function isFresh(status: ShadowEngineStatus, readAtUtc: string): boolean {
  return (
    Date.parse(readAtUtc) - Date.parse(status.recorded_at_utc) <= SIGNALS_ENGINE_STATUS_FRESH_MS
  );
}

/** Hace cuánto guardó el motor su último estado, contado desde la lectura de la API. */
export function statusAgeText(status: ShadowEngineStatus, readAtUtc: string): string {
  return receivedAgoText(Date.parse(readAtUtc) - Date.parse(status.recorded_at_utc));
}

/**
 * El estado de una versión en el motor, en una frase: en marcha, o detenida con sus causas y cómo
 * vuelve. Con una causa que vuelve solo a mano, solo la reanuda el propietario desde el Laboratorio.
 */
export function versionStateText(version: StatusVersion): string {
  if (version.running) {
    return 'En marcha: decide con cada tick.';
  }
  const manual = version.stop_causes.filter((cause) => Object.hasOwn(MANUAL_STOP_CAUSES, cause));
  const how =
    manual.length === 0
      ? 'Vuelve sola cuando los datos cumplen otra vez su política.'
      : 'Solo vuelve si la reanudas desde el Laboratorio, con un análisis escrito.';
  const checks =
    version.integrity_checks.length === 0
      ? ''
      : ` Comprobaciones del incidente: ${version.integrity_checks
          .map(
            (item) =>
              `${INTEGRITY_CHECK_NAMES[item.check]}, ${item.passes_again ? 'vuelve a pasar' : 'todavía no vuelve a pasar'}`,
          )
          .join('; ')}.`;
  return `Detenida por ${causesText(version.stop_causes)}. ${how}${checks}`;
}

/** Lo que dice una fila del registro del motor, en una frase. */
export function entryText(entry: ShadowRegistryEntry): string {
  switch (entry.kind) {
    case 'activation':
      return `Activada: el motor empezó a seguirla, con sus indicadores desde el ${formatUtc(entry.indicators_from_utc)}.`;
    case 'pause':
      return entry.cause === 'drift'
        ? 'Aplicó la pausa por deriva del registro de la API.'
        : 'Aplicó tu pausa del registro de la API.';
    case 'resume':
      return 'Aplicó tu reanudación del registro de la API.';
    case 'retirement':
      return 'Aplicó la retirada: deja de seguirla.';
    case 'integrity':
      return entry.failed_check === null
        ? 'Incidente: el log no se deriva, y no se aplica nada más de él.'
        : `Incidente de integridad: no pasó ${INTEGRITY_CHECK_NAMES[entry.failed_check]}.`;
    case 'engine_unavailable':
      return `El motor no estuvo en marcha ${receivedAgoText(
        Date.parse(entry.unavailable_until_utc) - Date.parse(entry.unavailable_from_utc),
      )}, desde el ${formatUtc(entry.unavailable_from_utc)}: no decidió en ese tiempo.`;
    case 'entrar':
      return `Señal de entrada: compra a las ${formatUtc(entry.purchase_utc)}, vence a las ${formatUtc(entry.signal_expires_utc)}.`;
    case 'salir':
      return `Salida por sus reglas de la posición ${String(entry.position_number)}.`;
    case 'liquidar':
      return `Liquidó la posición ${String(entry.position_number)} ${SHADOW_CLOSE_CAUSE_NAMES[entry.cause]}: ${centsText(entry.result_cents)} hipotéticos.`;
    case 'omitir': {
      const what = entry.omitted === 'entrar' ? 'entrada' : 'salida';
      const many =
        entry.count === 1
          ? `Omitió una ${what}`
          : `Omitió ${String(entry.count)} ${what === 'entrada' ? 'entradas' : 'salidas'}, hasta el ${formatUtc(entry.last_instant_utc)}`;
      return `${many}: ${SHADOW_OMIT_CAUSE_NAMES[entry.cause]}.`;
    }
    case 'detener':
      return `Detenida por ${SHADOW_STOP_CAUSE_NAMES[entry.cause]}.`;
    case 'reanudar':
      return entry.cause === 'owner_resume'
        ? 'Reanudada por ti: levantó las causas que vuelven a mano.'
        : 'Volvió sola: los datos cumplen otra vez su política.';
  }
}

/** Cómo está una señal en un instante, por su emisión, su vencimiento y lo que la terminó. */
export type SignalStatus =
  | { readonly kind: 'vigente' }
  | { readonly kind: 'vencida' }
  | { readonly kind: 'terminada'; readonly cause: OmitCause }
  | { readonly kind: 'retirada' }
  | { readonly kind: 'omitida'; readonly cause: OmitCause };

/**
 * Si una señal sigue vigente en `nowMs` (`F2-SIGNAL-001`): solo una emitida, antes de su vencimiento,
 * sin la omisión que la termina, que cita su `entrar` y está en la misma lista (ADR-0026 §6), y de
 * una versión que no está retirada: la retirada no deja esa omisión, porque el motor deja de seguir
 * la versión. Una vencida nunca es vigente.
 */
export function signalStatus(
  signal: SignalEvent,
  list: readonly SignalEvent[],
  nowMs: number,
  retired: ReadonlySet<string> = new Set(),
): SignalStatus {
  if (signal.emission === 'omitted') {
    return { kind: 'omitida', cause: signal.omit_cause ?? 'signal_expired' };
  }
  const ended = list.find(
    (other) =>
      other.emission === 'omitted' &&
      other.strategy.version_id === signal.strategy.version_id &&
      other.entry?.chain_number === signal.decision.chain_number,
  );
  if (ended !== undefined) {
    return { kind: 'terminada', cause: ended.omit_cause ?? 'signal_expired' };
  }
  if (retired.has(signal.strategy.version_id) && nowMs < Date.parse(signal.expires_utc)) {
    return { kind: 'retirada' };
  }
  return nowMs < Date.parse(signal.expires_utc) ? { kind: 'vigente' } : { kind: 'vencida' };
}

/**
 * Si una lectura de las señales trae alguna emitida sin vencer en la hora de la lectura, que podría
 * seguir vigente: Señales vuelve a pedir entonces las versiones, para saber si se retiró la suya.
 */
export function hasPendingSignal(signals: Signals): boolean {
  return signals.signals.some(
    (signal) => signal.emission === 'emitted' && signal.expires_utc > signals.read_at_utc,
  );
}

/** La hora del servidor en este momento, desde la de la lectura y lo que pasó en el navegador. */
export function serverNowMs(readAtUtc: string, receivedAtMs: number, browserNowMs: number): number {
  return Date.parse(readAtUtc) + Math.max(0, browserNowMs - receivedAtMs);
}

/** El contrato de una señal: su tipo y su multiplicador, o su duración. */
export function contractText(contract: SignalEvent['contract']): string {
  if ('duration' in contract) {
    const { duration, duration_unit: unit } = contract.duration;
    return `${contract.contract_type} · ${String(duration)} ${unit === 't' ? 'ticks' : unit === 's' ? 's' : 'min'}`;
  }
  return `${contract.contract_type} ×${String(contract.multiplier)}`;
}

/** Los valores de los indicadores en la decisión, en el orden de la definición, con coma. */
export function indicatorValuesText(values: readonly (string | null)[]): string {
  return values.map((value) => (value === null ? 'sin valor' : decimalText(value))).join(' · ');
}

/** La versión de una estrategia por su identidad, con su nombre si la cuenta la tiene en la lista. */
export function versionName(
  versionId: string,
  definitions: ReadonlyMap<string, StrategyDefinition>,
): string {
  const definition = definitions.get(versionId);
  return definition === undefined
    ? `${versionId.slice(0, 19)}…`
    : `${definition.strategy_id} v${definition.semantic_version}`;
}
