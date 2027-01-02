/**
 * Cliente de la API de buoh para las pantallas servidas por la API (ADR-0019 §9). Vive solo en las
 * pantallas de `out-api`: la variante `out` del escritorio nunca lo incluye, porque las páginas que
 * lo importan quedan fuera de su empaquetado (ADR-0019 §9; prueba `F2-UI-001`).
 *
 * Mismo origen que la API: las direcciones son relativas (`/api/v1/…`), la cookie de la sesión viaja
 * sola (`credentials: 'same-origin'`) y el navegador añade `Origin` y `Sec-Fetch-Site`, que la API
 * exige a cada petición que cambia algo (CSRF, ADR-0019 §2). La web añade el `Content-Type` y, con
 * una sesión, el `X-CSRF-Token`.
 */
import type {
  AccountPreferences,
  ApiErrorCode,
  AuditEvent,
  AuditEventsResponse,
  DataCatalog,
  DataChart,
  DataChartSymbol,
  DataDatasetSummaries,
  DataDatasetsPage,
  DataEvents,
  DataHealth,
  LaboratoryBacktest,
  LaboratoryConfirmationBacktests,
  LaboratorySearchBacktests,
  LaboratorySearchConfirmation,
  LaboratoryEngine,
  LaboratoryReport,
  LaboratoryReports,
  LaboratorySearch,
  LaboratorySearches,
  LaboratorySearchFinalists,
  LinkSecret,
  LinkUse,
  PasswordRejectionReason,
  SessionInfo,
  SessionLoginRequest,
  SessionsClosedResult,
  Signals,
  SignalsEngine,
  SignalsEngineEvents,
  StrategyAction,
  StrategyActionRejection,
  StrategyActionRequest,
  StrategyDecision,
  StrategyDecisionRejection,
  StrategyDecisionRequest,
  StrategyEngineLog,
  StrategyEvidence,
  StrategyShadowReport,
  StrategyVersion,
  StrategyVersions,
  Theme,
} from '@buoh/contracts';
import { readDataEvents } from '../auditoria/respuesta';
import { readDatasetSummaries, readDatasetsPage } from '../datos/respuesta';
import { readStrategyVersion, readStrategyVersions } from '../laboratorio/respuesta';
import { readStrategyDecision, readStrategyEvidence } from '../laboratorio/respuesta-evidencia';
import { readStrategyShadowReport } from '../laboratorio/respuesta-shadow';
import {
  readLaboratoryBacktest,
  readLaboratoryConfirmationBacktests,
  readLaboratorySearchBacktests,
  readLaboratorySearchFinalists,
} from '../laboratorio/respuesta-backtests';
import {
  readLaboratoryEngine,
  readLaboratoryReport,
  readLaboratoryReports,
  readLaboratorySearch,
  readLaboratorySearchConfirmation,
  readLaboratorySearches,
} from '../laboratorio/respuesta-motor';
import { readDataCatalog, readDataChart } from '../mercados/respuesta';
import {
  readSignals,
  readSignalsEngine,
  readSignalsEngineEvents,
  readStrategyAction,
  readStrategyEngineLog,
} from '../senales/respuesta';
import { readDataHealth } from '../salud/respuesta';
import { readAccountPreferences } from '../tema';

/** El motivo de un fallo de la API, con los añadidos locales de red y de respuesta inesperada. */
export type FailureCode = ApiErrorCode | 'network' | 'unexpected';

export interface ApiFailure {
  readonly code: FailureCode;
  /** Segundos que faltan, en `rate_limited`. */
  readonly retryAfterSeconds?: number;
  /** Por qué se rechazó la contraseña, en `password_rejected`. */
  readonly reason?: PasswordRejectionReason;
  /** Por qué no se aplicó la decisión, en `decision_rejected` (ADR-0025 §11). */
  readonly decisionReason?: StrategyDecisionRejection;
  /** Por qué no se aplicó la acción del propietario, en `action_rejected` (ADR-0026 §4). */
  readonly actionReason?: StrategyActionRejection;
}

