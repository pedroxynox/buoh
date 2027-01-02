import {
  accountPreferencesSchema,
  apiHealthSchema,
  auditEventsResponseSchema,
  dataCatalogSchema,
  dataChartQuerySchema,
  dataDatasetsPageParamsSchema,
  dataDatasetsPageQuerySchema,
  dataDatasetsPageSchema,
  dataChartSchema,
  dataDatasetSummariesSchema,
  dataEventsSchema,
  dataHealthSchema,
  emptyRequestSchema,
  laboratoryBacktestParamsSchema,
  laboratoryBacktestSchema,
  laboratorySearchBacktestsParamsSchema,
  laboratorySearchBacktestsQuerySchema,
  laboratorySearchBacktestsSchema,
  laboratoryConfirmationBacktestsSchema,
  laboratorySearchConfirmationSchema,
  laboratoryEngineSchema,
  laboratoryReportParamsSchema,
  laboratoryReportSchema,
  laboratoryReportsSchema,
  laboratorySearchFinalistsParamsSchema,
  laboratorySearchFinalistsSchema,
  laboratorySearchParamsSchema,
  laboratorySearchSchema,
  laboratorySearchesSchema,
  linkSecretRequestSchema,
  linkSecretSchema,
  linkUseRequestSchema,
  linkUseSchema,
  preferencesRequestSchema,
  researchBacktestRegistrationSchema,
  researchBacktestSchema,
  researchCandidateFreezeRegistrationSchema,
  researchCandidateFreezeSchema,
  researchConfirmationFamilySchema,
  researchConfirmationParamsSchema,
  researchConfirmationRegistrationSchema,
  researchConfirmationSpecSchema,
  researchConfirmationSummaryRegistrationSchema,
  researchConfirmationSummarySchema,
  researchDatasetCoverageSchema,
  researchDatasetQuerySchema,
  researchDatasetSelectionSchema,
  researchDatasetsSchema,
  researchFamilyParamsSchema,
  researchFamilyStatsSchema,
  researchSearchParamsSchema,
  researchSearchRegistrationSchema,
  researchSearchSchema,
  researchSearchSpecSchema,
  researchSearchSummaryRegistrationSchema,
  researchSearchSummarySchema,
  sessionInfoSchema,
  sessionLoginRequestSchema,
  sessionsClosedResultSchema,
  signalsEngineEventsSchema,
  signalsEngineSchema,
  signalsSchema,
  strategyActionRequestSchema,
  strategyActionSchema,
  strategyDecisionRequestSchema,
  strategyDecisionSchema,
  strategyEngineLogSchema,
  strategyEvidenceSchema,
  strategyShadowReportSchema,
  strategyVersionParamsSchema,
  strategyVersionSchema,
  strategyVersionsSchema,
  type DataChartQuery,
  type DataDatasetsPageParams,
  type DataDatasetsPageQuery,
  type LaboratoryBacktestParams,
  type LaboratorySearchBacktestsParams,
  type LaboratorySearchBacktestsQuery,
  type LaboratoryReportParams,
  type LaboratorySearchFinalistsParams,
  type LaboratorySearchParams,
  type PreferencesRequest,
  type ResearchBacktest,
  type ResearchCandidateFreeze,
  type ResearchDatasetQuery,
  type ResearchSearchParams,
  type ResearchSearchSpec,
  type ResearchConfirmationParams,
  type ResearchConfirmationSpec,
  type ResearchConfirmationSummary,
  type ResearchSearchSummary,
  type LinkSecretRequest,
  type LinkUseRequest,
  type SessionLoginRequest,
  type StrategyActionRequest,
  type StrategyDecisionRequest,
  type StrategyVersionParams,
} from '@buoh/contracts';
import type { FastifyRequest } from 'fastify';
import { isIP } from 'node:net';
import { z, type ZodType } from 'zod';

import {
  LinkError,
  LoginError,
  PasswordRejectedError,
  RateLimitedError,
} from './accounts/errors.js';
import type { PreferenceService } from './accounts/preferences.js';
import type { LinkService } from './accounts/service.js';
import {
  SESSION_MAX_MS,
  type AuthenticatedSession,
  type SessionService,
} from './accounts/sessions.js';
import type { RateLimiter } from './accounts/limits.js';
import { PasswordHasherBusyError } from './auth/password-hash.js';
import { buildSessionCookie, clearSessionCookie, readSessionCookie } from './auth/session-token.js';
import type { MarketDataReader } from './data/market.js';
import type { DataReader } from './data/reader.js';
import {
  ApiRequestError,
  CSRF_REJECTED_FAILURE,
  NOT_FOUND_FAILURE,
  NOT_READY_FAILURE,
} from './errors.js';
import type { Readiness } from './readiness.js';
import { ResearchBacktestRejectedError } from './research/backtests.js';
import { ResearchConfirmationRejectedError } from './research/confirmations.js';
import { ResearchSearchRejectedError } from './research/datasets.js';
import { ResearchFreezeRejectedError } from './research/freezes.js';
import type { ResearchLaboratory } from './research/laboratory.js';
import type { ResearchService } from './research/service.js';
import { ResearchSummaryRejectedError } from './research/summaries.js';
import type { SignalsReader } from './signals/reader.js';
import { EngineStatusUnreadableError, StrategyActionRejectedError } from './strategies/actions.js';
import { StrategyDecisionRejectedError } from './strategies/decision.js';
import type { StrategyRegistry } from './strategies/registry.js';

/**
 * Lo que devuelve el manejador de una ruta: el estado, el cuerpo, que validará su esquema, y una
 * cabecera `Set-Cookie` opcional (el inicio y el cierre de sesión). El cuerpo es un objeto o una
 * lista. Cualquier otro (un texto, un `Buffer`, un *stream* o ninguno) es `internal`, porque Fastify
 * lo enviaría sin pasar por el serializador.
 */
export interface ApiRouteResult {
  readonly status: number;
  readonly body: unknown;
  /** El valor de una cabecera `Set-Cookie`, si la respuesta pone o borra la cookie de la sesión. */
  readonly setCookie?: string;
}

interface ApiRouteSpecBase {
  readonly url: string;
  readonly operationId: string;
  readonly summary: string;
  /** El esquema de la consulta. `NO_QUERY` si la ruta no admite parámetros de consulta. */
  readonly querystring: ZodType;
  /** El esquema de los parámetros de la ruta (`:id` en `url`), si los tiene. */
  readonly params?: ZodType;
  /**
   * `research`: una ruta del motor de investigación (ADR-0023 §5), con su credencial en
   * `Authorization: Bearer` y no con la cookie de la sesión. No pasa las comprobaciones contra CSRF,
   * porque un navegador nunca envía ese token por su cuenta, y rechaza cualquier petición con
   * `Origin`, que solo pone un navegador. Sin el campo, la ruta es de la web.
   */
  readonly auth?: 'research';
  /** El límite del cuerpo en bytes, si es menor que el de 1 MiB de Fastify. */
  readonly bodyLimit?: number;
  /** El esquema de cada respuesta correcta, por estado. Los errores son siempre `ApiError`. */
  readonly responses: Readonly<Record<number, ZodType>>;
  /**
   * Los estados de error propios de la ruta, con su descripción para el OpenAPI, además de los de
   * todas: 400 y 500. Una descripción aquí sustituye a la de todas.
   */
  readonly errors?: Readonly<Record<number, string>>;
}

/**
 * Una ruta de la API, sin su manejador. Fastify registra la tabla y el OpenAPI sale de ella
 * (ADR-0019 §6), así que una ruta no puede existir sin su contrato. Una ruta que cambia algo (`POST`
 * o `DELETE`) lleva el esquema de su cuerpo y pasa las dos primeras comprobaciones contra CSRF antes
 * de leerlo (`csrf.ts`); si tiene sesión, el manejador exige además el token CSRF.
 */
export type ApiRouteSpec =
  | (ApiRouteSpecBase & { readonly method: 'GET'; readonly body?: undefined })
  | (ApiRouteSpecBase & { readonly method: 'POST' | 'DELETE'; readonly body: ZodType });

/** Una ruta de la API con su manejador. */
export type ApiRoute = ApiRouteSpec & {
  /**
   * Comprueba la credencial antes de leer el cuerpo (el gancho `onRequest` de la ruta), como las
   * rutas del motor; lanza `ApiRequestError` si no vale.
   */
  readonly authenticate?: (request: FastifyRequest) => Promise<void>;
  readonly handler: (request: FastifyRequest) => ApiRouteResult | Promise<ApiRouteResult>;
};

/** Una consulta vacía: cualquier parámetro de consulta es `invalid_request`. */
export const NO_QUERY = z.strictObject({});

/** Fastify rechaza un cuerpo de más de su límite, 1 MiB, antes de validarlo. */
const BODY_TOO_LARGE = 'El cuerpo pasa del límite de 1 MiB (invalid_request).';
const NOT_READY =
  'Faltan las migraciones de la API (not_ready), o PostgreSQL no responde (postgres_unavailable).';
const CSRF =
  'La petición no llega de la propia web: Origin, Sec-Fetch-Site o Content-Type (csrf_rejected).';
const UNAUTHENTICATED = 'La petición necesita una sesión y no la trae o no vale (unauthenticated).';
const RATE_LIMITED = 'Hay que esperar, con los segundos que faltan (rate_limited).';

const SALUD = {
  method: 'GET',
  url: '/api/salud',
  operationId: 'getSalud',
  summary:
    'El proceso de la API responde y tiene sus migraciones (la ruta de salud de Render, ADR-0019 §7).',
  querystring: NO_QUERY,
  responses: { 200: apiHealthSchema },
  errors: { 503: 'Faltan las migraciones de la API (not_ready).' },
} as const satisfies ApiRouteSpec;

const ENLACE_SECRETO = {
  method: 'POST',
  url: '/api/v1/enlace/secreto',
  operationId: 'postEnlaceSecreto',
  summary:
    'Un secreto TOTP nuevo para un enlace de alta o de restablecimiento; el anterior deja de valer (ADR-0019 §3).',
  querystring: NO_QUERY,
  body: linkSecretRequestSchema,
  responses: { 200: linkSecretSchema },
  errors: {
    400: 'La petición no cumple su contrato (invalid_request), o el enlace no existe, venció, ya se usó o lo anuló otro (invalid_link).',
    403: CSRF,
    413: BODY_TOO_LARGE,
    429: RATE_LIMITED,
    503: NOT_READY,
  },
} as const satisfies ApiRouteSpec;

const ENLACE = {
  method: 'POST',
  url: '/api/v1/enlace',
  operationId: 'postEnlace',
  summary:
    'Usa un enlace con la contraseña nueva y un código de su último secreto TOTP: da de alta la cuenta o restablece su credencial (ADR-0019 §3).',
  querystring: NO_QUERY,
  body: linkUseRequestSchema,
  responses: { 200: linkUseSchema },
  errors: {
    400: 'La petición no cumple su contrato (invalid_request), el enlace no vale (invalid_link) o el código no corresponde a su último secreto TOTP (invalid_code).',
    403: CSRF,
    413: BODY_TOO_LARGE,
    422: 'La contraseña nueva no cumple la política, con su motivo (password_rejected).',
    429: RATE_LIMITED,
    503: NOT_READY,
  },
} as const satisfies ApiRouteSpec;

