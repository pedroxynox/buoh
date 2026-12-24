import type { SignalEvent } from '@buoh/contracts';

/**
 * Si una señal está vigente en `nowMs` (ADR-0026 §6; `F2-SIGNAL-001`): emitida, sin la decisión que
 * la termina (su entrada, su omisión o su vencimiento sin precio) y antes de su vencimiento. Una
 * señal vencida nunca lo está. Lo usarán la API y la web para la sección Señales.
 */
export function isSignalCurrent(signal: SignalEvent, nowMs: number, terminated: boolean): boolean {
  return signal.emission === 'emitted' && !terminated && nowMs < Date.parse(signal.expires_utc);
}