const DECISION_REASONS: Readonly<Record<StrategyDecisionRejection, string>> = {
  already_decided:
    'Esta versión ya está decidida: se aprobó, se rechazó o se retiró. Vuelve a abrir la página para verla.',
  evidence_pending: 'Esta versión todavía no tiene su informe de evidencia: no se puede decidir.',
  not_promotable:
    'Esta versión no superó su criterio de promoción y no es de demostración: solo se puede rechazar.',
  shadow_limit: 'Ya hay 10 versiones en shadow: no se aprueba otra hasta que se retire una.',
};

const ACTION_REASONS: Readonly<Record<StrategyActionRejection, string>> = {
  not_shadow:
    'Esta versión no está en shadow: solo se pausa, se reanuda o se retira una de shadow.',
  retired: 'Esta versión ya está retirada: es su último estado.',
  already_paused: 'Esta versión ya está en pausa. Vuelve a abrir la página para verla.',
  engine_status_unavailable:
    'El motor de señales no dio su estado con esta versión en los últimos 3 minutos: para reanudarla, espera a que vuelva y lo dé.',
  integrity_pending:
    'Sigue abierto un incidente de integridad cuya comprobación todavía no vuelve a pasar, o el motor registró uno desde el principio del minuto de su último estado: no se puede reanudar todavía. Si no vuelve a pasar, retírala.',
  not_stopped:
    'El motor no la tiene detenida por una causa que vuelve a mano: si está detenida por datos degradados, vuelve sola cuando los datos cumplen su política.',
};

/** Un fallo esperado de la API, con su código; nunca lleva el mensaje de un error interno. */
export class ApiCallError extends Error {
  readonly failure: ApiFailure;
  constructor(failure: ApiFailure) {
    super(failure.code);
    this.name = 'ApiCallError';
    this.failure = failure;
  }
}

const JSON_HEADER: Readonly<Record<string, string>> = { 'content-type': 'application/json' };

interface RequestOptions {
  readonly body?: unknown;
  readonly csrfToken?: string;
}

async function request<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = {};
  const init: RequestInit = { method, credentials: 'same-origin' };
  if (options.body !== undefined) {
    Object.assign(headers, JSON_HEADER);
    init.body = JSON.stringify(options.body);
  }
  if (options.csrfToken !== undefined) {
    headers['x-csrf-token'] = options.csrfToken;
  }
  if (Object.keys(headers).length > 0) {
    init.headers = headers;
  }
  let response: Response;
  try {
    response = await fetch(path, init);
  } catch {
    throw new ApiCallError({ code: 'network' });
  }
  if (response.ok) {
    return (await response.json()) as T;
  }
  throw new ApiCallError(await readFailure(response));
}

/** Lee el código del cuerpo `ApiError` sin confiar en su forma; si no cuadra, `unexpected`. */
async function readFailure(response: Response): Promise<ApiFailure> {
  try {
    const parsed: unknown = await response.json();
    const error = (parsed as { error?: Record<string, unknown> } | null)?.error;
    if (error !== undefined && typeof error.code === 'string') {
      const retry = error.retry_after_seconds;
      const reason = error.reason;
      return {
        code: error.code as FailureCode,
        ...(typeof retry === 'number' ? { retryAfterSeconds: retry } : {}),
        ...(typeof reason === 'string' ? { reason: reason as PasswordRejectionReason } : {}),
        ...(error.code === 'decision_rejected' &&
        typeof reason === 'string' &&
        Object.hasOwn(DECISION_REASONS, reason)
          ? { decisionReason: reason as StrategyDecisionRejection }
          : {}),
        ...(error.code === 'action_rejected' &&
        typeof reason === 'string' &&
        Object.hasOwn(ACTION_REASONS, reason)
          ? { actionReason: reason as StrategyActionRejection }
          : {}),
      };
    }
  } catch {
    // Sin cuerpo JSON válido.
  }
  return { code: 'unexpected' };
}