const SESION = {
  method: 'POST',
  url: '/api/v1/sesion',
  operationId: 'postSesion',
  summary:
    'Inicia sesión con el nombre, la contraseña y un código de 6 cifras; pone la cookie de la sesión y devuelve su token CSRF (ADR-0019 §1 y §2).',
  querystring: NO_QUERY,
  body: sessionLoginRequestSchema,
  responses: { 201: sessionInfoSchema },
  errors: {
    400: 'La petición no cumple su contrato (invalid_request).',
    401: 'El nombre, la contraseña o el código no valen (invalid_credentials).',
    403: `${CSRF} O la credencial está deshabilitada por sus 100 fallos (credential_disabled).`,
    413: BODY_TOO_LARGE,
    429: RATE_LIMITED,
    503: NOT_READY,
  },
} as const satisfies ApiRouteSpec;

const SESION_INFO = {
  method: 'GET',
  url: '/api/v1/sesion',
  operationId: 'getSesion',
  summary:
    'El token CSRF de la sesión actual, que la web recupera al abrir cada página (ADR-0019 §2).',
  querystring: NO_QUERY,
  responses: { 200: sessionInfoSchema },
  errors: { 401: UNAUTHENTICATED, 503: NOT_READY },
} as const satisfies ApiRouteSpec;

const SESION_CIERRE = {
  method: 'DELETE',
  url: '/api/v1/sesion',
  operationId: 'deleteSesion',
  summary: 'Cierra la sesión actual y borra su cookie (ADR-0019 §2).',
  querystring: NO_QUERY,
  body: emptyRequestSchema,
  responses: { 200: sessionsClosedResultSchema },
  errors: { 401: UNAUTHENTICATED, 403: CSRF, 413: BODY_TOO_LARGE, 503: NOT_READY },
} as const satisfies ApiRouteSpec;

const SESIONES_CIERRE = {
  method: 'DELETE',
  url: '/api/v1/sesiones',
  operationId: 'deleteSesiones',
  summary: 'Cierra las demás sesiones de la cuenta, menos la actual (ADR-0019 §2).',
  querystring: NO_QUERY,
  body: emptyRequestSchema,
  responses: { 200: sessionsClosedResultSchema },
  errors: { 401: UNAUTHENTICATED, 403: CSRF, 413: BODY_TOO_LARGE, 503: NOT_READY },
} as const satisfies ApiRouteSpec;

const PREFERENCIAS = {
  method: 'GET',
  url: '/api/v1/preferencias',
  operationId: 'getPreferencias',
  summary:
    'Las preferencias de la cuenta de la sesión: en la Fase 2, el tema de la web (ADR-0019 §7).',
  querystring: NO_QUERY,
  responses: { 200: accountPreferencesSchema },
  errors: { 401: UNAUTHENTICATED, 503: NOT_READY },
} as const satisfies ApiRouteSpec;

const PREFERENCIAS_CAMBIO = {
  method: 'POST',
  url: '/api/v1/preferencias',
  operationId: 'postPreferencias',
  summary: 'Guarda el tema de la web para la cuenta de la sesión (ADR-0019 §7).',
  querystring: NO_QUERY,
  body: preferencesRequestSchema,
  responses: { 200: accountPreferencesSchema },
  errors: { 401: UNAUTHENTICATED, 403: CSRF, 413: BODY_TOO_LARGE, 503: NOT_READY },
} as const satisfies ApiRouteSpec;

const AUDITORIA = {
  method: 'GET',
  url: '/api/v1/auditoria',
  operationId: 'getAuditoria',
  summary: 'Las entradas de auditoría de la cuenta, de la más nueva a la más vieja (ADR-0019 §5).',
  querystring: NO_QUERY,
  responses: { 200: auditEventsResponseSchema },
  errors: { 401: UNAUTHENTICATED, 503: NOT_READY },
} as const satisfies ApiRouteSpec;

const DATOS_SALUD = {
  method: 'GET',
  url: '/api/v1/datos/salud',
  operationId: 'getDatosSalud',
  summary:
    'La salud de los datos: el log activo y la última observación que guardó buoh-operaciones en él, con su hora (ADR-0019 §8).',
  querystring: NO_QUERY,
  responses: { 200: dataHealthSchema },
  errors: {
    401: UNAUTHENTICATED,
    503: 'Faltan las migraciones de la API o la credencial de lectura de los datos (not_ready), o PostgreSQL no responde (postgres_unavailable).',
  },
} as const satisfies ApiRouteSpec;

const DATOS_EVENTOS = {
  method: 'GET',
  url: '/api/v2/datos/eventos',
  operationId: 'getDatosEventos',
  summary:
    'Los eventos de datos más recientes de los logs que no han vencido, agrupados por secuencia: versiones del catálogo, publicaciones, incidencias y condiciones, del más nuevo al más viejo (ADR-0019 §5 y §8; ADR-0021 §5).',
  querystring: NO_QUERY,
  responses: { 200: dataEventsSchema },
  errors: {
    401: UNAUTHENTICATED,
    503: 'Faltan las migraciones de la API o la credencial de lectura de los datos (not_ready), o PostgreSQL no responde (postgres_unavailable).',
  },
} as const satisfies ApiRouteSpec;

const DATOS_DATASETS = {
  method: 'GET',
  url: '/api/v3/datos/datasets',
  operationId: 'getDatosDatasets',
  querystring: NO_QUERY,
  summary:
    'El resumen de cada secuencia con datasets publicados, sin los datasets: cuántos tiene, cuándo se publicó el último, cuántos pasaron la verificación en los dos modos, cuántos fallaron alguno, cuántos quedan y cuántos tienen incidencias, leído de buoh_datasets (ADR-0032 §2).',
  responses: { 200: dataDatasetSummariesSchema },
  errors: {
    401: UNAUTHENTICATED,
    503: 'Faltan las migraciones de la API o la credencial de lectura de los datos (not_ready), o PostgreSQL no responde (postgres_unavailable).',
  },
} as const satisfies ApiRouteSpec;

const DATOS_DATASETS_SECUENCIA = {
  method: 'GET',
  url: '/api/v3/datos/datasets/:sequence',
  operationId: 'getDatosDatasetsSecuencia',
  summary:
    'Una página de 20 datasets publicados de una secuencia, del más nuevo al más viejo por published_at_utc y, a igual hora, por publication_id, con su período, sus conteos, cómo terminaron, sus incidencias y la última verificación de cada modo, y con su número, cuántas páginas hay y cuántos datasets tiene la secuencia; vacía después de la última (ADR-0032 §2).',
  querystring: dataDatasetsPageQuerySchema,
  params: dataDatasetsPageParamsSchema,
  responses: { 200: dataDatasetsPageSchema },
  errors: {
    400: 'La petición no cumple su contrato: la secuencia no es de 1 a 64 letras, cifras o guiones bajos, o la página no es un número de 1 a 99999 (invalid_request).',
    401: UNAUTHENTICATED,
    404: 'La secuencia no tiene datasets publicados de Deriv en este entorno (not_found).',
    503: 'Faltan las migraciones de la API o la credencial de lectura de los datos (not_ready), o PostgreSQL no responde (postgres_unavailable).',
  },
} as const satisfies ApiRouteSpec;

const ESTRATEGIAS = {
  method: 'GET',
  url: '/api/v2/estrategias',
  operationId: 'getEstrategias',
  summary:
    'Las versiones de estrategia de la cuenta de la sesión, de la más nueva a la más vieja, cada una con su definición, su último estado y si es de demostración, o, en una de shadow, si lo es la congelada de la que viene (ADR-0022 §10; ADR-0025 §11).',
  querystring: NO_QUERY,
  responses: { 200: strategyVersionsSchema },
  errors: { 401: UNAUTHENTICATED, 503: NOT_READY },
} as const satisfies ApiRouteSpec;

const ESTRATEGIA = {
  method: 'GET',
  url: '/api/v1/estrategias/:id',
  operationId: 'getEstrategia',
  summary:
    'Una versión de estrategia de la cuenta de la sesión, con su definición y los eventos de su ciclo de vida, del más nuevo al más viejo (ADR-0022 §10).',
  querystring: NO_QUERY,
  params: strategyVersionParamsSchema,
  responses: { 200: strategyVersionSchema },
  errors: {
    400: 'La petición no cumple su contrato: el identificador no es sha256: y 64 cifras hexadecimales (invalid_request).',
    401: UNAUTHENTICATED,
    404: 'La cuenta de la sesión no tiene esa versión (not_found).',
    503: NOT_READY,
  },
} as const satisfies ApiRouteSpec;

const ESTRATEGIA_INFORME = {
  method: 'GET',
  url: '/api/v1/estrategias/:id/informe',
  operationId: 'getEstrategiaInforme',
  summary:
    'El informe de evidencia de una versión de estrategia de la cuenta de la sesión, con su identidad y la hora en que terminó su prueba fuera de muestra (null si todavía no lo tiene), y la decisión del propietario sobre ella (null si todavía no la tomó) (ADR-0025 §11).',
  querystring: NO_QUERY,
  params: strategyVersionParamsSchema,
  responses: { 200: strategyEvidenceSchema },
  errors: {
    400: 'La petición no cumple su contrato: el identificador no es sha256: y 64 cifras hexadecimales (invalid_request).',
    401: UNAUTHENTICATED,
    404: 'La cuenta de la sesión no tiene esa versión (not_found).',
    503: NOT_READY,
  },
} as const satisfies ApiRouteSpec;

const ESTRATEGIA_DECISION = {
  method: 'POST',
  url: '/api/v1/estrategias/:id/decision',
  operationId: 'postEstrategiaDecision',
  summary:
    'Aprueba o rechaza una versión congelada de la cuenta de la sesión con su informe de evidencia, tras la confirmación del propietario: aprobar crea su versión de shadow, en active, y rechazar la retira, con el motivo, cada una con su entrada de auditoría (ADR-0025 §11; ADR-0022 §10).',
  querystring: NO_QUERY,
  params: strategyVersionParamsSchema,
  body: strategyDecisionRequestSchema,
  responses: { 200: strategyDecisionSchema },
  errors: {
    400: 'La petición no cumple su contrato: el identificador no es sha256: y 64 cifras hexadecimales, o el cuerpo no es un StrategyDecisionRequest válido, como un rechazo sin motivo (invalid_request).',
    401: UNAUTHENTICATED,
    403: CSRF,
    404: 'La cuenta de la sesión no tiene esa versión (not_found).',
    413: BODY_TOO_LARGE,
    422: 'La API no aplica la decisión, con su motivo (decision_rejected): la versión ya se decidió, todavía no tiene su informe, no superó su criterio de promoción ni es de demostración, o ya hay 10 versiones en shadow.',
    503: NOT_READY,
  },
} as const satisfies ApiRouteSpec;

const ESTRATEGIA_REGISTRO = {
  method: 'GET',
  url: '/api/v1/estrategias/:id/registro',
  operationId: 'getEstrategiaRegistro',
  summary:
    'El registro del motor de señales de una versión de estrategia de la cuenta de la sesión, sin las entradas del paso del tiempo ni los registros de los lotes, de la fila más nueva a la más vieja, 200 como mucho, leído de buoh_senales con buoh_api_lectura; vacío si el motor todavía no la sigue (ADR-0026 §4 y §6).',
  querystring: NO_QUERY,
  params: strategyVersionParamsSchema,
  responses: { 200: strategyEngineLogSchema },
  errors: {
    400: 'La petición no cumple su contrato: el identificador no es sha256: y 64 cifras hexadecimales (invalid_request).',
    401: UNAUTHENTICATED,
    404: 'La cuenta de la sesión no tiene esa versión (not_found).',
    503: 'Faltan las migraciones de la API o la credencial de lectura de los datos (not_ready), o PostgreSQL no responde (postgres_unavailable).',
  },
} as const satisfies ApiRouteSpec;

