import { StorageUnavailableError } from './errors.js';

/**
 * Una línea del registro de la API (ADR-0019 §11), también las que la CLI escribe en stderr. Solo
 * existen estos campos: ninguna cabecera, cookie, cuerpo, consulta, dirección IP ni navegador. Es
 * una lista cerrada de campos, así que no hace falta una lista de redacción.
 */
export type ApiLogLine =
  | {
      readonly event: 'api_request';
      readonly method: string;
      /** El patrón de la ruta de la tabla, o `null` si ninguna ruta la atendió. */
      readonly route: string | null;
      readonly status: number;
      readonly duration_ms: number;
      readonly request_id: string;
      /** La cuenta de la sesión, solo cuando la petición venía autenticada (ADR-0019 §11). */
      readonly account_id?: string;
    }
  | { readonly event: 'api_error'; readonly request_id: string; readonly error: string }
  | { readonly event: 'api_client_error'; readonly request_id: string; readonly error: string }
  /**
   * La lectura de `buoh_datasets` de los datos del motor en el Laboratorio falló, y su respuesta
   * lleva `datasets: null` (PR 3b de ADR-0027 §9): una vez por lectura, como mucho cada 5 minutos.
   */
  | { readonly event: 'api_laboratory_datasets_failed'; readonly error: string }
  /**
   * Un trabajo de la cola del proceso hijo terminó (ADR-0019 §12; ADR-0025 §10): los estadísticos
   * de una búsqueda, con su resultado y su código (`RESEARCH_FAMILY_FAILURES`), o `retry` con el
   * motivo por el que se repite (`interrupted`, `crashed` o `storage_unavailable`); y, desde el PR
   * 5a de ADR-0025, la réplica y la revisión técnica de una versión congelada, `passed` o `failed`
   * con su código (`REVIEW_FAILURE_CODES`), o `retry` con el suyo; y, desde el 5b, la prueba fuera
   * de muestra de una versión revisada, con cómo terminó su evaluación y su código
   * (`NOT_VALIDATED_CODES`), o `retry` con el suyo.
   */
  | {
      readonly event: 'api_queue_job';
      readonly job: 'statistics';
      readonly outcome: 'asserted' | 'consistent' | 'failed' | 'inconsistent' | 'retry';
      readonly code: string | null;
      readonly duration_ms: number;
    }
  | {
      readonly event: 'api_queue_job';
      readonly job: 'review';
      readonly outcome: 'passed' | 'failed' | 'retry';
      readonly code: string | null;
      readonly duration_ms: number;
    }
  | {
      readonly event: 'api_queue_job';
      readonly job: 'oos';
      readonly outcome: 'passed' | 'failed' | 'not_validated' | 'demonstration' | 'retry';
      readonly code: string | null;
      readonly duration_ms: number;
    }
  /**
   * Desde el PR 7b de ADR-0026 §13, la base de la deriva de una versión en `shadow`, `computed` o
   * `failed` con su código, y su prueba de cada día, `no_drift`, `drift`, con su motivo en `code`
   * (`frequency` o `result`) y si la pausó, o `failed` con su código; o `retry` con el suyo.
   */
  | {
      readonly event: 'api_queue_job';
      readonly job: 'drift_basis';
      readonly outcome: 'computed' | 'failed' | 'retry';
      readonly code: string | null;
      readonly duration_ms: number;
    }
  | {
      readonly event: 'api_queue_job';
      readonly job: 'drift';
      readonly outcome: 'no_drift' | 'drift' | 'failed' | 'retry';
      readonly code: string | null;
      readonly paused?: boolean;
      readonly duration_ms: number;
    }
  /** La cola no pudo leer o guardar en PostgreSQL; lo vuelve a mirar en su vuelta siguiente. */
  | { readonly event: 'api_queue_failed'; readonly error: string }
  /** No se pudo escribir el `oom_score_adj` del hijo de la cola, que sigue sin él. */
  | { readonly event: 'api_queue_oom_score_adj_failed' }
  /** Los nombres de las variables de entorno rechazadas, nunca sus valores. */
  | { readonly event: 'api_config_error'; readonly variables: readonly string[] }
  /** La API todavía no tiene sus migraciones (ADR-0019 §7), con el código del error, si lo hay. */
  | {
      readonly event: 'api_waiting';
      readonly reason: 'migrations_pending' | 'migration_changed';
    }
  | { readonly event: 'api_waiting'; readonly reason: 'postgres_error'; readonly error: string }
  | { readonly event: 'api_ready' }
  | { readonly event: 'api_listening'; readonly port: number }
  | { readonly event: 'api_listen_failed'; readonly error: string }
  | { readonly event: 'api_stopping'; readonly signal: string }
  | { readonly event: 'api_stopped' }
  | { readonly event: 'api_stop_failed'; readonly error: string };

export type ApiLog = (line: ApiLogLine) => void;

const ERROR_CODE = /^[A-Z0-9][A-Z0-9_]{1,63}$/u;
const ERROR_NAME = /^[A-Za-z][A-Za-z0-9]{0,63}$/u;
/** Un motivo saneado del worker (`failureReason`): letras, cifras, `_`, `.` y `-`. */
const STORAGE_REASON = /^[A-Za-z0-9_.-]{1,64}$/u;

/**
 * El nombre saneado de un error: su código (`FST_ERR_…`, `ECONNRESET`, o el SQLSTATE de PostgreSQL,
 * como `42501`) o el nombre de su clase, nunca su mensaje, que puede llevar datos de la petición o
 * de un servicio. De un `StorageUnavailableError`, el motivo saneado del almacenamiento, como
 * `TimeoutError` o `AccessDenied`, que dice qué falló con R2.
 */
export function errorName(error: unknown): string {
  if (!(error instanceof Error)) {
    return 'NonError';
  }
  if (error instanceof StorageUnavailableError && STORAGE_REASON.test(error.reason)) {
    return error.reason;
  }
  const code: unknown = (error as { code?: unknown }).code;
  if (typeof code === 'string' && ERROR_CODE.test(code)) {
    return code;
  }
  return ERROR_NAME.test(error.name) ? error.name : 'Error';
}

/** Un registro que escribe cada línea como un JSON por línea. */
export function jsonLines(write: (text: string) => void): ApiLog {
  return (line) => {
    write(`${JSON.stringify(line)}\n`);
  };
}