export const api = {
  /** El token CSRF de la sesión actual; `unauthenticated` si no hay sesión (ADR-0019 §2). */
  session: (): Promise<SessionInfo> => request<SessionInfo>('GET', '/api/v1/sesion'),
  /** Inicia sesión; la respuesta trae el token CSRF y pone la cookie (ADR-0019 §1 y §2). */
  login: (input: SessionLoginRequest): Promise<SessionInfo> =>
    request<SessionInfo>('POST', '/api/v1/sesion', { body: input }),
  /** Cierra la sesión actual y borra su cookie. */
  logout: (csrfToken: string): Promise<SessionsClosedResult> =>
    request<SessionsClosedResult>('DELETE', '/api/v1/sesion', { body: {}, csrfToken }),
  /** Cierra las demás sesiones de la cuenta, menos la actual. */
  closeOthers: (csrfToken: string): Promise<SessionsClosedResult> =>
    request<SessionsClosedResult>('DELETE', '/api/v1/sesiones', { body: {}, csrfToken }),
  /** Pide un secreto TOTP nuevo para un enlace; el anterior deja de valer (ADR-0019 §3). */
  linkSecret: (token: string): Promise<LinkSecret> =>
    request<LinkSecret>('POST', '/api/v1/enlace/secreto', { body: { token } }),
  /** Usa el enlace con la contraseña nueva y un código: da de alta o restablece (ADR-0019 §3). */
  useLink: (input: { token: string; password: string; code: string }): Promise<LinkUse> =>
    request<LinkUse>('POST', '/api/v1/enlace', { body: input }),
  /**
   * Las preferencias de la cuenta (ADR-0019 §7), sin el token CSRF: la web las lee al abrir cada
   * página, y eso no renueva la inactividad. Una respuesta sin la forma de `AccountPreferences` es
   * `unexpected`.
   */
  preferences: async (): Promise<AccountPreferences> => {
    const preferences = readAccountPreferences(
      await request<unknown>('GET', '/api/v1/preferencias'),
    );
    if (preferences === null) {
      throw new ApiCallError({ code: 'unexpected' });
    }
    return preferences;
  },
  /** Guarda el tema de la cuenta, con el token CSRF: es una acción del propietario (ADR-0019 §2). */
  setTheme: async (theme: Theme, csrfToken: string): Promise<AccountPreferences> => {
    const preferences = readAccountPreferences(
      await request<unknown>('POST', '/api/v1/preferencias', { body: { theme }, csrfToken }),
    );
    if (preferences === null) {
      throw new ApiCallError({ code: 'unexpected' });
    }
    return preferences;
  },
  /** Las entradas de auditoría de la cuenta, de la más nueva a la más vieja (ADR-0019 §5). */
  audit: (): Promise<readonly AuditEvent[]> =>
    request<AuditEventsResponse>('GET', '/api/v1/auditoria').then((response) => response.events),
  /**
   * La salud de los datos (ADR-0019 §8). Sin el token CSRF: es la actualización automática de la
   * barra superior y del Observatorio, que no renueva la inactividad de la sesión (ADR-0019 §2). Una
   * respuesta sin la forma de `DataHealth` es `unexpected`.
   */
  dataHealth: async (): Promise<DataHealth> => {
    const health = readDataHealth(await request<unknown>('GET', '/api/v1/datos/salud'));
    if (health === null) {
      throw new ApiCallError({ code: 'unexpected' });
    }
    return health;
  },
  /**
   * El gráfico de `symbol` de las últimas `hours` horas (ADR-0019 §8), sin el token CSRF, como la
   * salud. Una respuesta sin la forma de `DataChart`, de otra ventana o de otro símbolo es
   * `unexpected`.
   */
  dataChart: async (hours: number, symbol: DataChartSymbol): Promise<DataChart> => {
    const chart = readDataChart(
      await request<unknown>(
        'GET',
        `/api/v1/datos/grafico?hours=${String(hours)}&symbol=${encodeURIComponent(symbol)}`,
      ),
      hours,
      symbol,
    );
    if (chart === null) {
      throw new ApiCallError({ code: 'unexpected' });
    }
    return chart;
  },
  /**
   * Los eventos de datos de los logs que no han vencido (ADR-0019 §5 y §8), para la Auditoría, sin el
   * token CSRF, como la salud. Una respuesta sin la forma de `DataEvents` es `unexpected`.
   */
  dataEvents: async (): Promise<DataEvents> => {
    const events = readDataEvents(await request<unknown>('GET', '/api/v2/datos/eventos'));
    if (events === null) {
      throw new ApiCallError({ code: 'unexpected' });
    }
    return events;
  },
  /**
   * El resumen de cada secuencia con datasets publicados (ADR-0032 §2), para la sección Datos, sin
   * el token CSRF, como la salud. Una respuesta sin la forma de `DataDatasetSummaries` es
   * `unexpected`.
   */
  dataDatasetSummaries: async (): Promise<DataDatasetSummaries> => {
    const summaries = readDatasetSummaries(await request<unknown>('GET', '/api/v3/datos/datasets'));
    if (summaries === null) {
      throw new ApiCallError({ code: 'unexpected' });
    }
    return summaries;
  },
  /**
   * La página `page` de 20 datasets de la secuencia `sequence` (ADR-0032 §2), sin el token CSRF,
   * como el resumen. La secuencia va codificada en la ruta. Una respuesta de otra secuencia o de otra
   * página es `unexpected`.
   */
  dataDatasetsPage: async (sequence: string, page: number): Promise<DataDatasetsPage> => {
    const read = readDatasetsPage(
      await request<unknown>(
        'GET',
        `/api/v3/datos/datasets/${encodeURIComponent(sequence)}?page=${String(page)}`,
      ),
      sequence,
      page,
    );
    if (read === null) {
      throw new ApiCallError({ code: 'unexpected' });
    }
    return read;
  },
  /**
   * Las versiones de estrategia de la cuenta (ADR-0022 §10), para el Laboratorio, sin el token CSRF,
   * como la salud. Una respuesta sin la forma de `StrategyVersions` es `unexpected`.
   */
  strategyVersions: async (): Promise<StrategyVersions> => {
    const versions = readStrategyVersions(await request<unknown>('GET', '/api/v2/estrategias'));
    if (versions === null) {
      throw new ApiCallError({ code: 'unexpected' });
    }
    return versions;
  },
  /**
   * Una versión de estrategia con su ciclo de vida (ADR-0022 §10), sin el token CSRF. El identificador
   * va codificado en la ruta (`:` es `%3A`), y la API lo decodifica. Una respuesta sin la forma de
   * `StrategyVersion`, o de otra versión, es `unexpected`.
   */
  strategyVersion: async (versionId: string): Promise<StrategyVersion> => {
    const version = readStrategyVersion(
      await request<unknown>('GET', `/api/v1/estrategias/${encodeURIComponent(versionId)}`),
      versionId,
    );
    if (version === null) {
      throw new ApiCallError({ code: 'unexpected' });
    }
    return version;
  },
  /**
   * El informe de evidencia de una versión y la decisión del propietario (ADR-0025 §11), sin el token
   * CSRF, como la versión. Una respuesta sin la forma de `StrategyEvidence`, o de otra versión, es
   * `unexpected`.
   */
  strategyEvidence: async (versionId: string): Promise<StrategyEvidence> => {
    const evidence = readStrategyEvidence(
      await request<unknown>('GET', `/api/v1/estrategias/${encodeURIComponent(versionId)}/informe`),
      versionId,
    );
    if (evidence === null) {
      throw new ApiCallError({ code: 'unexpected' });
    }
    return evidence;
  },
  /**
   * Aprueba o rechaza una versión (ADR-0025 §11), después de la confirmación del propietario: pide
   * el token CSRF de la sesión y lo manda con la decisión, porque cambia algo (ADR-0019 §2). Una
   * respuesta que no es esa decisión de esa versión es `unexpected`.
   */
  decideStrategy: async (
    versionId: string,
    decision: StrategyDecisionRequest,
  ): Promise<StrategyDecision> => {
    const { csrf_token: csrfToken } = await request<SessionInfo>('GET', '/api/v1/sesion');
    const decided = readStrategyDecision(
      await request<unknown>(
        'POST',
        `/api/v1/estrategias/${encodeURIComponent(versionId)}/decision`,
        { body: decision, csrfToken },
      ),
      versionId,
      decision.decision,
    );
    if (decided === null) {
      throw new ApiCallError({ code: 'unexpected' });
    }
    return decided;
  },
  /**
   * El registro del motor de señales de una versión (ADR-0026 §4), sin el token CSRF, como la
   * versión. Una respuesta sin la forma de `StrategyEngineLog`, o de otra versión, es `unexpected`.
   */
  strategyEngineLog: async (versionId: string): Promise<StrategyEngineLog> => {
    const log = readStrategyEngineLog(
      await request<unknown>(
        'GET',
        `/api/v1/estrategias/${encodeURIComponent(versionId)}/registro`,
      ),
      versionId,
    );
    if (log === null) {
      throw new ApiCallError({ code: 'unexpected' });
    }
    return log;
  },
  /**
   * Lo que liquidó en shadow una versión y su deriva (PR 7c de ADR-0026 §13), sin el token CSRF, como
   * la versión. Una respuesta sin la forma de `StrategyShadowReport`, o de otra versión, es
   * `unexpected`.
   */
  strategyShadowReport: async (versionId: string): Promise<StrategyShadowReport> => {
    const report = readStrategyShadowReport(
      await request<unknown>('GET', `/api/v1/estrategias/${encodeURIComponent(versionId)}/shadow`),
      versionId,
    );
    if (report === null) {
      throw new ApiCallError({ code: 'unexpected' });
    }
    return report;
  },
  /**
   * Pausa, reanuda o retira una versión de shadow (ADR-0026 §4), después de la confirmación del
   * propietario: pide el token CSRF de la sesión y lo manda con la acción, porque cambia algo
   * (ADR-0019 §2). Una respuesta que no es esa acción de esa versión es `unexpected`.
   */
  actOnStrategy: async (
    versionId: string,
    action: StrategyActionRequest,
  ): Promise<StrategyAction> => {
    const { csrf_token: csrfToken } = await request<SessionInfo>('GET', '/api/v1/sesion');
    const done = readStrategyAction(
      await request<unknown>(
        'POST',
        `/api/v1/estrategias/${encodeURIComponent(versionId)}/accion`,
        {
          body: action,
          csrfToken,
        },
      ),
      versionId,
      action.action,
    );
    if (done === null) {
      throw new ApiCallError({ code: 'unexpected' });
    }
    return done;
  },
  /**
   * El último estado del motor de señales con las versiones de la cuenta (ADR-0026 §6), sin el token
   * CSRF: la sección Señales lo vuelve a pedir cada 30 segundos. Otra forma es `unexpected`.
   */
  signalsEngine: async (): Promise<SignalsEngine> => {
    const engine = readSignalsEngine(await request<unknown>('GET', '/api/v1/senales/motor'));
    if (engine === null) {
      throw new ApiCallError({ code: 'unexpected' });
    }
    return engine;
  },
  /** Las señales de las versiones de la cuenta (ADR-0026 §6), sin el token CSRF, como el estado. */
  signals: async (): Promise<Signals> => {
    const signals = readSignals(await request<unknown>('GET', '/api/v1/senales'));
    if (signals === null) {
      throw new ApiCallError({ code: 'unexpected' });
    }
    return signals;
  },
  /** Los eventos del motor de señales para la Auditoría (ADR-0026 §4), sin el token CSRF. */
  signalsEngineEvents: async (): Promise<SignalsEngineEvents> => {
    const events = readSignalsEngineEvents(
      await request<unknown>('GET', '/api/v1/senales/eventos'),
    );
    if (events === null) {
      throw new ApiCallError({ code: 'unexpected' });
    }
    return events;
  },
  /**
   * Lo más nuevo del motor de investigación, su nota o su estado (ADR-0023 §10; ADR-0027 §6), para
   * el Laboratorio, sin el token CSRF, como la salud. Una respuesta sin la forma de `LaboratoryEngine` es `unexpected`.
   */
  laboratoryEngine: async (): Promise<LaboratoryEngine> => {
    const engine = readLaboratoryEngine(await request<unknown>('GET', '/api/v1/laboratorio/motor'));
    if (engine === null) {
      throw new ApiCallError({ code: 'unexpected' });
    }
    return engine;
  },
  /** Las búsquedas del motor de la cuenta (ADR-0023 §10), sin el token CSRF. */
  laboratorySearches: async (): Promise<LaboratorySearches> => {
    const searches = readLaboratorySearches(
      await request<unknown>('GET', '/api/v1/laboratorio/busquedas'),
    );
    if (searches === null) {
      throw new ApiCallError({ code: 'unexpected' });
    }
    return searches;
  },
  /**
   * Una búsqueda con su especificación y su resumen (ADR-0023 §10), sin el token CSRF. La identidad va
   * codificada en la ruta (`:` es `%3A`). Una respuesta de otra búsqueda es `unexpected`.
   */
  laboratorySearch: async (searchId: string): Promise<LaboratorySearch> => {
    const search = readLaboratorySearch(
      await request<unknown>(
        'GET',
        `/api/v1/laboratorio/busquedas/${encodeURIComponent(searchId)}`,
      ),
      searchId,
    );
    if (search === null) {
      throw new ApiCallError({ code: 'unexpected' });
    }
    return search;
  },
  /** Los informes semanales del motor, sin leerlos (ADR-0023 §10), sin el token CSRF. */
  laboratoryReports: async (): Promise<LaboratoryReports> => {
    const reports = readLaboratoryReports(
      await request<unknown>('GET', '/api/v1/laboratorio/informes'),
    );
    if (reports === null) {
      throw new ApiCallError({ code: 'unexpected' });
    }
    return reports;
  },
  /** Un informe semanal por su nombre (ADR-0023 §10), sin el token CSRF; otro es `unexpected`. */
  laboratoryReport: async (objectSha256: string): Promise<LaboratoryReport> => {
    const report = readLaboratoryReport(
      await request<unknown>(
        'GET',
        `/api/v1/laboratorio/informes/${encodeURIComponent(objectSha256)}`,
      ),
      objectSha256,
    );
    if (report === null) {
      throw new ApiCallError({ code: 'unexpected' });
    }
    return report;
  },
  /**
   * Una página de 10 repeticiones de una búsqueda (ADR-0032 §5), sin el token CSRF. La identidad va
   * codificada en la ruta. Una respuesta de otra búsqueda o de otra página es `unexpected`.
   */
  laboratorySearchBacktests: async (
    searchId: string,
    page: number,
  ): Promise<LaboratorySearchBacktests> => {
    const backtests = readLaboratorySearchBacktests(
      await request<unknown>(
        'GET',
        `/api/v1/laboratorio/busquedas/${encodeURIComponent(searchId)}/repeticiones?page=${String(page)}`,
      ),
      searchId,
      page,
    );
    if (backtests === null) {
      throw new ApiCallError({ code: 'unexpected' });
    }
    return backtests;
  },
  /**
   * La confirmación en ticks de una búsqueda, o `null` dentro si no tiene (ADR-0033 §3 y §4; PR 3d2
   * de su §9), sin el token CSRF. La identidad va codificada en la ruta. Una respuesta de otra
   * búsqueda es `unexpected`.
   */
  laboratorySearchConfirmation: async (searchId: string): Promise<LaboratorySearchConfirmation> => {
    const confirmation = readLaboratorySearchConfirmation(
      await request<unknown>(
        'GET',
        `/api/v1/laboratorio/busquedas/${encodeURIComponent(searchId)}/confirmacion`,
      ),
      searchId,
    );
    if (confirmation === null) {
      throw new ApiCallError({ code: 'unexpected' });
    }
    return confirmation;
  },
  /**
   * Una página de 10 repeticiones de la confirmación en ticks de una búsqueda (ADR-0033 §4; ADR-0032
   * §5), sin el token CSRF. Una respuesta de otra búsqueda o de otra página es `unexpected`.
   */
  laboratoryConfirmationBacktests: async (
    searchId: string,
    page: number,
  ): Promise<LaboratoryConfirmationBacktests> => {
    const backtests = readLaboratoryConfirmationBacktests(
      await request<unknown>(
        'GET',
        `/api/v1/laboratorio/busquedas/${encodeURIComponent(searchId)}/confirmacion/repeticiones?page=${String(page)}`,
      ),
      searchId,
      page,
    );
    if (backtests === null) {
      throw new ApiCallError({ code: 'unexpected' });
    }
    return backtests;
  },
  /**
   * Las 5 finalistas con menor caída de una búsqueda con resumen (ADR-0027 §6), sin el token CSRF.
   * La identidad va codificada en la ruta. Una respuesta de otra búsqueda es `unexpected`.
   */
  laboratorySearchFinalists: async (searchId: string): Promise<LaboratorySearchFinalists> => {
    const finalists = readLaboratorySearchFinalists(
      await request<unknown>(
        'GET',
        `/api/v1/laboratorio/busquedas/${encodeURIComponent(searchId)}/finalistas`,
      ),
      searchId,
    );
    if (finalists === null) {
      throw new ApiCallError({ code: 'unexpected' });
    }
    return finalists;
  },
  /**
   * Una repetición con su `BacktestSpec` y su resultado (ADR-0024 §10), sin el token CSRF. La
   * identidad va codificada en la ruta (`:` es `%3A`). Una respuesta de otra repetición es
   * `unexpected`.
   */
  laboratoryBacktest: async (backtestId: string): Promise<LaboratoryBacktest> => {
    const backtest = readLaboratoryBacktest(
      await request<unknown>(
        'GET',
        `/api/v1/laboratorio/backtests/${encodeURIComponent(backtestId)}`,
      ),
      backtestId,
    );
    if (backtest === null) {
      throw new ApiCallError({ code: 'unexpected' });
    }
    return backtest;
  },
  /** El catálogo de Deriv del log activo (ADR-0019 §8), sin el token CSRF, como la salud. */
  dataCatalog: async (): Promise<DataCatalog> => {
    const catalog = readDataCatalog(await request<unknown>('GET', '/api/v2/datos/catalogo'));
    if (catalog === null) {
      throw new ApiCallError({ code: 'unexpected' });
    }
    return catalog;
  },
} as const;