const ESTRATEGIA_SHADOW = {
  method: 'GET',
  url: '/api/v1/estrategias/:id/shadow',
  operationId: 'getEstrategiaShadow',
  summary:
    'Lo que liquidó en shadow una versión de la cuenta de la sesión, de su activación a las 00:00 UTC del día de la última fila de su cadena, con las métricas del backtest que se pueden medir en shadow, leído de buoh_senales con buoh_api_lectura (null hasta que el motor pasa las primeras 00:00 UTC desde su activación), y su deriva: su base, su última prueba diaria y cuántas veces la pausó (F2-POSITION-001; ADR-0026 §7).',
  querystring: NO_QUERY,
  params: strategyVersionParamsSchema,
  responses: { 200: strategyShadowReportSchema },
  errors: {
    400: 'La petición no cumple su contrato: el identificador no es sha256: y 64 cifras hexadecimales (invalid_request).',
    401: UNAUTHENTICATED,
    404: 'La cuenta de la sesión no tiene esa versión en shadow (not_found).',
    503: 'Faltan las migraciones de la API o la credencial de lectura de los datos (not_ready), o PostgreSQL no responde (postgres_unavailable).',
  },
} as const satisfies ApiRouteSpec;

const ESTRATEGIA_ACCION = {
  method: 'POST',
  url: '/api/v1/estrategias/:id/accion',
  operationId: 'postEstrategiaAccion',
  summary:
    'Pausa, reanuda o retira una versión en shadow de la cuenta de la sesión, tras la confirmación del propietario, con su texto, que reanudar y retirar exigen, un evento de su ciclo de vida y su entrada de auditoría; el motor de señales la aplica al leer el registro. Reanudar pide el último estado del motor, de los últimos 3 minutos, con la versión (ADR-0026 §4; ADR-0022 §10).',
  querystring: NO_QUERY,
  params: strategyVersionParamsSchema,
  body: strategyActionRequestSchema,
  responses: { 200: strategyActionSchema },
  errors: {
    400: 'La petición no cumple su contrato: el identificador no es sha256: y 64 cifras hexadecimales, o el cuerpo no es un StrategyActionRequest válido, como una reanudación sin texto (invalid_request).',
    401: UNAUTHENTICATED,
    403: CSRF,
    404: 'La cuenta de la sesión no tiene esa versión (not_found).',
    413: BODY_TOO_LARGE,
    422: 'La API no aplica la acción, con su motivo (action_rejected): la versión no está en shadow o ya está retirada, ya está pausada, el motor de señales no dio su estado con ella en los últimos 3 minutos, un incidente de integridad sigue sin volver a pasar o el motor registró uno desde el principio del minuto de ese estado, o el motor no la tiene detenida por una causa que vuelve solo a mano.',
    503: 'Faltan las migraciones de la API o, para reanudar, la credencial de lectura de los datos (not_ready), o PostgreSQL no responde (postgres_unavailable).',
  },
} as const satisfies ApiRouteSpec;

const SIGNALS_NOT_READY =
  'Faltan las migraciones de la API o la credencial de lectura de los datos (not_ready), o PostgreSQL no responde (postgres_unavailable).';

const SENALES_MOTOR = {
  method: 'GET',
  url: '/api/v1/senales/motor',
  operationId: 'getSenalesMotor',
  summary:
    'El último estado del motor de señales, el de un minuto que guardó al terminar, con solo las versiones de la cuenta de la sesión (null si todavía no guardó ninguno), y la hora de la lectura, leído de buoh_senales con buoh_api_lectura (ADR-0026 §6; F2-SHADOW-001).',
  querystring: NO_QUERY,
  responses: { 200: signalsEngineSchema },
  errors: { 401: UNAUTHENTICATED, 503: SIGNALS_NOT_READY },
} as const satisfies ApiRouteSpec;

const SENALES = {
  method: 'GET',
  url: '/api/v1/senales',
  operationId: 'getSenales',
  summary:
    'Las señales de las versiones en shadow de la cuenta de la sesión, emitidas y omitidas, de la más nueva a la más vieja, 100 como mucho, con la hora de la lectura, leídas de buoh_senales con buoh_api_lectura (ADR-0026 §6; F2-SIGNAL-001). Una señal no es una orden.',
  querystring: NO_QUERY,
  responses: { 200: signalsSchema },
  errors: { 401: UNAUTHENTICATED, 503: SIGNALS_NOT_READY },
} as const satisfies ApiRouteSpec;

const SENALES_EVENTOS = {
  method: 'GET',
  url: '/api/v1/senales/eventos',
  operationId: 'getSenalesEventos',
  summary:
    'Las activaciones, las detenciones, las vueltas, los incidentes de integridad, las faltas y las retiradas que registró el motor de señales para las versiones de la cuenta de la sesión, del más nuevo al más viejo, 200 como mucho, leídos de buoh_senales con buoh_api_lectura, para la Auditoría (ADR-0026 §4; F2-AUDIT-001).',
  querystring: NO_QUERY,
  responses: { 200: signalsEngineEventsSchema },
  errors: { 401: UNAUTHENTICATED, 503: SIGNALS_NOT_READY },
} as const satisfies ApiRouteSpec;

const LABORATORY_R2_NOT_READY =
  'Faltan las migraciones de la API o el token api-investigacion de R2 (not_ready), o no responden PostgreSQL (postgres_unavailable) o R2 (storage_unavailable).';

const LABORATORIO_MOTOR = {
  method: 'GET',
  url: '/api/v1/laboratorio/motor',
  operationId: 'getLaboratorioMotor',
  summary:
    'Lo más nuevo del motor de investigación en buoh-investigacion, por la hora en que lo guardó R2: la nota de cada minuto de estado/notas/ o, si no hay o tiene más de 5 minutos y es más nuevo, el estado de cada hora de estado/estados/, validado con su contrato y su nombre, y los datos que puede usar el motor de buoh_datasets, con sus tramos verificados (null si su lectura falla), para la cuenta que tuvo la credencial del motor (ADR-0023 §10; ADR-0027 §6).',
  querystring: NO_QUERY,
  responses: { 200: laboratoryEngineSchema },
  errors: { 401: UNAUTHENTICATED, 503: LABORATORY_R2_NOT_READY },
} as const satisfies ApiRouteSpec;

const LABORATORIO_BUSQUEDAS = {
  method: 'GET',
  url: '/api/v1/laboratorio/busquedas',
  operationId: 'getLaboratorioBusquedas',
  summary:
    'Las búsquedas que registró la credencial del motor de la cuenta de la sesión, de la más nueva a la más vieja, con su mercado, sus ventanas y lo esencial de su resumen (ADR-0023 §10).',
  querystring: NO_QUERY,
  responses: { 200: laboratorySearchesSchema },
  errors: { 401: UNAUTHENTICATED, 503: NOT_READY },
} as const satisfies ApiRouteSpec;

const LABORATORIO_BUSQUEDA = {
  method: 'GET',
  url: '/api/v1/laboratorio/busquedas/:id',
  operationId: 'getLaboratorioBusqueda',
  summary:
    'Una búsqueda de la cuenta de la sesión, con su especificación registrada y su resumen, si lo tiene (ADR-0023 §10).',
  querystring: NO_QUERY,
  params: laboratorySearchParamsSchema,
  responses: { 200: laboratorySearchSchema },
  errors: {
    400: 'La petición no cumple su contrato: el identificador no es sha256: y 64 cifras hexadecimales (invalid_request).',
    401: UNAUTHENTICATED,
    404: 'La cuenta de la sesión no tiene esa búsqueda (not_found).',
    503: NOT_READY,
  },
} as const satisfies ApiRouteSpec;

const LABORATORIO_FINALISTAS = {
  method: 'GET',
  url: '/api/v1/laboratorio/busquedas/:id/finalistas',
  operationId: 'getLaboratorioBusquedaFinalistas',
  summary:
    'Las 5 finalistas con menor caída de una búsqueda de la cuenta de la sesión con resumen: cuántas entran por su repetición sobre validación, sin variante, terminada, que coincide con el motor y con al menos 30 operaciones, cuántas quedan fuera por cada motivo, y las 5 primeras con su repetición, su BacktestResult, su BacktestSpec y su definición de permanente/ de buoh-investigacion, validados con su contrato y su nombre. Sus cifras son de la repetición en el VPS: no son evidencia (ADR-0027 §6).',
  querystring: NO_QUERY,
  params: laboratorySearchFinalistsParamsSchema,
  responses: { 200: laboratorySearchFinalistsSchema },
  errors: {
    400: 'La petición no cumple su contrato: el identificador no es sha256: y 64 cifras hexadecimales (invalid_request).',
    401: UNAUTHENTICATED,
    404: 'La cuenta de la sesión no tiene esa búsqueda, o la búsqueda no tiene su resumen (not_found).',
    503: LABORATORY_R2_NOT_READY,
  },
} as const satisfies ApiRouteSpec;

const LABORATORIO_INFORMES = {
  method: 'GET',
  url: '/api/v1/laboratorio/informes',
  operationId: 'getLaboratorioInformes',
  summary:
    'Los informes semanales del motor en permanente/informes/ de buoh-investigacion, por su nombre y la hora en que los guardó R2, del más nuevo al más viejo, sin leerlos, para la cuenta que tuvo la credencial del motor (ADR-0023 §10).',
  querystring: NO_QUERY,
  responses: { 200: laboratoryReportsSchema },
  errors: { 401: UNAUTHENTICATED, 503: LABORATORY_R2_NOT_READY },
} as const satisfies ApiRouteSpec;

const LABORATORIO_INFORME = {
  method: 'GET',
  url: '/api/v1/laboratorio/informes/:id',
  operationId: 'getLaboratorioInforme',
  summary:
    'Un informe semanal del motor por su nombre, validado con su contrato y su nombre, para la cuenta que tuvo la credencial del motor (ADR-0023 §10).',
  querystring: NO_QUERY,
  params: laboratoryReportParamsSchema,
  responses: { 200: laboratoryReportSchema },
  errors: {
    400: 'La petición no cumple su contrato: el nombre no son 64 cifras hexadecimales (invalid_request).',
    401: UNAUTHENTICATED,
    404: 'No hay un informe con ese nombre, o la cuenta de la sesión nunca tuvo la credencial del motor (not_found).',
    503: LABORATORY_R2_NOT_READY,
  },
} as const satisfies ApiRouteSpec;

const LABORATORIO_REPETICIONES = {
  method: 'GET',
  url: '/api/v1/laboratorio/busquedas/:id/repeticiones',
  operationId: 'getLaboratorioBusquedaRepeticiones',
  summary:
    'Una página de 10 repeticiones de una búsqueda de la cuenta de la sesión, de la más nueva a la más vieja, con su número, cuántas páginas hay y cuántas tiene, sin leer permanente/ (ADR-0032 §5).',
  querystring: laboratorySearchBacktestsQuerySchema,
  params: laboratorySearchBacktestsParamsSchema,
  responses: { 200: laboratorySearchBacktestsSchema },
  errors: {
    400: 'La petición no cumple su contrato: el identificador no es sha256: y 64 cifras hexadecimales, o la página no es un número de 1 a 99999 (invalid_request).',
    401: UNAUTHENTICATED,
    404: 'La cuenta de la sesión no tiene esa búsqueda (not_found).',
    503: NOT_READY,
  },
} as const satisfies ApiRouteSpec;

