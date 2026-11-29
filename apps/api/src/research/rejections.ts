/**
 * El agrupado de las peticiones rechazadas de las rutas del motor (ADR-0023 §5), como el de
 * `login_failures` (`accounts/login-failures.ts`): se cuentan en memoria y se escriben como una
 * entrada `research_requests_rejected` por cada ventana de 5 minutos, por motivo y por credencial,
 * para que un ataque no llene el disco que comparte la captura.
 */
export const RESEARCH_REJECTION_WINDOW_MS = 5 * 60_000;
const MAX_WINDOWS = 1_000;

export type ResearchRejectionReason =
  | 'address_not_allowed'
  | 'limit_reached'
  | 'rate_limited'
  | 'revoked_credential'
  | 'unknown_credential';

/** La credencial de un token que existe, también anulada; `null` con uno que no existe. */
export interface ResearchRejectionSubject {
  readonly accountId: string;
  readonly credentialId: string;
}

/** Una ventana cerrada, lista para escribirse. */
export interface ResearchRejectionWindow {
  readonly reason: ResearchRejectionReason;
  readonly subject: ResearchRejectionSubject | null;
  readonly count: number;
  readonly windowStartMs: number;
}

export interface ResearchRejectionBuffer {
  /**
   * Suma un rechazo a su ventana. Si la anterior de ese motivo y esa credencial ya se cerró
   * (pasaron 5 minutos), la devuelve para escribirla y empieza otra; si no, `null`.
   */
  add(
    reason: ResearchRejectionReason,
    subject: ResearchRejectionSubject | null,
    now: number,
  ): ResearchRejectionWindow | null;
  /** Devuelve y quita las ventanas cuyos 5 minutos ya pasaron. */
  expired(now: number): ResearchRejectionWindow[];
  /** Devuelve y quita todas, al parar la API. */
  drainAll(): ResearchRejectionWindow[];
}

export function createResearchRejectionBuffer(): ResearchRejectionBuffer {
  const windows = new Map<
    string,
    { -readonly [K in keyof ResearchRejectionWindow]: ResearchRejectionWindow[K] }
  >();
  const keyOf = (reason: ResearchRejectionReason, subject: ResearchRejectionSubject | null) =>
    `${reason}\u0000${subject?.credentialId ?? ''}`;
  const copy = (window: ResearchRejectionWindow): ResearchRejectionWindow => ({ ...window });

  return {
    add(reason, subject, now) {
      const key = keyOf(reason, subject);
      const existing = windows.get(key);
      if (existing === undefined) {
        windows.set(key, { reason, subject, count: 1, windowStartMs: now });
        if (windows.size > MAX_WINDOWS) {
          let oldestKey: string | undefined;
          let oldest = Number.POSITIVE_INFINITY;
          for (const [entryKey, window] of windows) {
            if (window.windowStartMs < oldest) {
              oldest = window.windowStartMs;
              oldestKey = entryKey;
            }
          }
          if (oldestKey !== undefined) {
            windows.delete(oldestKey);
          }
        }
        return null;
      }
      if (now - existing.windowStartMs < RESEARCH_REJECTION_WINDOW_MS) {
        existing.count += 1;
        return null;
      }
      const closed = copy(existing);
      existing.count = 1;
      existing.windowStartMs = now;
      return closed;
    },

    expired(now) {
      const closed: ResearchRejectionWindow[] = [];
      for (const [key, window] of windows) {
        if (now - window.windowStartMs >= RESEARCH_REJECTION_WINDOW_MS) {
          closed.push(copy(window));
          windows.delete(key);
        }
      }
      return closed;
    },

    drainAll() {
      const all = [...windows.values()].map(copy);
      windows.clear();
      return all;
    },
  };
}