const PASSWORD_REASONS: Readonly<Record<PasswordRejectionReason, string>> = {
  too_short: 'La contraseña es demasiado corta: al menos 15 caracteres.',
  too_long: 'La contraseña es demasiado larga: como mucho 128 caracteres.',
  common_password: 'Esa contraseña es demasiado común. Elige otra.',
  context_words: 'La contraseña no puede ser una palabra del contexto, como tu usuario o «buoh».',
};

/** Texto fijo de cada fallo; los dos con datos variables (`rate_limited`, `password_rejected`) se tratan aparte. */
const FAILURE_MESSAGES: Readonly<
  Record<Exclude<FailureCode, 'rate_limited' | 'password_rejected'>, string>
> = {
  invalid_credentials: 'El usuario, la contraseña o el código no son correctos.',
  credential_disabled:
    'Tu credencial está deshabilitada por demasiados intentos fallidos. Restablécela con un enlace nuevo.',
  invalid_code: 'El código no corresponde a este enlace. Usa el de tu app para el código de abajo.',
  invalid_link:
    'El enlace no es válido: no existe, caducó, ya se usó o lo reemplazó uno más nuevo.',
  unauthenticated: 'Tu sesión no es válida. Vuelve a iniciar sesión.',
  not_ready: 'El servicio no está disponible ahora mismo. Inténtalo de nuevo en un momento.',
  postgres_unavailable:
    'El servicio no está disponible ahora mismo. Inténtalo de nuevo en un momento.',
  storage_unavailable:
    'El almacenamiento de los datos no responde ahora mismo. Inténtalo de nuevo en un momento.',
  csrf_rejected: 'Tu navegador bloqueó la petición. Recarga la página e inténtalo de nuevo.',
  invalid_request: 'Los datos no son válidos. Revísalos e inténtalo de nuevo.',
  not_found: 'Ocurrió un error inesperado. Inténtalo de nuevo.',
  internal: 'Ocurrió un error inesperado. Inténtalo de nuevo.',
  // Solo las rutas del motor de investigación, que la web no llama, dan estos seis (ADR-0023 §5;
  // ADR-0024 §10; ADR-0025 §5; ADR-0033 §3 y §4). Las del Laboratorio sobre el motor, que sí
  // llama, no los dan.
  search_rejected: 'Ocurrió un error inesperado. Inténtalo de nuevo.',
  limit_reached: 'Ocurrió un error inesperado. Inténtalo de nuevo.',
  summary_rejected: 'Ocurrió un error inesperado. Inténtalo de nuevo.',
  backtest_rejected: 'Ocurrió un error inesperado. Inténtalo de nuevo.',
  freeze_rejected: 'Ocurrió un error inesperado. Inténtalo de nuevo.',
  confirmation_rejected: 'Ocurrió un error inesperado. Inténtalo de nuevo.',
  // La aprobación y el rechazo de una versión (ADR-0025 §11), que llama la web desde el PR 7; con
  // su motivo, el texto de `DECISION_REASONS`.
  decision_rejected:
    'No se pudo aplicar la decisión: la versión ya se decidió, todavía no tiene su informe, no superó su criterio o ya hay 10 versiones en shadow.',
  // La pausa, la reanudación y la retirada de una versión de shadow (ADR-0026 §4), desde el PR 5
  // de su §13; con su motivo, el texto de `ACTION_REASONS`.
  action_rejected:
    'No se pudo aplicar la acción: la versión ya está retirada o en pausa, o el motor de señales no permite reanudarla ahora.',
  network: 'No se pudo conectar con el servicio. Revisa tu conexión e inténtalo de nuevo.',
  unexpected: 'Ocurrió un error inesperado. Inténtalo de nuevo.',
};

/** Un texto en español para un fallo, sin revelar nunca cuál de los datos de acceso falló. */
export function describeFailure(failure: ApiFailure): string {
  if (failure.code === 'rate_limited') {
    return failure.retryAfterSeconds === undefined
      ? 'Demasiados intentos. Espera un momento y vuelve a intentarlo.'
      : `Demasiados intentos. Espera ${String(failure.retryAfterSeconds)} s y vuelve a intentarlo.`;
  }
  if (failure.code === 'decision_rejected' && failure.decisionReason !== undefined) {
    return DECISION_REASONS[failure.decisionReason];
  }
  if (failure.code === 'action_rejected' && failure.actionReason !== undefined) {
    return ACTION_REASONS[failure.actionReason];
  }
  if (failure.code === 'password_rejected') {
    return failure.reason === undefined
      ? 'La contraseña no cumple la política.'
      : PASSWORD_REASONS[failure.reason];
  }
  // Un código fuera del contrato (una versión futura de la API) cae en el mensaje genérico, nunca
  // en un texto vacío.
  return (
    (FAILURE_MESSAGES as Record<string, string | undefined>)[failure.code] ??
    FAILURE_MESSAGES.unexpected
  );
}