const LABORATORIO_CONFIRMACION = {
  method: 'GET',
  url: '/api/v1/laboratorio/busquedas/:id/confirmacion',
  operationId: 'getLaboratorioBusquedaConfirmacion',
  summary:
    'La confirmación en ticks de una búsqueda del oro en velas de la cuenta de la sesión, o null si no tiene, con su especificación y su resumen con sus filas, como los registró la API, sin leer permanente/ (ADR-0033 §3 y §4).',
  querystring: NO_QUERY,
  params: laboratorySearchParamsSchema,
  responses: { 200: laboratorySearchConfirmationSchema },
  errors: {
    400: 'La petición no cumple su contrato: el identificador no es sha256: y 64 cifras hexadecimales (invalid_request).',
    401: UNAUTHENTICATED,
    404: 'La cuenta de la sesión no tiene esa búsqueda (not_found).',
    503: NOT_READY,
  },
} as const satisfies ApiRouteSpec;

const LABORATORIO_CONFIRMACION_REPETICIONES = {
  method: 'GET',
  url: '/api/v1/laboratorio/busquedas/:id/confirmacion/repeticiones',
  operationId: 'getLaboratorioConfirmacionRepeticiones',
  summary:
    'Una página de 10 repeticiones de la confirmación en ticks de una búsqueda de la cuenta de la sesión, de la más nueva a la más vieja, con su número, cuántas páginas hay y cuántas tiene, sin leer permanente/; vacía, con confirmation_id null, si la búsqueda no tiene confirmación (ADR-0033 §4; ADR-0032 §5).',
  querystring: laboratorySearchBacktestsQuerySchema,
  params: laboratorySearchBacktestsParamsSchema,
  responses: { 200: laboratoryConfirmationBacktestsSchema },
  errors: {
    400: 'La petición no cumple su contrato: el identificador no es sha256: y 64 cifras hexadecimales, o la página no es un número de 1 a 99999 (invalid_request).',
    401: UNAUTHENTICATED,
    404: 'La cuenta de la sesión no tiene esa búsqueda (not_found).',
    503: NOT_READY,
  },
} as const satisfies ApiRouteSpec;

const LABORATORIO_BACKTEST = {
  method: 'GET',
  url: '/api/v1/laboratorio/backtests/:id',
  operationId: 'getLaboratorioBacktest',
  summary:
    'Una repetición de la cuenta de la sesión, con su BacktestSpec y su BacktestResult de permanente/ de buoh-investigacion, validados con su contrato y su nombre, para su bloque de contexto (ADR-0024 §10).',
  querystring: NO_QUERY,
  params: laboratoryBacktestParamsSchema,
  responses: { 200: laboratoryBacktestSchema },
  errors: {
    400: 'La petición no cumple su contrato: el identificador no es sha256: y 64 cifras hexadecimales (invalid_request).',
    401: UNAUTHENTICATED,
    404: 'La cuenta de la sesión no tiene esa repetición (not_found).',
    503: LABORATORY_R2_NOT_READY,
  },
} as const satisfies ApiRouteSpec;

/** El cuerpo de las rutas del motor: como mucho 64 KiB (ADR-0023 §5). */
export const RESEARCH_BODY_LIMIT = 64 * 1024;

const RESEARCH_UNAUTHENTICATED =
  'La petición no trae la credencial del motor en Authorization: Bearer, o no vale: no existe, está anulada o no llega desde las direcciones del VPS (unauthenticated).';
const RESEARCH_ORIGIN = 'La petición trae Origin, que solo pone un navegador (csrf_rejected).';
const RESEARCH_RATE_LIMITED =
  'Hay que esperar, con los segundos que faltan: más de 60 peticiones en un minuto de la credencial, o la dirección en su límite de fallos (rate_limited).';
const RESEARCH_NOT_READY =
  'Faltan las migraciones de la API o la credencial de lectura de los datos (not_ready), o PostgreSQL no responde (postgres_unavailable).';

const INVESTIGACION_DATASETS = {
  method: 'GET',
  url: '/api/v1/investigacion/datasets',
  operationId: 'getInvestigacionDatasets',
  summary:
    'Los tramos de los datasets publicados y verificados de cada secuencia que puede usar el motor de investigación, leídos de buoh_datasets (ADR-0023 §4 y §5).',
  auth: 'research',
  querystring: NO_QUERY,
  responses: { 200: researchDatasetsSchema },
  errors: {
    401: RESEARCH_UNAUTHENTICATED,
    403: RESEARCH_ORIGIN,
    429: RESEARCH_RATE_LIMITED,
    503: RESEARCH_NOT_READY,
  },
} as const satisfies ApiRouteSpec;

/**
 * La versión 2 de los datos del motor, con el último dataset de cada secuencia (precisión del PR de
 * la agenda en ADR-0023 §14). La de `/api/v1/` sigue mientras el VPS del motor no instale la versión
 * que pide esta: su motor valida la respuesta con su JSON Schema estricto (ADR-0019 §6).
 */
const INVESTIGACION_DATASETS_V2 = {
  method: 'GET',
  url: '/api/v2/investigacion/datasets',
  operationId: 'getInvestigacionDatasetsV2',
  summary:
    'Los tramos de los datasets publicados y verificados de cada secuencia que puede usar el motor de investigación, con si el último dataset de cada una está en un tramo y cuándo se publicó, leídos de buoh_datasets (ADR-0023 §4 y §5).',
  auth: 'research',
  querystring: NO_QUERY,
  responses: { 200: researchDatasetCoverageSchema },
  errors: {
    401: RESEARCH_UNAUTHENTICATED,
    403: RESEARCH_ORIGIN,
    429: RESEARCH_RATE_LIMITED,
    503: RESEARCH_NOT_READY,
  },
} as const satisfies ApiRouteSpec;

/**
 * Los datasets de unas series sin registrar ninguna búsqueda (precisión del PR 1a de ADR-0033 §9):
 * los que la API registraría para una búsqueda con esas series, para la medición de ADR-0033 §7.
 * No guarda nada, ni deja auditoría: es una lectura de `buoh_datasets`, como la de los tramos.
 */
const INVESTIGACION_DATASETS_SELECCION = {
  method: 'POST',
  url: '/api/v1/investigacion/datasets/seleccion',
  operationId: 'postInvestigacionDatasetsSeleccion',
  summary:
    'Los datasets publicados y verificados que la API registraría para una búsqueda con esas series y ese período, con la identidad de su conjunto y sus manifiestos, leídos de buoh_datasets, sin registrar nada (ADR-0023 §4 y §6; ADR-0033 §7).',
  auth: 'research',
  querystring: NO_QUERY,
  body: researchDatasetQuerySchema,
  bodyLimit: RESEARCH_BODY_LIMIT,
  responses: { 200: researchDatasetSelectionSchema },
  errors: {
    400: 'La petición no cumple su contrato: el cuerpo no es un ResearchDatasetQuery válido (invalid_request).',
    401: RESEARCH_UNAUTHENTICATED,
    403: RESEARCH_ORIGIN,
    413: 'El cuerpo pasa del límite de 64 KiB (invalid_request).',
    415: 'El cuerpo no es application/json (invalid_request).',
    422: 'Los datasets publicados y verificados no dan esas series en ese período, con su motivo, el mismo que al registrar una búsqueda (search_rejected).',
    429: RESEARCH_RATE_LIMITED,
    503: RESEARCH_NOT_READY,
  },
} as const satisfies ApiRouteSpec;

const INVESTIGACION_BUSQUEDAS = {
  method: 'POST',
  url: '/api/v1/investigacion/busquedas',
  operationId: 'postInvestigacionBusquedas',
  summary:
    'Registra una búsqueda del motor antes de que mire ningún resultado, con su conjunto de datasets, y devuelve sus datasets; la misma especificación devuelve la ya registrada (ADR-0023 §6).',
  auth: 'research',
  querystring: NO_QUERY,
  body: researchSearchSpecSchema,
  bodyLimit: RESEARCH_BODY_LIMIT,
  responses: { 200: researchSearchRegistrationSchema, 201: researchSearchRegistrationSchema },
  errors: {
    400: 'La petición no cumple su contrato: la especificación no es un ResearchSearchSpec válido (invalid_request).',
    401: RESEARCH_UNAUTHENTICATED,
    403: RESEARCH_ORIGIN,
    413: 'El cuerpo pasa del límite de 64 KiB (invalid_request).',
    415: 'El cuerpo no es application/json (invalid_request).',
    422: 'Los datasets publicados y verificados no dan la serie de la búsqueda, con su motivo (search_rejected).',
    429: `${RESEARCH_RATE_LIMITED} O la cuenta ya registró sus 20 búsquedas del día UTC, contando las confirmaciones (limit_reached).`,
    503: RESEARCH_NOT_READY,
  },
} as const satisfies ApiRouteSpec;

const INVESTIGACION_BUSQUEDA = {
  method: 'GET',
  url: '/api/v1/investigacion/busquedas/:id',
  operationId: 'getInvestigacionBusqueda',
  summary:
    'Una búsqueda registrada de la cuenta de la credencial, con su especificación y sus datasets, para que el motor siga tras un reinicio (ADR-0023 §5).',
  auth: 'research',
  querystring: NO_QUERY,
  params: researchSearchParamsSchema,
  responses: { 200: researchSearchSchema },
  errors: {
    400: 'La petición no cumple su contrato: el identificador no es sha256: y 64 cifras hexadecimales (invalid_request).',
    401: RESEARCH_UNAUTHENTICATED,
    403: RESEARCH_ORIGIN,
    404: 'La cuenta de la credencial no tiene esa búsqueda (not_found).',
    429: RESEARCH_RATE_LIMITED,
    503: 'Faltan las migraciones de la API (not_ready), o PostgreSQL no responde (postgres_unavailable).',
  },
} as const satisfies ApiRouteSpec;

const INVESTIGACION_RESUMEN_REGISTRADO = {
  method: 'GET',
  url: '/api/v1/investigacion/busquedas/:id/resumen',
  operationId: 'getInvestigacionResumen',
  summary:
    'El resumen registrado de una búsqueda de la cuenta de la credencial, como lo registró la API, para que el motor confirme en ticks una búsqueda resumida antes (ADR-0033 §1).',
  auth: 'research',
  querystring: NO_QUERY,
  params: researchSearchParamsSchema,
  responses: { 200: researchSearchSummarySchema },
  errors: {
    400: 'La petición no cumple su contrato: el identificador no es sha256: y 64 cifras hexadecimales (invalid_request).',
    401: RESEARCH_UNAUTHENTICATED,
    403: RESEARCH_ORIGIN,
    404: 'La cuenta de la credencial no tiene esa búsqueda, o la búsqueda no tiene su resumen (not_found).',
    429: RESEARCH_RATE_LIMITED,
    503: 'Faltan las migraciones de la API (not_ready), o PostgreSQL no responde (postgres_unavailable).',
  },
} as const satisfies ApiRouteSpec;

const INVESTIGACION_RESUMEN = {
  method: 'POST',
  url: '/api/v1/investigacion/busquedas/:id/resumen',
  operationId: 'postInvestigacionResumen',
  summary:
    'Registra el resumen de una búsqueda de la cuenta de la credencial, después de comprobar sus listas en buoh-investigacion; el mismo resumen devuelve el ya registrado (ADR-0023 §6).',
  auth: 'research',
  querystring: NO_QUERY,
  params: researchSearchParamsSchema,
  body: researchSearchSummarySchema,
  bodyLimit: RESEARCH_BODY_LIMIT,
  responses: {
    200: researchSearchSummaryRegistrationSchema,
    201: researchSearchSummaryRegistrationSchema,
  },
  errors: {
    400: 'La petición no cumple su contrato: el identificador no es sha256: y 64 cifras hexadecimales, o el resumen no es un ResearchSearchSummary válido (invalid_request).',
    401: RESEARCH_UNAUTHENTICATED,
    403: RESEARCH_ORIGIN,
    404: 'La cuenta de la credencial no tiene esa búsqueda (not_found).',
    413: 'El cuerpo pasa del límite de 64 KiB (invalid_request).',
    415: 'El cuerpo no es application/json (invalid_request).',
    422: 'El resumen no es el de su búsqueda, la búsqueda ya tiene otro, o sus listas no están en buoh-investigacion como dice, con su motivo (summary_rejected).',
    429: RESEARCH_RATE_LIMITED,
    503: 'Faltan las migraciones de la API o el token api-investigacion de R2 (not_ready), o no responden PostgreSQL (postgres_unavailable) o R2 (storage_unavailable).',
  },
} as const satisfies ApiRouteSpec;

const INVESTIGACION_CONFIRMACIONES = {
  method: 'POST',
  url: '/api/v1/investigacion/confirmaciones',
  operationId: 'postInvestigacionConfirmaciones',
  summary:
    'Registra la confirmación en ticks de una búsqueda del oro en velas de la cuenta de la credencial, antes de medir: comprueba su búsqueda, su resumen, sus finalistas y la copia de sus listas en permanente/ de buoh-investigacion, y devuelve el conjunto de datasets de su serie de ticks; la misma especificación devuelve la ya registrada (ADR-0033 §3).',
  auth: 'research',
  querystring: NO_QUERY,
  body: researchConfirmationSpecSchema,
  bodyLimit: RESEARCH_BODY_LIMIT,
  responses: {
    200: researchConfirmationRegistrationSchema,
    201: researchConfirmationRegistrationSchema,
  },
  errors: {
    400: 'La petición no cumple su contrato: el cuerpo no es un ResearchConfirmationSpec válido (invalid_request).',
    401: RESEARCH_UNAUTHENTICATED,
    403: RESEARCH_ORIGIN,
    404: 'La cuenta de la credencial no tiene esa búsqueda (not_found).',
    413: 'El cuerpo pasa del límite de 64 KiB (invalid_request).',
    415: 'El cuerpo no es application/json (invalid_request).',
    422: 'La API no registra la confirmación, con su motivo (confirmation_rejected): la búsqueda ya tiene otra o no tiene su resumen, la confirmación no es de su búsqueda del oro en velas, la búsqueda no podría congelar por su PBO o sus controles, los números no son sus finalistas, o sus listas no están en permanente/ como dice su resumen. O los datasets publicados y verificados no dan su serie de ticks, con el motivo de una búsqueda (search_rejected).',
    429: `${RESEARCH_RATE_LIMITED} O la cuenta ya registró sus 20 búsquedas del día UTC, contando las confirmaciones (limit_reached).`,
    503: 'Faltan las migraciones de la API, la credencial de lectura de los datos o el token api-investigacion de R2 (not_ready), o no responden PostgreSQL (postgres_unavailable) o R2 (storage_unavailable).',
  },
} as const satisfies ApiRouteSpec;

const INVESTIGACION_CONFIRMACION_RESUMEN = {
  method: 'POST',
  url: '/api/v1/investigacion/confirmaciones/:id/resumen',
  operationId: 'postInvestigacionConfirmacionResumen',
  summary:
    'Registra el resumen de una confirmación de la cuenta de la credencial, después de comprobar que es el suyo y que cada finalista lleva su versión en ticks, guardada en permanente/estrategias/ de buoh-investigacion, y dice si sus estadísticos son los de sus filas; el mismo resumen devuelve el ya registrado (ADR-0033 §4).',
  auth: 'research',
  querystring: NO_QUERY,
  params: researchConfirmationParamsSchema,
  body: researchConfirmationSummarySchema,
  bodyLimit: RESEARCH_BODY_LIMIT,
  responses: {
    200: researchConfirmationSummaryRegistrationSchema,
    201: researchConfirmationSummaryRegistrationSchema,
  },
  errors: {
    400: 'La petición no cumple su contrato: el identificador no es sha256: y 64 cifras hexadecimales, o el resumen no es un ResearchConfirmationSummary válido (invalid_request).',
    401: RESEARCH_UNAUTHENTICATED,
    403: RESEARCH_ORIGIN,
    404: 'La cuenta de la credencial no tiene esa confirmación (not_found).',
    413: 'El cuerpo pasa del límite de 64 KiB (invalid_request).',
    415: 'El cuerpo no es application/json (invalid_request).',
    422: 'La API no registra el resumen, con su motivo (confirmation_rejected): la confirmación ya tiene otro, no es el de su confirmación, o la versión en ticks de una finalista no está en permanente/estrategias/ o no es la de esa finalista.',
    429: RESEARCH_RATE_LIMITED,
    503: 'Faltan las migraciones de la API o el token api-investigacion de R2 (not_ready), o no responden PostgreSQL (postgres_unavailable) o R2 (storage_unavailable).',
  },
} as const satisfies ApiRouteSpec;

const INVESTIGACION_BACKTESTS = {
  method: 'POST',
  url: '/api/v1/investigacion/backtests',
  operationId: 'postInvestigacionBacktests',
  summary:
    'Registra la repetición de una finalista de una búsqueda de la cuenta de la credencial en apps/backtest, después de comprobar su BacktestSpec y su resultado en permanente/ de buoh-investigacion; el mismo registro devuelve el ya registrado (ADR-0024 §10). Con confirmation_id, la de la versión en ticks de una finalista de una búsqueda en velas, que se compara con su confirmación y su resumen (ADR-0033 §4).',
  auth: 'research',
  querystring: NO_QUERY,
  body: researchBacktestSchema,
  bodyLimit: RESEARCH_BODY_LIMIT,
  responses: {
    200: researchBacktestRegistrationSchema,
    201: researchBacktestRegistrationSchema,
  },
  errors: {
    400: 'La petición no cumple su contrato: el cuerpo no es un ResearchBacktest válido (invalid_request).',
    401: RESEARCH_UNAUTHENTICATED,
    403: RESEARCH_ORIGIN,
    404: 'La cuenta de la credencial no tiene esa búsqueda o, si la cita, esa confirmación de esa búsqueda (not_found).',
    413: 'El cuerpo pasa del límite de 64 KiB (invalid_request).',
    415: 'El cuerpo no es application/json (invalid_request).',
    422: 'El backtest no es de una finalista de la búsqueda, o de la versión en ticks de una finalista de su confirmación, con su serie y sus ventanas, ya está registrado de otra forma, la búsqueda o la confirmación no tiene su resumen, o su BacktestSpec o su resultado no están en permanente/ como dice, con su motivo (backtest_rejected).',
    429: `${RESEARCH_RATE_LIMITED} O la cuenta ya registró sus 500 repeticiones del día UTC (limit_reached).`,
    503: 'Faltan las migraciones de la API o el token api-investigacion de R2 (not_ready), o no responden PostgreSQL (postgres_unavailable) o R2 (storage_unavailable).',
  },
} as const satisfies ApiRouteSpec;

const R2_NOT_READY =
  'Faltan las migraciones de la API, la credencial de lectura de los datos o el token api de R2 (not_ready), o no responden PostgreSQL (postgres_unavailable) o R2 (storage_unavailable).';

const DATOS_GRAFICO = {
  method: 'GET',
  url: '/api/v1/datos/grafico',
  operationId: 'getDatosGrafico',
  summary:
    'El gráfico de R_100 o del oro (symbol, por defecto R_100) de las últimas horas del log activo de su secuencia: sus ticks y los huecos que marca el log, con su motivo, leídos de R2 (ADR-0019 §8).',
  querystring: dataChartQuerySchema,
  responses: { 200: dataChartSchema },
  errors: {
    400: 'La petición no cumple su contrato: las horas faltan o no son un entero de 1 a la ventana máxima de su símbolo, 24 en R_100 y 12 en frxXAUUSD, o el símbolo no es uno de los dos (invalid_request).',
    401: UNAUTHENTICATED,
    503: R2_NOT_READY,
  },
} as const satisfies ApiRouteSpec;

const DATOS_CATALOGO = {
  method: 'GET',
  // En `/api/v2/` desde que sus entradas no llevan `underlying_symbol_type` (ADR-0019 §6 y §8).
  url: '/api/v2/datos/catalogo',
  operationId: 'getDatosCatalogo',
  summary:
    'La última versión del catálogo de Deriv en el log activo, con su número, su hora y sus entradas, leída de R2 (ADR-0019 §8).',
  querystring: NO_QUERY,
  responses: { 200: dataCatalogSchema },
  errors: { 401: UNAUTHENTICATED, 503: R2_NOT_READY },
} as const satisfies ApiRouteSpec;

type ResearchFamilyParams = z.infer<typeof researchFamilyParamsSchema>;

const INVESTIGACION_FAMILIA = {
  method: 'GET',
  url: '/api/v1/investigacion/familias/:busqueda',
  operationId: 'getInvestigacionFamilia',
  summary:
    'La familia de una búsqueda de la cuenta de la credencial: de cada serie, las búsquedas con una serie del mismo papel y del mismo símbolo, la misma clase de datos y la validación solapada, con su estado y los estadísticos que recalculó la API desde sus listas, y lo que suman, N_val y V_val, para los filtros del motor (ADR-0025 §3); en la serie del mercado del oro en ticks, también las confirmaciones con la validación solapada (ResearchFamilyStats). Con la identidad de una confirmación, la familia de sus finalistas: la de la serie del mercado de su búsqueda en velas, la de la confirmación en ticks del oro y su unión (ResearchConfirmationFamily; ADR-0033 §5).',
  auth: 'research',
  querystring: NO_QUERY,
  params: researchFamilyParamsSchema,
  responses: { 200: z.union([researchFamilyStatsSchema, researchConfirmationFamilySchema]) },
  errors: {
    400: 'La petición no cumple su contrato: el identificador no es sha256: y 64 cifras hexadecimales (invalid_request).',
    401: RESEARCH_UNAUTHENTICATED,
    403: RESEARCH_ORIGIN,
    404: 'La cuenta de la credencial no tiene esa búsqueda ni esa confirmación (not_found).',
    429: RESEARCH_RATE_LIMITED,
    503: 'Faltan las migraciones de la API (not_ready), o PostgreSQL no responde (postgres_unavailable).',
  },
} as const satisfies ApiRouteSpec;

const INVESTIGACION_CONGELACIONES = {
  method: 'POST',
  url: '/api/v1/investigacion/congelaciones',
  operationId: 'postInvestigacionCongelaciones',
  summary:
    'Registra la congelación de una finalista de una búsqueda de la cuenta de la credencial: su versión en draft, su registro previo con su ventana fuera de muestra, que empieza ahora y dura D días, y su entrada de auditoría, después de comprobar su resumen, sus repeticiones, su familia y los topes; la misma congelación devuelve la ya registrada (ADR-0025 §5 y §7).',
  auth: 'research',
  querystring: NO_QUERY,
  body: researchCandidateFreezeSchema,
  bodyLimit: RESEARCH_BODY_LIMIT,
  responses: {
    200: researchCandidateFreezeRegistrationSchema,
    201: researchCandidateFreezeRegistrationSchema,
  },
  errors: {
    400: 'La petición no cumple su contrato: el cuerpo no es un ResearchCandidateFreeze válido, su definición no es de la cuenta de la credencial o su strategy_id ya es de otra versión (invalid_request).',
    401: RESEARCH_UNAUTHENTICATED,
    403: RESEARCH_ORIGIN,
    404: 'La cuenta de la credencial no tiene esa búsqueda (not_found).',
    413: 'El cuerpo pasa del límite de 64 KiB (invalid_request).',
    415: 'El cuerpo no es application/json (invalid_request).',
    422: 'La API no registra la congelación, con su motivo (freeze_rejected): la búsqueda sin resumen, una candidata que no es su finalista, la PBO o los controles que no son los del resumen, unas reglas ya congeladas, sus repeticiones, una familia bloqueada o pendiente, una ventana que se solapa con la búsqueda, 10 versiones abiertas del símbolo u otra de demostración pendiente.',
    429: `${RESEARCH_RATE_LIMITED} O la cuenta ya registró sus 20 congelaciones de la semana UTC, de lunes a lunes (limit_reached).`,
    503: 'Faltan las migraciones de la API o el token api-investigacion de R2 (not_ready), o no responden PostgreSQL (postgres_unavailable) o R2 (storage_unavailable).',
  },
} as const satisfies ApiRouteSpec;

/** Las rutas de la API, en el orden en que se registran. De esta lista sale el OpenAPI. */
export const API_ROUTE_SPECS: readonly ApiRouteSpec[] = [
  SALUD,
  ENLACE_SECRETO,
  ENLACE,
  SESION,
  SESION_INFO,
  SESION_CIERRE,
  SESIONES_CIERRE,
  PREFERENCIAS,
  PREFERENCIAS_CAMBIO,
  AUDITORIA,
  DATOS_SALUD,
  DATOS_EVENTOS,
  DATOS_DATASETS,
  DATOS_DATASETS_SECUENCIA,
  DATOS_GRAFICO,
  DATOS_CATALOGO,
  ESTRATEGIAS,
  ESTRATEGIA,
  ESTRATEGIA_INFORME,
  ESTRATEGIA_DECISION,
  ESTRATEGIA_REGISTRO,
  ESTRATEGIA_SHADOW,
  ESTRATEGIA_ACCION,
  SENALES_MOTOR,
  SENALES,
  SENALES_EVENTOS,
  LABORATORIO_MOTOR,
  LABORATORIO_BUSQUEDAS,
  LABORATORIO_BUSQUEDA,
  LABORATORIO_FINALISTAS,
  LABORATORIO_INFORMES,
  LABORATORIO_INFORME,
  LABORATORIO_REPETICIONES,
  LABORATORIO_CONFIRMACION,
  LABORATORIO_CONFIRMACION_REPETICIONES,
  LABORATORIO_BACKTEST,
  INVESTIGACION_DATASETS,
  INVESTIGACION_DATASETS_V2,
  INVESTIGACION_DATASETS_SELECCION,
  INVESTIGACION_BUSQUEDAS,
  INVESTIGACION_BUSQUEDA,
  INVESTIGACION_RESUMEN_REGISTRADO,
  INVESTIGACION_RESUMEN,
  INVESTIGACION_CONFIRMACIONES,
  INVESTIGACION_CONFIRMACION_RESUMEN,
  INVESTIGACION_BACKTESTS,
  INVESTIGACION_FAMILIA,
  INVESTIGACION_CONGELACIONES,
];

/**
 * Lo que necesitan las rutas: la espera, las cuentas, las sesiones, los límites, el reloj y las
 * lecturas del sistema de datos.
 */
export interface ApiRouteDeps {
  readonly readiness: Readiness;
  readonly links: LinkService;
  readonly sessions: SessionService;
  /** Las preferencias de cada cuenta (ADR-0019 §7). */
  readonly preferences: PreferenceService;
  readonly limiter: RateLimiter;
  /** Milisegundos de pared, para el límite por dirección de los enlaces (ADR-0019 §1). */
  readonly clock: () => number;
  /**
   * Las lecturas del sistema de datos, con `buoh_api_lectura` (ADR-0019 §8), o `null` sin su
   * credencial: entonces sus rutas responden `not_ready`.
   */
  readonly data: DataReader | null;
  /**
   * Las lecturas de R2, con `buoh_api_lectura` y el token `api` (ADR-0019 §8), o `null` sin alguna de
   * las dos credenciales: entonces el gráfico y el catálogo responden `not_ready`.
   */
  readonly market: MarketDataReader | null;
  /**
   * Las rutas del motor de investigación, con su credencial (ADR-0023 §5). Sin el servicio, como en
   * las pruebas de otras rutas, responden `not_ready`.
   */
  readonly research?: ResearchService;
  /**
   * Las lecturas del registro de estrategias (ADR-0022 §10). Sin el servicio, como en las pruebas de
   * otras rutas, sus rutas responden `not_ready`.
   */
  readonly strategies?: StrategyRegistry;
  /**
   * Las lecturas del Laboratorio sobre el motor (ADR-0023 §10). Sin el servicio, como en las pruebas
   * de otras rutas, sus rutas responden `not_ready`.
   */
  readonly laboratory?: ResearchLaboratory;
  /**
   * Las lecturas del motor de señales, con `buoh_api_lectura` (ADR-0026 §6; PR 5 de su §13), o
   * `null` sin esa credencial o sin el servicio: entonces sus rutas responden `not_ready`.
   */
  readonly signals?: SignalsReader | null;
}

function requireReady(readiness: Readiness): void {
  if (!readiness.isReady()) {
    throw new ApiRequestError(NOT_READY_FAILURE);
  }
}

/**
 * La dirección del cliente (ADR-0019 §1): la de `CF-Connecting-IP`, que pone Cloudflare delante de
 * Render con la dirección que se le conecta, y que el cliente no puede elegir: Cloudflare rechaza la
 * petición que ya la trae con un valor. Si falta, o no es una sola dirección IP, la de la conexión,
 * que en Render es un proxy suyo: el runbook de la API comprueba que no pase en producción.
 * `X-Forwarded-For` no cuenta: sus primeras direcciones las elige el cliente, y en Render la última
 * es una interna que cambia en cada petición.
 */
export function clientAddress(request: FastifyRequest): string {
  const connecting = request.headers['cf-connecting-ip'];
  if (typeof connecting === 'string' && isIP(connecting) !== 0) {
    return connecting;
  }
  return request.ip;
}

/** Los fallos esperados de las cuentas y del inicio de sesión, con su código (ADR-0019 §6). */
function asRequestError(error: unknown): unknown {
  if (error instanceof LinkError) {
    return new ApiRequestError({ status: 400, code: error.code });
  }
  if (error instanceof PasswordRejectedError) {
    return new ApiRequestError({ status: 422, code: 'password_rejected', reason: error.reason });
  }
  if (error instanceof PasswordHasherBusyError) {
    return new ApiRequestError({ status: 429, code: 'rate_limited', retryAfterSeconds: 1 });
  }
  if (error instanceof RateLimitedError) {
    return new ApiRequestError({
      status: 429,
      code: 'rate_limited',
      retryAfterSeconds: error.retryAfterSeconds,
    });
  }
  if (error instanceof LoginError) {
    return error.code === 'credential_disabled'
      ? new ApiRequestError({ status: 403, code: 'credential_disabled' })
      : new ApiRequestError({ status: 401, code: 'invalid_credentials' });
  }
  return error;
}

async function accountsCall<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw asRequestError(error);
  }
}

/** Una sesión válida de la cookie, o `unauthenticated`. Deja la cuenta para la línea del registro. */
async function requireSession(
  request: FastifyRequest,
  deps: ApiRouteDeps,
): Promise<AuthenticatedSession> {
  const session = await deps.sessions.authenticate(readSessionCookie(request.headers.cookie));
  if (session === null) {
    throw new ApiRequestError({ status: 401, code: 'unauthenticated' });
  }
  request.buohAccountId = session.accountId;
  return session;
}

/** La tercera condición contra CSRF: el token de la sesión en `X-CSRF-Token` (ADR-0019 §2). */
function requireCsrf(
  request: FastifyRequest,
  session: AuthenticatedSession,
  deps: ApiRouteDeps,
): void {
  if (!deps.sessions.validateCsrf(session.sessionSecret, request.headers['x-csrf-token'])) {
    throw new ApiRequestError(CSRF_REJECTED_FAILURE);
  }
}

/**
 * En una ruta de lectura, una petición con el token CSRF válido es del propietario y renueva la
 * inactividad de la sesión; una actualización automática, sin el token, no (ADR-0019 §2).
 */
async function renewIfOwnerRequest(
  request: FastifyRequest,
  session: AuthenticatedSession,
  deps: ApiRouteDeps,
): Promise<void> {
  if (deps.sessions.validateCsrf(session.sessionSecret, request.headers['x-csrf-token'])) {
    await deps.sessions.renewActivity(session);
  }
}

/** La credencial del motor que comprobó el gancho de la ruta. */
function researchPrincipal(request: FastifyRequest) {
  const principal = request.buohResearch;
  if (principal === undefined) {
    throw new TypeError('La ruta del motor no comprobó su credencial.');
  }
  return principal;
}

/** La tabla de rutas con sus manejadores. */
export function apiRoutes(deps: ApiRouteDeps): readonly ApiRoute[] {
  /**
   * La credencial del motor (ADR-0023 §5), antes de leer el cuerpo. Deja la cuenta para la línea
   * del registro y, como las demás rutas, espera a las migraciones.
   */
  const research = (): ResearchService => {
    if (deps.research === undefined) {
      throw new ApiRequestError(NOT_READY_FAILURE);
    }
    return deps.research;
  };
  const authenticateResearch = async (request: FastifyRequest): Promise<void> => {
    requireReady(deps.readiness);
    const principal = await research().authenticate({
      authorization: request.headers.authorization,
      address: clientAddress(request),
    });
    request.buohResearch = principal;
    request.buohAccountId = principal.accountId;
  };

  const strategies = (): StrategyRegistry => {
    if (deps.strategies === undefined) {
      throw new ApiRequestError(NOT_READY_FAILURE);
    }
    return deps.strategies;
  };

  const signals = (): SignalsReader => {
    if (deps.signals === undefined || deps.signals === null) {
      throw new ApiRequestError(NOT_READY_FAILURE);
    }
    return deps.signals;
  };

  const laboratory = (): ResearchLaboratory => {
    if (deps.laboratory === undefined) {
      throw new ApiRequestError(NOT_READY_FAILURE);
    }
    return deps.laboratory;
  };

  /** Un enlace que no vale cuenta como un fallo por dirección (ADR-0019 §1). */
  const linkCall = async <T>(call: () => Promise<T>, address: string, now: number): Promise<T> => {
    try {
      return await call();
    } catch (error) {
      if (error instanceof LinkError) {
        deps.limiter.recordAddressFailure(address, now);
      }
      throw asRequestError(error);
    }
  };

  const guardAddress = (request: FastifyRequest): { address: string; now: number } => {
    const address = clientAddress(request);
    const now = deps.clock();
    const wait = deps.limiter.addressFailureWait(address, now);
    if (wait > 0) {
      throw new ApiRequestError({ status: 429, code: 'rate_limited', retryAfterSeconds: wait });
    }
    return { address, now };
  };

  return [
    {
      ...SALUD,
      handler: () => {
        requireReady(deps.readiness);
        return { status: 200, body: { status: 'ok' } };
      },
    },
    {
      ...ENLACE_SECRETO,
      handler: async (request) => {
        requireReady(deps.readiness);
        const { address, now } = guardAddress(request);
        const body = request.body as LinkSecretRequest;
        const secret = await linkCall(
          () => deps.links.issueSecret({ token: body.token }),
          address,
          now,
        );
        return { status: 200, body: secret };
      },
    },
    {
      ...ENLACE,
      handler: async (request) => {
        requireReady(deps.readiness);
        const { address, now } = guardAddress(request);
        const body = request.body as LinkUseRequest;
        const result = await linkCall(
          () =>
            deps.links.useLink({
              token: body.token,
              password: body.password,
              code: body.code,
              requestId: request.id,
            }),
          address,
          now,
        );
        return { status: 200, body: result };
      },
    },
    {
      ...SESION,
      handler: async (request) => {
        requireReady(deps.readiness);
        const body = request.body as SessionLoginRequest;
        const { sessionSecret, csrfToken } = await accountsCall(() =>
          deps.sessions.login({
            username: body.username,
            password: body.password,
            code: body.code,
            address: clientAddress(request),
            requestId: request.id,
          }),
        );
        return {
          status: 201,
          body: { csrf_token: csrfToken },
          setCookie: buildSessionCookie(sessionSecret, Math.floor(SESSION_MAX_MS / 1000)),
        };
      },
    },
    {
      ...SESION_INFO,
      handler: async (request) => {
        requireReady(deps.readiness);
        const session = await requireSession(request, deps);
        // Abrir una página renueva la inactividad (ADR-0019 §2).
        await deps.sessions.renewActivity(session);
        return {
          status: 200,
          body: { csrf_token: deps.sessions.csrfToken(session.sessionSecret) },
        };
      },
    },
    {
      ...SESION_CIERRE,
      handler: async (request) => {
        requireReady(deps.readiness);
        const session = await requireSession(request, deps);
        requireCsrf(request, session, deps);
        const closed = await deps.sessions.logout({ session, requestId: request.id });
        return { status: 200, body: { closed }, setCookie: clearSessionCookie() };
      },
    },
    {
      ...SESIONES_CIERRE,
      handler: async (request) => {
        requireReady(deps.readiness);
        const session = await requireSession(request, deps);
        requireCsrf(request, session, deps);
        const closed = await deps.sessions.closeOthers({ session, requestId: request.id });
        await deps.sessions.renewActivity(session);
        return { status: 200, body: { closed } };
      },
    },
    {
      ...PREFERENCIAS,
      handler: async (request) => {
        requireReady(deps.readiness);
        const session = await requireSession(request, deps);
        // La web las lee al abrir cada página: sin el token CSRF, no renueva la inactividad.
        await renewIfOwnerRequest(request, session, deps);
        return { status: 200, body: await deps.preferences.get(session) };
      },
    },
    {
      ...PREFERENCIAS_CAMBIO,
      handler: async (request) => {
        requireReady(deps.readiness);
        const session = await requireSession(request, deps);
        requireCsrf(request, session, deps);
        const { theme } = request.body as PreferencesRequest;
        const preferences = await deps.preferences.set(session, theme);
        // Elegir el tema es una acción del propietario: renueva la inactividad (ADR-0019 §2).
        await deps.sessions.renewActivity(session);
        return { status: 200, body: preferences };
      },
    },
    {
      ...AUDITORIA,
      handler: async (request) => {
        requireReady(deps.readiness);
        const session = await requireSession(request, deps);
        await renewIfOwnerRequest(request, session, deps);
        const events = await deps.sessions.listAudit(session);
        return { status: 200, body: { events } };
      },
    },
    {
      ...DATOS_SALUD,
      handler: async (request) => {
        requireReady(deps.readiness);
        // Los datos del sistema no son de una cuenta, pero solo los lee una sesión (ADR-0019 §8).
        const session = await requireSession(request, deps);
        await renewIfOwnerRequest(request, session, deps);
        if (deps.data === null) {
          throw new ApiRequestError(NOT_READY_FAILURE);
        }
        return { status: 200, body: await deps.data.health() };
      },
    },
    {
      ...DATOS_EVENTOS,
      handler: async (request) => {
        requireReady(deps.readiness);
        // Como la salud: datos del sistema que solo lee una sesión (ADR-0019 §8).
        const session = await requireSession(request, deps);
        await renewIfOwnerRequest(request, session, deps);
        if (deps.data === null) {
          throw new ApiRequestError(NOT_READY_FAILURE);
        }
        return { status: 200, body: await deps.data.events() };
      },
    },
    {
      ...DATOS_DATASETS,
      handler: async (request) => {
        requireReady(deps.readiness);
        // Como la salud: datos del sistema que solo lee una sesión (ADR-0019 §8).
        const session = await requireSession(request, deps);
        await renewIfOwnerRequest(request, session, deps);
        if (deps.data === null) {
          throw new ApiRequestError(NOT_READY_FAILURE);
        }
        return { status: 200, body: await deps.data.datasetSummaries() };
      },
    },
    {
      ...DATOS_DATASETS_SECUENCIA,
      handler: async (request) => {
        requireReady(deps.readiness);
        const session = await requireSession(request, deps);
        await renewIfOwnerRequest(request, session, deps);
        if (deps.data === null) {
          throw new ApiRequestError(NOT_READY_FAILURE);
        }
        const { sequence } = request.params as DataDatasetsPageParams;
        const { page } = request.query as DataDatasetsPageQuery;
        const found = await deps.data.datasetsPage(sequence, Number(page));
        if (found === null) {
          throw new ApiRequestError(NOT_FOUND_FAILURE);
        }
        return { status: 200, body: found };
      },
    },
    {
      ...DATOS_GRAFICO,
      handler: async (request) => {
        requireReady(deps.readiness);
        const session = await requireSession(request, deps);
        await renewIfOwnerRequest(request, session, deps);
        if (deps.market === null) {
          throw new ApiRequestError(NOT_READY_FAILURE);
        }
        const { hours, symbol } = request.query as DataChartQuery;
        return { status: 200, body: await deps.market.chart(Number(hours), symbol) };
      },
    },
    {
      ...DATOS_CATALOGO,
      handler: async (request) => {
        requireReady(deps.readiness);
        const session = await requireSession(request, deps);
        await renewIfOwnerRequest(request, session, deps);
        if (deps.market === null) {
          throw new ApiRequestError(NOT_READY_FAILURE);
        }
        return { status: 200, body: await deps.market.catalog() };
      },
    },
    {
      ...ESTRATEGIAS,
      handler: async (request) => {
        requireReady(deps.readiness);
        const session = await requireSession(request, deps);
        await renewIfOwnerRequest(request, session, deps);
        return { status: 200, body: await strategies().list(session) };
      },
    },
    {
      ...ESTRATEGIA,
      handler: async (request) => {
        requireReady(deps.readiness);
        const session = await requireSession(request, deps);
        await renewIfOwnerRequest(request, session, deps);
        const { id } = request.params as StrategyVersionParams;
        const version = await strategies().version(session, id);
        if (version === null) {
          throw new ApiRequestError({ status: 404, code: 'not_found' });
        }
        return { status: 200, body: version };
      },
    },
    {
      ...ESTRATEGIA_INFORME,
      handler: async (request) => {
        requireReady(deps.readiness);
        const session = await requireSession(request, deps);
        await renewIfOwnerRequest(request, session, deps);
        const { id } = request.params as StrategyVersionParams;
        const evidence = await strategies().evidence(session, id);
        if (evidence === null) {
          throw new ApiRequestError({ status: 404, code: 'not_found' });
        }
        return { status: 200, body: evidence };
      },
    },
    {
      ...ESTRATEGIA_DECISION,
      handler: async (request) => {
        requireReady(deps.readiness);
        const session = await requireSession(request, deps);
        requireCsrf(request, session, deps);
        // Decidir es una acción del propietario: con el token CSRF válido, renueva la inactividad,
        // también si la decisión no se aplica (ADR-0019 §2).
        await deps.sessions.renewActivity(session);
        const { id } = request.params as StrategyVersionParams;
        try {
          const decision = await strategies().decide({
            session,
            versionId: id,
            request: request.body as StrategyDecisionRequest,
            requestId: request.id,
          });
          if (decision === null) {
            throw new ApiRequestError({ status: 404, code: 'not_found' });
          }
          return { status: 200, body: decision };
        } catch (error) {
          if (error instanceof StrategyDecisionRejectedError) {
            throw new ApiRequestError({
              status: 422,
              code: 'decision_rejected',
              reason: error.reason,
            });
          }
          throw error;
        }
      },
    },
    {
      ...ESTRATEGIA_REGISTRO,
      handler: async (request) => {
        requireReady(deps.readiness);
        const session = await requireSession(request, deps);
        await renewIfOwnerRequest(request, session, deps);
        const { id } = request.params as StrategyVersionParams;
        const log = await signals().log(session.accountId, id);
        if (log === null) {
          throw new ApiRequestError({ status: 404, code: 'not_found' });
        }
        return { status: 200, body: log };
      },
    },
    {
      ...ESTRATEGIA_SHADOW,
      handler: async (request) => {
        requireReady(deps.readiness);
        const session = await requireSession(request, deps);
        await renewIfOwnerRequest(request, session, deps);
        const { id } = request.params as StrategyVersionParams;
        const report = await signals().shadowReport(session.accountId, id);
        if (report === null) {
          throw new ApiRequestError({ status: 404, code: 'not_found' });
        }
        return { status: 200, body: report };
      },
    },
    {
      ...ESTRATEGIA_ACCION,
      handler: async (request) => {
        requireReady(deps.readiness);
        const session = await requireSession(request, deps);
        requireCsrf(request, session, deps);
        // Como la decisión, una acción del propietario renueva la inactividad, también si no se
        // aplica (ADR-0019 §2).
        await deps.sessions.renewActivity(session);
        const { id } = request.params as StrategyVersionParams;
        try {
          const action = await strategies().act({
            session,
            versionId: id,
            request: request.body as StrategyActionRequest,
            requestId: request.id,
          });
          if (action === null) {
            throw new ApiRequestError({ status: 404, code: 'not_found' });
          }
          return { status: 200, body: action };
        } catch (error) {
          if (error instanceof StrategyActionRejectedError) {
            throw new ApiRequestError({
              status: 422,
              code: 'action_rejected',
              reason: error.reason,
            });
          }
          if (error instanceof EngineStatusUnreadableError) {
            throw new ApiRequestError(NOT_READY_FAILURE);
          }
          throw error;
        }
      },
    },
    {
      ...SENALES_MOTOR,
      handler: async (request) => {
        requireReady(deps.readiness);
        const session = await requireSession(request, deps);
        await renewIfOwnerRequest(request, session, deps);
        return { status: 200, body: await signals().engine(session.accountId) };
      },
    },
    {
      ...SENALES,
      handler: async (request) => {
        requireReady(deps.readiness);
        const session = await requireSession(request, deps);
        await renewIfOwnerRequest(request, session, deps);
        return { status: 200, body: await signals().signals(session.accountId) };
      },
    },
    {
      ...SENALES_EVENTOS,
      handler: async (request) => {
        requireReady(deps.readiness);
        const session = await requireSession(request, deps);
        await renewIfOwnerRequest(request, session, deps);
        return { status: 200, body: await signals().events(session.accountId) };
      },
    },
    {
      ...LABORATORIO_MOTOR,
      handler: async (request) => {
        requireReady(deps.readiness);
        const session = await requireSession(request, deps);
        await renewIfOwnerRequest(request, session, deps);
        return { status: 200, body: await laboratory().engine(session) };
      },
    },
    {
      ...LABORATORIO_BUSQUEDAS,
      handler: async (request) => {
        requireReady(deps.readiness);
        const session = await requireSession(request, deps);
        await renewIfOwnerRequest(request, session, deps);
        return { status: 200, body: await laboratory().searches(session) };
      },
    },
    {
      ...LABORATORIO_BUSQUEDA,
      handler: async (request) => {
        requireReady(deps.readiness);
        const session = await requireSession(request, deps);
        await renewIfOwnerRequest(request, session, deps);
        const { id } = request.params as LaboratorySearchParams;
        const search = await laboratory().search(session, id);
        if (search === null) {
          throw new ApiRequestError({ status: 404, code: 'not_found' });
        }
        return { status: 200, body: search };
      },
    },
    {
      ...LABORATORIO_FINALISTAS,
      handler: async (request) => {
        requireReady(deps.readiness);
        const session = await requireSession(request, deps);
        await renewIfOwnerRequest(request, session, deps);
        const { id } = request.params as LaboratorySearchFinalistsParams;
        const finalists = await laboratory().finalists(session, id);
        if (finalists === null) {
          throw new ApiRequestError({ status: 404, code: 'not_found' });
        }
        return { status: 200, body: finalists };
      },
    },
    {
      ...LABORATORIO_INFORMES,
      handler: async (request) => {
        requireReady(deps.readiness);
        const session = await requireSession(request, deps);
        await renewIfOwnerRequest(request, session, deps);
        return { status: 200, body: await laboratory().reports(session) };
      },
    },
    {
      ...LABORATORIO_INFORME,
      handler: async (request) => {
        requireReady(deps.readiness);
        const session = await requireSession(request, deps);
        await renewIfOwnerRequest(request, session, deps);
        const { id } = request.params as LaboratoryReportParams;
        const report = await laboratory().report(session, id);
        if (report === null) {
          throw new ApiRequestError({ status: 404, code: 'not_found' });
        }
        return { status: 200, body: report };
      },
    },
    {
      ...LABORATORIO_REPETICIONES,
      handler: async (request) => {
        requireReady(deps.readiness);
        const session = await requireSession(request, deps);
        await renewIfOwnerRequest(request, session, deps);
        const { id } = request.params as LaboratorySearchBacktestsParams;
        const { page } = request.query as LaboratorySearchBacktestsQuery;
        const backtests = await laboratory().searchBacktests(session, id, Number(page));
        if (backtests === null) {
          throw new ApiRequestError({ status: 404, code: 'not_found' });
        }
        return { status: 200, body: backtests };
      },
    },
    {
      ...LABORATORIO_CONFIRMACION,
      handler: async (request) => {
        requireReady(deps.readiness);
        const session = await requireSession(request, deps);
        await renewIfOwnerRequest(request, session, deps);
        const { id } = request.params as LaboratorySearchParams;
        const confirmation = await laboratory().searchConfirmation(session, id);
        if (confirmation === null) {
          throw new ApiRequestError({ status: 404, code: 'not_found' });
        }
        return { status: 200, body: confirmation };
      },
    },
    {
      ...LABORATORIO_CONFIRMACION_REPETICIONES,
      handler: async (request) => {
        requireReady(deps.readiness);
        const session = await requireSession(request, deps);
        await renewIfOwnerRequest(request, session, deps);
        const { id } = request.params as LaboratorySearchBacktestsParams;
        const { page } = request.query as LaboratorySearchBacktestsQuery;
        const backtests = await laboratory().confirmationBacktests(session, id, Number(page));
        if (backtests === null) {
          throw new ApiRequestError({ status: 404, code: 'not_found' });
        }
        return { status: 200, body: backtests };
      },
    },
    {
      ...LABORATORIO_BACKTEST,
      handler: async (request) => {
        requireReady(deps.readiness);
        const session = await requireSession(request, deps);
        await renewIfOwnerRequest(request, session, deps);
        const { id } = request.params as LaboratoryBacktestParams;
        const backtest = await laboratory().backtest(session, id);
        if (backtest === null) {
          throw new ApiRequestError({ status: 404, code: 'not_found' });
        }
        return { status: 200, body: backtest };
      },
    },
    {
      ...INVESTIGACION_DATASETS,
      authenticate: authenticateResearch,
      handler: async () => ({ status: 200, body: await research().datasets() }),
    },
    {
      ...INVESTIGACION_DATASETS_V2,
      authenticate: authenticateResearch,
      handler: async () => ({ status: 200, body: await research().datasetCoverage() }),
    },
    {
      ...INVESTIGACION_DATASETS_SELECCION,
      authenticate: authenticateResearch,
      handler: async (request) => {
        try {
          const selection = await research().selectDatasets({
            query: request.body as ResearchDatasetQuery,
          });
          return { status: 200, body: selection };
        } catch (error) {
          if (error instanceof ResearchSearchRejectedError) {
            throw new ApiRequestError({
              status: 422,
              code: 'search_rejected',
              reason: error.reason,
            });
          }
          throw error;
        }
      },
    },
    {
      ...INVESTIGACION_BUSQUEDAS,
      authenticate: authenticateResearch,
      handler: async (request) => {
        try {
          const { created, registration } = await research().register({
            principal: researchPrincipal(request),
            spec: request.body as ResearchSearchSpec,
            requestId: request.id,
          });
          return { status: created ? 201 : 200, body: registration };
        } catch (error) {
          if (error instanceof ResearchSearchRejectedError) {
            throw new ApiRequestError({
              status: 422,
              code: 'search_rejected',
              reason: error.reason,
            });
          }
          throw error;
        }
      },
    },
    {
      ...INVESTIGACION_BUSQUEDA,
      authenticate: authenticateResearch,
      handler: async (request) => {
        const { id } = request.params as ResearchSearchParams;
        const search = await research().search({
          principal: researchPrincipal(request),
          searchId: id,
        });
        if (search === null) {
          throw new ApiRequestError({ status: 404, code: 'not_found' });
        }
        return { status: 200, body: search };
      },
    },
    {
      ...INVESTIGACION_RESUMEN_REGISTRADO,
      authenticate: authenticateResearch,
      handler: async (request) => {
        const { id } = request.params as ResearchSearchParams;
        const summary = await research().summary({
          principal: researchPrincipal(request),
          searchId: id,
        });
        if (summary === null) {
          throw new ApiRequestError({ status: 404, code: 'not_found' });
        }
        return { status: 200, body: summary };
      },
    },
    {
      ...INVESTIGACION_RESUMEN,
      authenticate: authenticateResearch,
      handler: async (request) => {
        const { id } = request.params as ResearchSearchParams;
        try {
          const result = await research().summarize({
            principal: researchPrincipal(request),
            searchId: id,
            summary: request.body as ResearchSearchSummary,
            requestId: request.id,
          });
          if (result === null) {
            throw new ApiRequestError({ status: 404, code: 'not_found' });
          }
          return { status: result.created ? 201 : 200, body: result.registration };
        } catch (error) {
          if (error instanceof ResearchSummaryRejectedError) {
            throw new ApiRequestError({
              status: 422,
              code: 'summary_rejected',
              reason: error.reason,
            });
          }
          throw error;
        }
      },
    },
    {
      ...INVESTIGACION_CONFIRMACIONES,
      authenticate: authenticateResearch,
      handler: async (request) => {
        try {
          const result = await research().confirm({
            principal: researchPrincipal(request),
            spec: request.body as ResearchConfirmationSpec,
            requestId: request.id,
          });
          if (result === null) {
            throw new ApiRequestError({ status: 404, code: 'not_found' });
          }
          return { status: result.created ? 201 : 200, body: result.registration };
        } catch (error) {
          if (error instanceof ResearchConfirmationRejectedError) {
            throw new ApiRequestError({
              status: 422,
              code: 'confirmation_rejected',
              reason: error.reason,
            });
          }
          if (error instanceof ResearchSearchRejectedError) {
            throw new ApiRequestError({
              status: 422,
              code: 'search_rejected',
              reason: error.reason,
            });
          }
          throw error;
        }
      },
    },
    {
      ...INVESTIGACION_CONFIRMACION_RESUMEN,
      authenticate: authenticateResearch,
      handler: async (request) => {
        const { id } = request.params as ResearchConfirmationParams;
        try {
          const result = await research().summarizeConfirmation({
            principal: researchPrincipal(request),
            confirmationId: id,
            summary: request.body as ResearchConfirmationSummary,
            requestId: request.id,
          });
          if (result === null) {
            throw new ApiRequestError({ status: 404, code: 'not_found' });
          }
          return { status: result.created ? 201 : 200, body: result.registration };
        } catch (error) {
          if (error instanceof ResearchConfirmationRejectedError) {
            throw new ApiRequestError({
              status: 422,
              code: 'confirmation_rejected',
              reason: error.reason,
            });
          }
          throw error;
        }
      },
    },
    {
      ...INVESTIGACION_BACKTESTS,
      authenticate: authenticateResearch,
      handler: async (request) => {
        try {
          const result = await research().registerBacktest({
            principal: researchPrincipal(request),
            backtest: request.body as ResearchBacktest,
            requestId: request.id,
          });
          if (result === null) {
            throw new ApiRequestError({ status: 404, code: 'not_found' });
          }
          return { status: result.created ? 201 : 200, body: result.registration };
        } catch (error) {
          if (error instanceof ResearchBacktestRejectedError) {
            throw new ApiRequestError({
              status: 422,
              code: 'backtest_rejected',
              reason: error.reason,
            });
          }
          throw error;
        }
      },
    },
    {
      ...INVESTIGACION_FAMILIA,
      authenticate: authenticateResearch,
      handler: async (request) => {
        const { busqueda } = request.params as ResearchFamilyParams;
        const family = await research().family({
          principal: researchPrincipal(request),
          searchId: busqueda,
        });
        if (family === null) {
          throw new ApiRequestError({ status: 404, code: 'not_found' });
        }
        return { status: 200, body: family };
      },
    },
    {
      ...INVESTIGACION_CONGELACIONES,
      authenticate: authenticateResearch,
      handler: async (request) => {
        try {
          const result = await research().freeze({
            principal: researchPrincipal(request),
            freeze: request.body as ResearchCandidateFreeze,
            requestId: request.id,
          });
          if (result === null) {
            throw new ApiRequestError({ status: 404, code: 'not_found' });
          }
          return { status: result.created ? 201 : 200, body: result.registration };
        } catch (error) {
          if (error instanceof ResearchFreezeRejectedError) {
            throw new ApiRequestError({
              status: 422,
              code: 'freeze_rejected',
              reason: error.reason,
            });
          }
          throw error;
        }
      },
    },
  ];
}
