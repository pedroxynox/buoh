import { z } from 'zod';

import { auditEventStructuralSchema } from './audit.js';
import {
  BACKTEST_ERROR_CODES,
  backtestResultSchema,
  backtestSpecSchema,
  deriveBacktestId,
} from './backtest.js';
import { dataQualityIncidentTypeSchema } from './data-quality.js';
import { researchFreezeRejectionSchema, strategyDecisionRejectionSchema } from './evaluation.js';
import {
  conditionTypeSchema,
  limitUnitSchema,
  persistenceStageSchema,
  severitySchema,
  sourceResourceSchema,
} from './enums.js';
import { healthReportSchema } from './health.js';
import {
  deriveResearchDatasetSetId,
  deriveResearchSearchId,
  researchDatasetSetSchema,
  researchDocumentSha256,
  researchEngineNoteSchema,
  researchEngineStatusSchema,
  researchSearchSpecSchema,
  researchSearchSpecStructuralSchema,
  researchSearchSummarySchema,
  researchWeeklyReportSchema,
} from './research.js';
import {
  deriveResearchConfirmationId,
  researchConfirmationSpecSchema,
  researchConfirmationSummarySchema,
} from './research-confirmation.js';
import {
  conditionKeySchema,
  datasetIdSchema,
  decimalStringSchema,
  derivedEventIdSchema,
  isSortedUnique,
  nonEmptyStringSchema,
  nonNegativeIntegerSchema,
  sha256HexSchema,
  symbolSchema,
  utcTimestampMsSchema,
  uuidV7Schema,
} from './scalars.js';
import { derivActiveSymbolEntrySchema } from './source-catalog.js';
import {
  deriveStrategyVersionId,
  STRATEGY_MARKETS,
  STRATEGY_SYMBOLS,
  strategyDefinitionSchema,
} from './strategy-definition.js';

/**
 * Mensajes de la API de buoh (ADR-0019 §6; contratos de dominio, «Mensajes de la API»). Las rutas
 * van bajo `/api/v1/`, y la versión de un mensaje es la de su ruta: estos mensajes no llevan
 * `schema_version`. La API valida con ellos cada entrada y cada salida, y su OpenAPI se genera
 * desde ellos (`apps/api/generated/openapi.json`).
 */

/**
 * Códigos de error de la API, una lista cerrada. Cada PR de ADR-0019 §14 suma los que produce.
 * Los del esqueleto (PR 2):
 * - `invalid_request`: la petición no cumple su contrato (consulta, cuerpo o tipo de contenido), o
 *   el servidor HTTP la rechazó antes de llegar a una ruta;
 * - `not_found`: ninguna ruta atiende ese método y esa dirección;
 * - `internal`: un fallo del servidor, también una respuesta que no cumple su contrato.
 *
 * Los de los enlaces de alta y de restablecimiento (PR 4a):
 * - `csrf_rejected`: una petición que cambia algo sin el `Origin`, el `Sec-Fetch-Site` o el
 *   `Content-Type` de la propia web (ADR-0019 §2);
 * - `invalid_link`: el enlace no existe, venció, ya se usó o lo anuló otro más nuevo;
 * - `invalid_code`: el código de 6 cifras no corresponde al secreto TOTP del enlace;
 * - `password_rejected`: la contraseña nueva no cumple la política, con su motivo (§1);
 * - `rate_limited`: hay que esperar, con los segundos que faltan;
 * - `not_ready`: faltan las migraciones de la API (§7) y, en las rutas de datos (F2.4), también la
 *   credencial de lectura y, en las que leen R2, el token `api` (§8);
 * - `postgres_unavailable`: PostgreSQL no responde.
 *
 * Los de las sesiones y el inicio de sesión (PR 4b):
 * - `unauthenticated`: la petición necesita una sesión y no la trae, o la que trae no vale (§2);
 * - `invalid_credentials`: el nombre, la contraseña o el código no valen; la respuesta nunca dice
 *   cuál (§1);
 * - `credential_disabled`: la credencial está deshabilitada por sus 100 fallos; solo lo recibe quien
 *   acierta la contraseña y el código (§1).
 *
 * El de las lecturas de R2 de F2.4 (§8):
 * - `storage_unavailable`: el almacenamiento de objetos de la captura (R2) no responde; desde el PR 3c
 *   de ADR-0023, también el de `buoh-investigacion`.
 *
 * Los de las rutas del motor de investigación (ADR-0023 §5 y §6; PR 3b de su §14):
 * - `search_rejected`: los datasets publicados y verificados no dan la serie de una búsqueda, con
 *   su motivo (`RESEARCH_SEARCH_REJECTIONS`);
 * - `limit_reached`: la cuenta de la credencial ya registró sus 20 búsquedas del día UTC.
 *
 * El del resumen de una búsqueda (ADR-0023 §6; PR 3c de su §14):
 * - `summary_rejected`: el resumen no es el de su búsqueda, la búsqueda ya tiene otro, o sus listas
 *   no están en `buoh-investigacion` como dice, con su motivo (`RESEARCH_SUMMARY_REJECTIONS`).
 *
 * El de la repetición de una finalista (ADR-0024 §10; PR 5a de su §12):
 * - `backtest_rejected`: el backtest no es de una finalista de la búsqueda, con su serie y sus
 *   ventanas, ya está registrado de otra forma, o su `BacktestSpec` o su resultado no están en
 *   `permanente/` como dice, con su motivo (`RESEARCH_BACKTEST_REJECTIONS`).
 *
 * El de la confirmación en ticks de una búsqueda en velas (ADR-0033 §3 y §4; PR 3b1 de su §9):
 * - `confirmation_rejected`: la API no registra la confirmación o su resumen, con su motivo
 *   (`RESEARCH_CONFIRMATION_REJECTIONS`).
 *
 * Los de la evaluación de F2.8 (ADR-0025 §5 y §11):
 * - `freeze_rejected`: la API no registra la congelación, con su motivo
 *   (`RESEARCH_FREEZE_REJECTIONS`);
 * - `decision_rejected`: la API no aplica la aprobación o el rechazo del propietario, con su motivo
 *   (`STRATEGY_DECISION_REJECTIONS`).
 *
 * El de las acciones del propietario sobre una versión en `shadow` (ADR-0026 §4; PR 5 de su §13):
 * - `action_rejected`: la API no aplica la pausa, la reanudación o la retirada, con su motivo
 *   (`STRATEGY_ACTION_REJECTIONS`).
 */
export const API_ERROR_CODES = [
  'invalid_request',
  'not_found',
  'internal',
  'csrf_rejected',
  'invalid_link',
  'invalid_code',
  'password_rejected',
  'rate_limited',
  'not_ready',
  'postgres_unavailable',
  'unauthenticated',
  'invalid_credentials',
  'credential_disabled',
  'storage_unavailable',
  'search_rejected',
  'limit_reached',
  'summary_rejected',
  'backtest_rejected',
  'freeze_rejected',
  'decision_rejected',
  'action_rejected',
  'confirmation_rejected',
] as const;

export const apiErrorCodeSchema = z.enum(API_ERROR_CODES);

/**
 * Por qué se rechaza una contraseña nueva (ADR-0019 §1): menos de 15 caracteres o más de 128,
 * contados después de normalizarla a NFC; una contraseña común de la lista de bloqueo; o una que,
 * entera y sin distinguir mayúsculas, es una de las palabras del contexto: `buoh`, `deriv` o el
 * nombre de usuario con sus variantes. Como pide NIST, se compara la contraseña entera, nunca las
 * palabras que contiene.
 */
export const PASSWORD_REJECTION_REASONS = [
  'too_short',
  'too_long',
  'common_password',
  'context_words',
] as const;

export const passwordRejectionReasonSchema = z.enum(PASSWORD_REJECTION_REASONS);

const requestIdSchema = z.uuid();

/** Un error sin más campos que su código y el identificador de la petición. */
const plainErrorSchema = z.strictObject({
  code: z.enum([
    'invalid_request',
    'not_found',
    'internal',
    'csrf_rejected',
    'invalid_link',
    'invalid_code',
    'not_ready',
    'postgres_unavailable',
    'unauthenticated',
    'invalid_credentials',
    'credential_disabled',
    'storage_unavailable',
    'limit_reached',
  ]),
  request_id: requestIdSchema,
});

/** Hay que esperar: los segundos que faltan, de 1 a 3600, la espera más larga (ADR-0019 §1). */
const rateLimitedErrorSchema = z.strictObject({
  code: z.literal('rate_limited'),
  request_id: requestIdSchema,
  retry_after_seconds: z.number().int().min(1).max(3600),
});

/** La contraseña nueva no cumple la política, y la respuesta dice por qué (ADR-0019 §1). */
const passwordRejectedErrorSchema = z.strictObject({
  code: z.literal('password_rejected'),
  request_id: requestIdSchema,
  reason: passwordRejectionReasonSchema,
});

/**
 * Por qué los datasets no dan la serie de una búsqueda (ADR-0023 §6; ADR-0024 §4):
 * - `sequence_unknown`: una secuencia que no es de buoh;
 * - `sequence_mismatch`: una secuencia cuyos datos no son los de su serie (sus ticks o sus velas, y
 *   su símbolo), una serie sin ninguna con sus datos, o una serie sin las cotizaciones o los
 *   horarios (`lotes_cotizaciones` y `lotes_horarios`);
 * - `datasets_not_covered`: los datasets publicados y verificados en los dos modos, seguidos desde
 *   el segmento 0 de cada log y en logs consecutivos, no cubren el período o dejan un hueco entre
 *   las secuencias de una serie; o las cotizaciones o los horarios, que van enteros, no empiezan en
 *   su log 1, tienen un dataset sin verificar o un log que falta, o su último dataset, en el orden
 *   del log, se publicó antes del final del período (contratos de dominio, «Mensajes de la API»);
 * - `too_many_datasets`: el conjunto pasaría de 10 000 datasets.
 */
export const RESEARCH_SEARCH_REJECTIONS = [
  'datasets_not_covered',
  'sequence_mismatch',
  'sequence_unknown',
  'too_many_datasets',
] as const;

export const researchSearchRejectionSchema = z.enum(RESEARCH_SEARCH_REJECTIONS);

/** Los datasets no dan la serie de la búsqueda, con su motivo (ADR-0023 §6). */
const searchRejectedErrorSchema = z.strictObject({
  code: z.literal('search_rejected'),
  request_id: requestIdSchema,
  reason: researchSearchRejectionSchema,
});

/**
 * Por qué la API no registra el resumen de una búsqueda (ADR-0023 §6 y §7):
 * - `already_summarized`: la búsqueda ya tiene otro resumen; cada una tiene uno solo;
 * - `list_invalid`: el manifiesto de una lista pasa de 1 MiB, su SHA-256 no es su nombre, o no es un
 *   `ResearchCandidateList` válido en JCS;
 * - `list_mismatch`: el manifiesto de una lista es de otra búsqueda, de otra serie o tiene otro
 *   número de filas que el resumen;
 * - `list_missing`: el manifiesto de una lista no está en el prefijo que dice el resumen;
 * - `part_missing`: una parte de una lista no está en ese prefijo, o tiene otro tamaño que el de su
 *   manifiesto;
 * - `summary_mismatch`: el resumen es de otra búsqueda, no tiene sus series en su orden o es de otra
 *   versión del motor (`researchSummaryMismatches`).
 */
export const RESEARCH_SUMMARY_REJECTIONS = [
  'already_summarized',
  'list_invalid',
  'list_mismatch',
  'list_missing',
  'part_missing',
  'summary_mismatch',
] as const;

export const researchSummaryRejectionSchema = z.enum(RESEARCH_SUMMARY_REJECTIONS);

/** La API no registra el resumen de la búsqueda, con su motivo (ADR-0023 §6). */
const summaryRejectedErrorSchema = z.strictObject({
  code: z.literal('summary_rejected'),
  request_id: requestIdSchema,
  reason: researchSummaryRejectionSchema,
});

/**
 * Por qué la API no registra la repetición de una finalista (ADR-0024 §10; PR 5a de su §12) o, desde
 * el PR 3b2 de ADR-0033 §9, la de la versión en ticks de una finalista que cita su confirmación
 * (ADR-0033 §4), donde la búsqueda es su confirmación: su conjunto de datasets, sus ventanas, su
 * ejecución y las versiones en ticks de las filas de su resumen:
 * - `already_registered`: ese backtest ya está registrado, con otra búsqueda, otra confirmación,
 *   otro resultado u otra paridad; cada uno se registra una sola vez;
 * - `confirmation_not_summarized`: la confirmación no tiene su resumen, que nombra las versiones en
 *   ticks de sus finalistas;
 * - `execution_mismatch`: sus supuestos de ejecución no son los de la búsqueda ni los de una de sus
 *   cuatro variantes, o una variante no es de la ventana de validación (ADR-0024 §6);
 * - `not_a_finalist`: su versión de la estrategia no es una finalista del resumen de la búsqueda
 *   o, con una confirmación, la versión en ticks de una fila del resumen de la confirmación;
 * - `parity_invalid`: la paridad no es `match` o `mismatch` en un backtest terminado sin variante,
 *   o no es `not_compared` en una variante o en un backtest fallido;
 * - `part_missing`: una parte del resultado no está en `permanente/`, o tiene otro tamaño que el de
 *   su manifiesto;
 * - `result_invalid`: el resultado pasa de 1 MiB, su SHA-256 no es su nombre, o no es un
 *   `BacktestResult` válido en JCS;
 * - `result_mismatch`: el resultado es de otro backtest, o no corrió en el VPS;
 * - `result_missing`: el resultado no está en `permanente/`;
 * - `search_not_summarized`: la búsqueda no tiene su resumen, que nombra sus finalistas;
 * - `series_mismatch`: una secuencia de su serie no es del conjunto de datasets de la búsqueda, o
 *   sus datasets no son de esa secuencia del conjunto, en su orden;
 * - `spec_invalid`: el `BacktestSpec` pasa de 1 MiB, su SHA-256 no es su nombre, o no es un
 *   `BacktestSpec` válido en JCS;
 * - `spec_missing`: el `BacktestSpec` no está en `permanente/`;
 * - `window_mismatch`: su ventana no está dentro de la de entrenamiento ni de la de validación de
 *   la búsqueda, o sus indicadores empiezan antes que su serie.
 */
export const RESEARCH_BACKTEST_REJECTIONS = [
  'already_registered',
  'confirmation_not_summarized',
  'execution_mismatch',
  'not_a_finalist',
  'parity_invalid',
  'part_missing',
  'result_invalid',
  'result_mismatch',
  'result_missing',
  'search_not_summarized',
  'series_mismatch',
  'spec_invalid',
  'spec_missing',
  'window_mismatch',
] as const;

export const researchBacktestRejectionSchema = z.enum(RESEARCH_BACKTEST_REJECTIONS);

/** La API no registra la repetición de la finalista, con su motivo (ADR-0024 §10). */
const backtestRejectedErrorSchema = z.strictObject({
  code: z.literal('backtest_rejected'),
  request_id: requestIdSchema,
  reason: researchBacktestRejectionSchema,
});

/**
 * Por qué la API no registra una confirmación o su resumen (ADR-0033 §3 y §4; PR 3b1 de su §9). Al
 * registrar la confirmación, en el orden en que se comprueban:
 * - `already_confirmed`: la búsqueda en velas ya tiene otra confirmación; cada una tiene una sola;
 * - `search_not_summarized`: la búsqueda no tiene su resumen, que nombra sus finalistas;
 * - `confirmation_mismatch`: la confirmación no es de su búsqueda, la búsqueda no es del oro sobre
 *   `deriv_candles` de la versión 1.1.0 del motor o posterior, o no tiene su período, sus ventanas,
 *   sus supuestos de ejecución o la serie de ticks de su serie del mercado
 *   (`researchConfirmationMismatches`);
 * - `not_confirmable`: la PBO de la búsqueda pasa de 0,5, o uno de sus controles no se calculó;
 * - `finalists_mismatch`: los números no son todas las finalistas del resumen, en su orden;
 * - `list_mismatch`: el SHA-256 de un manifiesto no es el del resumen, o el manifiesto de la copia es
 *   de otra búsqueda, de otra serie o tiene otro número de filas;
 * - `list_missing`, `list_invalid` y `part_missing`: la copia de una lista no está en `permanente/`
 *   como dice, como en `RESEARCH_SUMMARY_REJECTIONS`.
 *
 * Los datasets que no dan la serie de ticks se rechazan después, con `search_rejected` y su motivo,
 * como al registrar una búsqueda. Al registrar el resumen:
 * - `already_summarized`: la confirmación ya tiene otro resumen; cada una tiene uno solo;
 * - `summary_mismatch`: el resumen es de otra confirmación, no tiene sus finalistas en su orden o es
 *   de otra versión del motor (`researchConfirmationSummaryMismatches`);
 * - `definition_missing`: la versión en ticks de una finalista no está en `permanente/estrategias/`,
 *   por el SHA-256 de su JCS, que es su huella;
 * - `definition_invalid`: esa definición pasa de 1 MiB, su SHA-256 no es su nombre, o no es una
 *   `StrategyDefinition` válida en JCS;
 * - `version_mismatch`: esa definición no es la versión en ticks de la finalista de ese número
 *   (`deriveCandleVersion` no da su huella).
 */
export const RESEARCH_CONFIRMATION_REJECTIONS = [
  'already_confirmed',
  'already_summarized',
  'confirmation_mismatch',
  'definition_invalid',
  'definition_missing',
  'finalists_mismatch',
  'list_invalid',
  'list_mismatch',
  'list_missing',
  'not_confirmable',
  'part_missing',
  'search_not_summarized',
  'summary_mismatch',
  'version_mismatch',
] as const;

export const researchConfirmationRejectionSchema = z.enum(RESEARCH_CONFIRMATION_REJECTIONS);

/** La API no registra la confirmación o su resumen, con su motivo (ADR-0033 §3 y §4). */
const confirmationRejectedErrorSchema = z.strictObject({
  code: z.literal('confirmation_rejected'),
  request_id: requestIdSchema,
  reason: researchConfirmationRejectionSchema,
});

/** La API no registra la congelación, con su motivo (ADR-0025 §5). */
const freezeRejectedErrorSchema = z.strictObject({
  code: z.literal('freeze_rejected'),
  request_id: requestIdSchema,
  reason: researchFreezeRejectionSchema,
});

/** La API no aplica la decisión del propietario, con su motivo (ADR-0025 §11). */
const decisionRejectedErrorSchema = z.strictObject({
  code: z.literal('decision_rejected'),
  request_id: requestIdSchema,
  reason: strategyDecisionRejectionSchema,
});

/**
 * Por qué la API no aplica una acción del propietario sobre una versión (ADR-0026 §4; PR 5 de su
 * §13), en el orden en que se comprueban: `not_shadow`, la versión no está en `shadow`, sino
 * congelada; `retired`, ya está retirada; `already_paused`, pausar una ya pausada;
 * `engine_status_unavailable`, reanudar sin un estado del motor de señales de los últimos 3 minutos
 * que nombre la versión; `integrity_pending`, reanudar con un incidente de integridad abierto cuya
 * comprobación todavía no vuelve a pasar, o con uno que el motor escribió desde el principio del
 * minuto de ese estado, que puede no haberlo visto; y `not_stopped`, reanudar una versión en
 * `active` que el motor no tiene detenida por una causa que vuelve solo a mano.
 */
export const STRATEGY_ACTION_REJECTIONS = [
  'not_shadow',
  'retired',
  'already_paused',
  'engine_status_unavailable',
  'integrity_pending',
  'not_stopped',
] as const;

export const strategyActionRejectionSchema = z.enum(STRATEGY_ACTION_REJECTIONS);

/** La API no aplica la acción del propietario, con su motivo (ADR-0026 §4). */
const actionRejectedErrorSchema = z.strictObject({
  code: z.literal('action_rejected'),
  request_id: requestIdSchema,
  reason: strategyActionRejectionSchema,
});

/**
 * El cuerpo de toda respuesta de error: el código y el identificador de la petición, nunca el
 * mensaje de un error interno ni su traza. `rate_limited` lleva además los segundos que faltan;
 * `password_rejected`, `search_rejected`, `summary_rejected`, `backtest_rejected`,
 * `freeze_rejected`, `decision_rejected`, `action_rejected` y `confirmation_rejected`, su motivo.
 */
export const apiErrorSchema = z
  .strictObject({
    error: z.discriminatedUnion('code', [
      plainErrorSchema,
      rateLimitedErrorSchema,
      passwordRejectedErrorSchema,
      searchRejectedErrorSchema,
      summaryRejectedErrorSchema,
      backtestRejectedErrorSchema,
      freezeRejectedErrorSchema,
      decisionRejectedErrorSchema,
      actionRejectedErrorSchema,
      confirmationRejectedErrorSchema,
    ]),
  })
  .meta({ id: 'ApiError', title: 'ApiError' });

/** La respuesta de `GET /api/salud` cuando el proceso responde (ADR-0019 §7). */
export const apiHealthSchema = z
  .strictObject({
    status: z.literal('ok'),
  })
  .meta({ id: 'ApiHealth', title: 'ApiHealth' });

/**
 * El nombre de usuario de una cuenta (ADR-0019 §3): de 3 a 32 caracteres entre minúsculas sin
 * acentos, cifras, `-` y `_`.
 */
export const usernameSchema = z.string().regex(/^[a-z0-9_-]{3,32}$/u);

/**
 * El token de un enlace de alta o de restablecimiento: 32 bytes aleatorios en base64url, sin
 * relleno. Son 43 caracteres, y el último solo lleva 4 bits seguidos de dos ceros, así que es uno
 * de los 16 caracteres cuyo valor es múltiplo de 4: así cada token tiene una sola escritura.
 */
export const linkTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u);

/** Para qué sirve un enlace: dar de alta la cuenta o restablecer su credencial (ADR-0019 §3). */
export const linkPurposeSchema = z.enum(['enrollment', 'reset']);

/** Un código de 6 cifras de la app de autenticación (TOTP, ADR-0019 §1). */
export const totpCodeSchema = z.string().regex(/^[0-9]{6}$/u);

/** El secreto TOTP en base32 (RFC 4648), sin relleno: 20 bytes son 32 caracteres. */
const totpSecretSchema = z.string().regex(/^[A-Z2-7]{32}$/u);

/** `POST /api/v1/enlace/secreto`: pide un secreto TOTP nuevo para un enlace (ADR-0019 §3). */
export const linkSecretRequestSchema = z
  .strictObject({ token: linkTokenSchema })
  .meta({ id: 'LinkSecretRequest', title: 'LinkSecretRequest' });

/**
 * La respuesta de `POST /api/v1/enlace/secreto`: el secreto TOTP nuevo, una sola vez, en texto y en
 * la URI `otpauth://` que lee la app de autenticación, con el propósito del enlace, su cuenta y su
 * vencimiento. La URI repite exactamente el usuario y el secreto, con SHA-1, 6 cifras y pasos de
 * 30 s (ADR-0019 §1).
 */
export const linkSecretSchema = z
  .strictObject({
    purpose: linkPurposeSchema,
    username: usernameSchema,
    expires_at_utc: utcTimestampMsSchema,
    totp: z.strictObject({
      secret: totpSecretSchema,
      uri: z.string().startsWith('otpauth://totp/buoh:'),
    }),
  })
  .superRefine((value, context) => {
    if (value.totp.uri !== totpUri(value.username, value.totp.secret)) {
      context.addIssue({
        code: 'custom',
        message: 'La URI no corresponde al usuario y al secreto.',
        path: ['totp', 'uri'],
      });
    }
  })
  .meta({ id: 'LinkSecret', title: 'LinkSecret' });

/**
 * La URI `otpauth://` de un secreto TOTP de buoh, con el formato de las apps de autenticación
 * (*Key Uri Format*): la etiqueta `buoh:<usuario>`, el emisor y los parámetros de ADR-0019 §1.
 */
export function totpUri(username: string, secret: string): string {
  return `otpauth://totp/buoh:${username}?secret=${secret}&issuer=buoh&algorithm=SHA1&digits=6&period=30`;
}

/**
 * La contraseña que llega en una petición: el uso de un enlace (`POST /api/v1/enlace`) y el inicio
 * de sesión (`POST /api/v1/sesion`). Admite hasta 1024 caracteres, contados por punto de código,
 * como en Zod y en el JSON Schema, y tiene que ser texto Unicode bien formado: un sustituto suelto
 * se convertiría en otro carácter al pasar a UTF-8. La política de §1, con su motivo, decide después
 * si vale (en el alta y el restablecimiento), y en el inicio de sesión solo cuenta si acierta.
 */
export const passwordFieldSchema = z
  .string()
  .min(1)
  .max(1024)
  .refine((value) => value.isWellFormed(), 'La contraseña debe ser texto Unicode bien formado.');

/**
 * `POST /api/v1/enlace`: usa el enlace con la contraseña nueva y un código del último secreto TOTP
 * que dio `POST /api/v1/enlace/secreto` (ADR-0019 §3).
 */
export const linkUseRequestSchema = z
  .strictObject({
    token: linkTokenSchema,
    password: passwordFieldSchema,
    code: totpCodeSchema,
  })
  .meta({ id: 'LinkUseRequest', title: 'LinkUseRequest' });

/** La respuesta de `POST /api/v1/enlace`: la cuenta quedó dada de alta o su credencial, restablecida. */
export const linkUseSchema = z
  .strictObject({
    result: z.enum(['account_enrolled', 'credential_reset']),
  })
  .meta({ id: 'LinkUse', title: 'LinkUse' });

// --- PR 4b: sesiones, cierre y auditoría (ADR-0019 §2 y §5) ---

/** El token CSRF de una sesión: el HMAC-SHA-256 de su identificador, en hexadecimal (ADR-0019 §2). */
export const csrfTokenSchema = z.string().regex(/^[0-9a-f]{64}$/u);

/**
 * `POST /api/v1/sesion`: inicia sesión con el nombre de usuario, la contraseña y un código de 6
 * cifras (ADR-0019 §1 y §2), los tres en el mismo formulario. Ante cualquier dato incorrecto, la
 * respuesta es siempre `invalid_credentials`, sin decir cuál falló.
 */
export const sessionLoginRequestSchema = z
  .strictObject({
    username: usernameSchema,
    password: passwordFieldSchema,
    code: totpCodeSchema,
  })
  .meta({ id: 'SessionLoginRequest', title: 'SessionLoginRequest' });

/**
 * La respuesta del inicio de sesión y de `GET /api/v1/sesion`: el token CSRF de la sesión, que la
 * web manda en `X-CSRF-Token` en cada petición que cambia algo (ADR-0019 §2). El identificador de la
 * sesión no va aquí: viaja en la cookie `__Host-Http-buoh_sesion`, que el navegador no deja leer
 * desde JavaScript. La web lo recupera con `GET /api/v1/sesion` al abrir cada página.
 */
export const sessionInfoSchema = z
  .strictObject({ csrf_token: csrfTokenSchema })
  .meta({ id: 'SessionInfo', title: 'SessionInfo' });

/** El cuerpo vacío de una petición que solo necesita la sesión y el token CSRF (los cierres). */
export const emptyRequestSchema = z
  .strictObject({})
  .meta({ id: 'EmptyRequest', title: 'EmptyRequest' });

/**
 * La respuesta de un cierre: cuántas sesiones se cerraron (ADR-0019 §2). «Cerrar sesión» cierra la
 * actual (1), y «Cerrar las demás sesiones», las otras (de 0 a 9).
 */
export const sessionsClosedResultSchema = z
  .strictObject({ closed: z.number().int().min(0).max(1000) })
  .meta({ id: 'SessionsClosedResult', title: 'SessionsClosedResult' });

/**
 * La respuesta de `GET /api/v1/auditoria`: las entradas de la cuenta de la sesión, de la más nueva a
 * la más vieja (ADR-0019 §5). Nunca trae entradas sin cuenta ni las de otra cuenta.
 */
export const auditEventsResponseSchema = z
  .strictObject({ events: z.array(auditEventStructuralSchema) })
  .meta({ id: 'AuditEvents', title: 'AuditEvents' });

// --- F2.4: las lecturas del sistema de datos (ADR-0019 §8) ---

/** El mayor número de un log de producción: seis cifras (ADR-0018 §6). */
const MAX_LOG_NUMBER = 999_999;

/**
 * Un código saneado de un informe de `buoh-operaciones` (ADR-0018 §11): letras, cifras, `_`, `.` y
 * `-`, de 1 a 64, como `child_timeout`, `health_command_failed`, `ConfigError` o un SQLSTATE. Nunca
 * un mensaje.
 */
const operationsCodeSchema = z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/u);

/**
 * La respuesta de `GET /api/v1/datos/salud` (ADR-0019 §8): la salud de los datos, la última
 * observación que guardó `buoh-operaciones` en el log activo, con la hora en que la guardó, para que
 * se vea su frescura. La API no ejecuta `data:health`.
 * - `log`: el número del log activo, o `null` si no hay ninguno; entonces tampoco hay observación.
 * - `observation`: la última del log activo, o `null` si todavía no tiene ninguna, como justo
 *   después del corte semanal. Si la última falló, una anterior que terminó no la sustituye.
 *   - `completed` lleva el `HealthReport`, que puede no ser `healthy`, y las alertas que dejó
 *     `data:health`, con su evento y su motivo saneados: son la causa de un `paused` o un `failed`
 *     cuando no pudo observar el log, como `data_health_storage_unavailable`.
 *   - `failed` lleva el motivo por el que la salud no se pudo observar y, con
 *     `health_command_failed`, el código de la línea de error de `data:health`, o `null`.
 */
export const dataHealthSchema = z
  .strictObject({
    log: z.number().int().min(1).max(MAX_LOG_NUMBER).nullable(),
    observation: z
      .discriminatedUnion('status', [
        z.strictObject({
          status: z.literal('completed'),
          observed_at_utc: utcTimestampMsSchema,
          // El esquema con sus reglas: el OpenAPI lo nombra HealthReport, como el estructural.
          report: healthReportSchema,
          alerts: z.array(
            z.strictObject({
              event: operationsCodeSchema,
              reason: operationsCodeSchema.nullable(),
            }),
          ),
        }),
        z.strictObject({
          status: z.literal('failed'),
          observed_at_utc: utcTimestampMsSchema,
          reason: operationsCodeSchema,
          code: operationsCodeSchema.nullable(),
        }),
      ])
      .nullable(),
  })
  .superRefine((value, context) => {
    if (value.log === null && value.observation !== null) {
      context.addIssue({
        code: 'custom',
        message: 'Sin log activo no hay observación.',
        path: ['observation'],
      });
    }
  })
  .meta({ id: 'DataHealth', title: 'DataHealth' });

/**
 * La ventana más larga del gráfico, en horas (ADR-0019 §8): la fija la medición de la memoria de la
 * API de F2.4 (`docs/operacion/evidencia-memoria-f2-4.md`).
 */
export const DATA_CHART_MAX_HOURS = 24;

/** Las horas de una ventana, de 1 a `DATA_CHART_MAX_HOURS`, como llegan en la consulta: texto. */
const HOURS_PATTERN = /^(?:[1-9]|1[0-9]|2[0-4])$/u;

/**
 * Los símbolos del gráfico (ADR-0019 §8): R_100 y el oro, los dos que captura `ingest` (ADR-0021
 * §5). Sin `symbol` en la consulta, el gráfico es el de R_100, como antes de que hubiera elección.
 */
export const DATA_CHART_SYMBOLS = ['R_100', 'frxXAUUSD'] as const;
export type DataChartSymbol = (typeof DATA_CHART_SYMBOLS)[number];

/**
 * La ventana más larga de cada símbolo, en horas. R_100 manda un tick cada 2 s y llega a
 * `DATA_CHART_MAX_HOURS`, la medida (`docs/operacion/evidencia-memoria-f2-4.md`). El oro manda como
 * mucho uno por segundo mientras cotiza (ADR-0021 §6), así que sus 12 horas traen como mucho los
 * mismos ticks que las 24 de R_100, y la memoria del gráfico no pasa de la medida.
 */
export const DATA_CHART_SYMBOL_MAX_HOURS: Readonly<Record<DataChartSymbol, number>> = {
  R_100: DATA_CHART_MAX_HOURS,
  frxXAUUSD: 12,
};

/**
 * `GET /api/v1/datos/grafico?hours=<n>&symbol=<s>`: las últimas `n` horas de `s`, de 1 a la ventana
 * más larga del símbolo (`DATA_CHART_SYMBOL_MAX_HOURS`). Sin `symbol`, R_100.
 */
export const dataChartQuerySchema = z
  .strictObject({
    hours: z.string().regex(HOURS_PATTERN),
    symbol: z.enum(DATA_CHART_SYMBOLS).default('R_100'),
  })
  .superRefine((value, context) => {
    if (Number(value.hours) > DATA_CHART_SYMBOL_MAX_HOURS[value.symbol]) {
      context.addIssue({
        code: 'custom',
        message: 'La ventana pasa de la más larga de su símbolo.',
        path: ['hours'],
      });
    }
  });

/** La ventana más larga del gráfico de `symbol`, o la de todos si no es uno del gráfico. */
export function dataChartMaxHours(symbol: string): number {
  return Object.hasOwn(DATA_CHART_SYMBOL_MAX_HOURS, symbol)
    ? DATA_CHART_SYMBOL_MAX_HOURS[symbol as DataChartSymbol]
    : DATA_CHART_MAX_HOURS;
}

const HOUR_MS = 3_600_000;

const chartCauses = ['connection_lost', 'capture_stopped'] as const;
const chartHistories = ['recovered', 'partial', 'unavailable', 'pending', 'not_requested'] as const;

/**
 * Un hueco del gráfico (ADR-0019 §8; concepto de interfaz §9): un período sin ticks del flujo que el
 * log registra, del high-watermark + 1 ms al primer tick posterior − 1 ms, o sin fin (`to_utc`
 * `null`) si todavía no llegó ninguno.
 * - `connection_lost`: tras un cierre no pedido. `history` dice qué trajo la historia: `recovered`,
 *   con los ticks que faltan en `recovered_ticks`, que el gráfico no dibuja; `partial` o
 *   `unavailable`, sin resolver, con el motivo de su `event_gap_unresolved` en `reason`; o `pending`,
 *   todavía sin resultado.
 * - `capture_stopped`: tras un cierre pedido, como el de un despliegue. Con reglas anteriores a las
 *   5.0.0, como las de los perfiles de medición y v1, `history` es `not_requested`, porque no se
 *   recupera; con las 5.0.0, las del perfil v2, dice lo que trajo su historia, como el de
 *   `connection_lost` (ADR-0031 §7).
 */
const chartGapSchema = z
  .strictObject({
    from_utc: utcTimestampMsSchema,
    to_utc: utcTimestampMsSchema.nullable(),
    cause: z.enum(chartCauses),
    history: z.enum(chartHistories),
    reason: operationsCodeSchema.nullable(),
    recovered_ticks: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
  })
  .superRefine((value, context) => {
    const issue = (message: string, path: string) => {
      context.addIssue({ code: 'custom', message, path: [path] });
    };
    if (value.history === 'not_requested' && value.cause !== 'capture_stopped') {
      issue('Solo una parada pedida puede no pedir la historia.', 'history');
    }
    const unresolved = value.history === 'partial' || value.history === 'unavailable';
    if ((value.reason !== null) !== unresolved) {
      issue('Solo un hueco sin resolver lleva su motivo.', 'reason');
    }
    const recovered = value.history === 'recovered' || value.history === 'partial';
    if ((value.recovered_ticks !== null) !== recovered) {
      issue('Solo la historia que trajo ticks los cuenta.', 'recovered_ticks');
    }
    if (value.to_utc === null) {
      if (value.history !== 'pending' && value.history !== 'not_requested') {
        issue('Solo un hueco que sigue no tiene fin.', 'to_utc');
      }
    } else if (value.to_utc < value.from_utc) {
      issue('El hueco termina antes de empezar.', 'to_utc');
    }
  });

/**
 * La respuesta de `GET /api/v1/datos/grafico` (ADR-0019 §8): el gráfico de `symbol` en las últimas
 * horas del log activo de su secuencia (ADR-0021 §1), de `from_utc` a `to_utc`, la hora de la
 * lectura, como mucho la ventana más larga del símbolo (`dataChartMaxHours`).
 * - `log`: el número del log activo de la secuencia, o `null` si no hay ninguno; entonces no hay
 *   ticks ni huecos. Cada secuencia cuenta sus logs desde 1.
 * - `log_started_at_utc`: la hora del primer evento del log, o `null` si está vacío: antes de ella la
 *   ventana no tiene datos, como justo después del corte semanal.
 * - `ticks`: un tick por instante, en orden, cada uno a `offsets_ms` milisegundos de `from_utc`, con
 *   su cotización en decimal canónico en `quotes`, en la misma posición.
 * - `gaps`: los huecos que tocan la ventana, aunque empiecen antes, en orden de inicio.
 */
export const dataChartSchema = z
  .strictObject({
    log: z.number().int().min(1).max(MAX_LOG_NUMBER).nullable(),
    source: nonEmptyStringSchema,
    symbol: symbolSchema,
    from_utc: utcTimestampMsSchema,
    to_utc: utcTimestampMsSchema,
    log_started_at_utc: utcTimestampMsSchema.nullable(),
    ticks: z.strictObject({
      offsets_ms: z.array(
        z
          .number()
          .int()
          .min(0)
          .max(DATA_CHART_MAX_HOURS * HOUR_MS),
      ),
      quotes: z.array(decimalStringSchema),
    }),
    gaps: z.array(chartGapSchema),
  })
  .superRefine((value, context) => {
    const issue = (message: string, path: readonly (number | string)[]) => {
      context.addIssue({ code: 'custom', message, path: [...path] });
    };
    const length = Date.parse(value.to_utc) - Date.parse(value.from_utc);
    const maximum = dataChartMaxHours(value.symbol) * HOUR_MS;
    if (length <= 0 || length % HOUR_MS !== 0 || length > maximum) {
      issue('La ventana dura horas enteras, de 1 a la máxima de su símbolo.', ['to_utc']);
    }
    const { offsets_ms: offsets, quotes } = value.ticks;
    if (offsets.length !== quotes.length) {
      issue('Cada tick tiene su hora y su cotización.', ['ticks', 'quotes']);
    }
    if (offsets.some((offset, index) => index > 0 && offset <= (offsets[index - 1] ?? -1))) {
      issue('Un tick por instante, en orden.', ['ticks', 'offsets_ms']);
    }
    if (offsets.some((offset) => offset > length)) {
      issue('Los ticks están dentro de la ventana.', ['ticks', 'offsets_ms']);
    }
    if (value.log === null) {
      if (offsets.length > 0 || value.gaps.length > 0 || value.log_started_at_utc !== null) {
        issue('Sin log activo no hay datos.', ['log']);
      }
    }
    for (const [index, gap] of value.gaps.entries()) {
      if (gap.from_utc > value.to_utc || (gap.to_utc !== null && gap.to_utc < value.from_utc)) {
        issue('Un hueco toca la ventana.', ['gaps', index]);
      }
      const previous = value.gaps[index - 1];
      if (previous !== undefined && previous.from_utc > gap.from_utc) {
        issue('Los huecos van en orden de inicio.', ['gaps', index]);
      }
    }
  })
  .meta({ id: 'DataChart', title: 'DataChart' });

/**
 * La respuesta de `GET /api/v2/datos/catalogo` (ADR-0019 §8): la última versión del catálogo de
 * Deriv en el log activo (ADR-0012 §7), con su número, que cuenta desde 1 en cada log, la hora en
 * que llegó y sus entradas, en orden de símbolo y con los nombres y valores oficiales. Las entradas
 * son las de `SourceCatalogSnapshot` 2.0.0, sin `underlying_symbol_type`, también las de una
 * versión 1.0.0 guardada, y `content_sha256` es el de la versión guardada. Quitar ese campo es un
 * cambio incompatible, que llevó el mensaje de `/api/v1/` a `/api/v2/` (ADR-0019 §6).
 * - `log`: el número del log activo, o `null` si no hay ninguno; entonces tampoco hay catálogo.
 * - `catalog`: `null` si el log todavía no tiene ninguna versión, como justo después del corte
 *   semanal, sin mirar la del log anterior.
 */
export const dataCatalogSchema = z
  .strictObject({
    log: z.number().int().min(1).max(MAX_LOG_NUMBER).nullable(),
    catalog: z
      .strictObject({
        source: nonEmptyStringSchema,
        version: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
        received_at_utc: utcTimestampMsSchema,
        source_schema_release: nonEmptyStringSchema,
        content_sha256: sha256HexSchema,
        entries: z.array(derivActiveSymbolEntrySchema).min(1),
      })
      .nullable(),
  })
  .superRefine((value, context) => {
    if (value.log === null && value.catalog !== null) {
      context.addIssue({
        code: 'custom',
        message: 'Sin log activo no hay catálogo.',
        path: ['catalog'],
      });
    }
    if (
      value.catalog !== null &&
      !isSortedUnique(value.catalog.entries.map((entry) => entry.underlying_symbol))
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Las entradas van en orden de símbolo, sin repetir.',
        path: ['catalog', 'entries'],
      });
    }
  })
  .meta({ id: 'DataCatalog', title: 'DataCatalog' });

/**
 * Cuántos eventos de datos devuelve como mucho `GET /api/v2/datos/eventos` de cada secuencia, los
 * más recientes (ADR-0019 §8; ADR-0021 §5). Producción guarda unos 110 a la semana en los logs de
 * R_100 (2026-11-12), así que caben los de unas dos.
 */
export const DATA_EVENTS_LIMIT = 200;

const logNumberSchema = z.number().int().min(1).max(MAX_LOG_NUMBER);

/**
 * El nombre de una secuencia de logs (ADR-0021 §1), como lo guarda `dataset_log_ranges.sequence`:
 * el símbolo de una secuencia en vivo, como `R_100` o `frxXAUUSD`, o el nombre de una por lotes,
 * como `lotes_velas`. Con el mismo formato que admite esa columna.
 */
const logSequenceNameSchema = z.string().regex(/^[A-Za-z0-9_]{1,64}$/u);
const positiveCountSchema = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

/** Lo que llevan todos los eventos de datos: el log donde está, su hora UTC y su fuente. */
const dataEventBase = {
  log: logNumberSchema,
  at_utc: utcTimestampMsSchema,
  source: nonEmptyStringSchema,
};

/** Una versión nueva del catálogo de la fuente (ADR-0012 §7), que cuenta desde 1 en cada log. */
const catalogVersionEventSchema = z.strictObject({
  ...dataEventBase,
  kind: z.literal('catalog_version'),
  version: positiveCountSchema,
  snapshot_id: derivedEventIdSchema,
  content_sha256: sha256HexSchema,
  entry_count: positiveCountSchema,
});

/**
 * La publicación de un dataset (ADR-0004 §8): su `PublishedManifestRecord`, por su identificador.
 * Desde el 6b de F2.4 sale de `buoh_datasets` (ADR-0020 §10), y su `log` es el del dataset
 * (`dataset_log_ranges`): los datasets no vencen, así que puede ser un log que ya no se lee.
 */
const publicationEventSchema = z.strictObject({
  ...dataEventBase,
  kind: z.literal('publication'),
  dataset_id: datasetIdSchema,
  publication_id: uuidV7Schema,
  state: z.enum(['active', 'superseded']),
});

const incidentBase = {
  ...dataEventBase,
  kind: z.literal('incident'),
  incident_id: derivedEventIdSchema,
  severity: severitySchema,
  symbol: symbolSchema.nullable(),
};

/**
 * Una incidencia del log, con su evidencia, la de su `DataQualityIncident`: las del registro
 * operativo, `persistence_unavailable` y `source_limit_exceeded`, y las de las respuestas pedidas,
 * `invalid_source_frame` (ADR-0012 §6). Sus motivos son códigos saneados, nunca un mensaje.
 */
const incidentEventSchema = z.discriminatedUnion('incident_type', [
  z.strictObject({
    ...incidentBase,
    incident_type: z.literal('persistence_unavailable'),
    evidence: z.strictObject({ stage: persistenceStageSchema, reason: operationsCodeSchema }),
  }),
  z.strictObject({
    ...incidentBase,
    incident_type: z.literal('source_limit_exceeded'),
    evidence: z.strictObject({
      resource: sourceResourceSchema,
      unit: limitUnitSchema,
      observed_value: nonNegativeIntegerSchema,
      maximum_value: nonNegativeIntegerSchema,
    }),
  }),
  z.strictObject({
    ...incidentBase,
    incident_type: z.literal('invalid_source_frame'),
    evidence: z.strictObject({ reason: operationsCodeSchema, raw_payload_sha256: sha256HexSchema }),
  }),
]);

/**
 * La apertura o la resolución de una condición del registro operativo (`OperationalConditionEvent`):
 * las dos comparten `condition_key`, y solo la resolución lleva su motivo.
 */
const conditionEventSchema = z.strictObject({
  ...dataEventBase,
  kind: z.literal('condition'),
  condition_event_id: derivedEventIdSchema,
  condition_key: conditionKeySchema,
  condition_type: conditionTypeSchema,
  symbol: symbolSchema.nullable(),
  action: z.enum(['opened', 'resolved']),
  resolution_reason: operationsCodeSchema.nullable(),
});

const dataEventSchema = z.discriminatedUnion('kind', [
  catalogVersionEventSchema,
  publicationEventSchema,
  incidentEventSchema,
  conditionEventSchema,
]);

/**
 * Los eventos de datos de una secuencia de logs (ADR-0021 §5):
 * - `sequence`: su nombre.
 * - `logs`: sus logs leídos, de mayor a menor número, sin repetir. Cada evento que no es una
 *   publicación es de uno de ellos. Hoy solo se leen los de R_100 (ADR-0019 §8), así que en las
 *   demás secuencias está vacía y sus eventos son las publicaciones de sus datasets.
 * - `events`: los `DATA_EVENTS_LIMIT` más recientes como mucho, del más nuevo al más viejo.
 * - `truncated`: si quedaron fuera otros más viejos.
 */
const dataEventsSequenceSchema = z.strictObject({
  sequence: logSequenceNameSchema,
  logs: z.array(logNumberSchema),
  events: z.array(dataEventSchema).max(DATA_EVENTS_LIMIT),
  truncated: z.boolean(),
});

/**
 * La respuesta de `GET /api/v2/datos/eventos` (ADR-0019 §5 y §8; ADR-0021 §5): los eventos de datos
 * que guardan los logs que no han vencido, para la sección Auditoría, agrupados por la secuencia de
 * su log, para que los de unas secuencias no tapen los de otras. Siguen en su log y se borran con
 * él, a los 30 días de su última escritura (ADR-0018 §7). Las publicaciones, desde el 6b de F2.4,
 * salen de `buoh_datasets` y no vencen (ADR-0020 §6 y §10), cada una en la secuencia de su dataset.
 * Las secuencias van por su nombre, en el orden de las unidades UTF-16 y sin repetir, y solo está la
 * que tiene algún log leído o algún evento. Desde el PR 5e de ADR-0021 sustituye a
 * `GET /api/v1/datos/eventos`, que no nombraba la secuencia (ADR-0019 §6).
 */
export const dataEventsSchema = z
  .strictObject({ sequences: z.array(dataEventsSequenceSchema) })
  .superRefine((value, context) => {
    const issue = (message: string, path: readonly (number | string)[]) => {
      context.addIssue({ code: 'custom', message, path: [...path] });
    };
    if (!isSortedUnique(value.sequences.map((group) => group.sequence))) {
      issue('Las secuencias van por su nombre, sin repetir.', ['sequences']);
    }
    for (const [at, group] of value.sequences.entries()) {
      const path = (...rest: (number | string)[]) => ['sequences', at, ...rest];
      if (group.logs.length === 0 && group.events.length === 0) {
        issue('Cada secuencia tiene algún log leído o algún evento.', path());
      }
      if (group.logs.some((log, index) => index > 0 && log >= (group.logs[index - 1] ?? 0))) {
        issue('Los logs van de mayor a menor, sin repetir.', path('logs'));
      }
      if (group.truncated && group.events.length < DATA_EVENTS_LIMIT) {
        issue('Solo se corta una lista llena.', path('truncated'));
      }
      for (const [index, event] of group.events.entries()) {
        if (event.kind !== 'publication' && !group.logs.includes(event.log)) {
          issue(
            'Cada evento que no es una publicación es de un log leído.',
            path('events', index, 'log'),
          );
        }
        const previous = group.events[index - 1];
        if (previous !== undefined && previous.at_utc < event.at_utc) {
          issue('Los eventos van del más nuevo al más viejo.', path('events', index, 'at_utc'));
        }
        if (event.kind === 'condition') {
          if ((event.resolution_reason !== null) !== (event.action === 'resolved')) {
            issue(
              'Solo una resolución lleva su motivo.',
              path('events', index, 'resolution_reason'),
            );
          }
          if (!event.condition_key.startsWith(`${event.condition_type}:sha256:`)) {
            issue(
              'La clave es la de su tipo de condición.',
              path('events', index, 'condition_key'),
            );
          }
        }
      }
    }
  })
  .meta({ id: 'DataEvents', title: 'DataEvents' });

// --- F2.4, 6b: los datasets publicados (ADR-0020 §10) ---

/** Cuántos datasets trae cada página de `GET /api/v3/datos/datasets/{sequence}` (ADR-0032 §2). */
export const DATA_DATASETS_PAGE_SIZE = 20;

/**
 * La página más alta que admite la consulta: 99 999, con cinco cifras. La secuencia más larga, la de
 * la historia del oro, tiene unos 2180 datasets (concepto de interfaz §14), unas 109 páginas, así
 * que el tope solo acota el salto que hace PostgreSQL con `OFFSET`.
 */
export const DATA_DATASETS_PAGE_MAX = 99_999;

/**
 * Cuántas páginas de `DATA_DATASETS_PAGE_SIZE` tiene una secuencia de `count` datasets: una como
 * mínimo.
 */
export function dataDatasetsPageCount(count: number): number {
  return Math.max(1, Math.ceil(count / DATA_DATASETS_PAGE_SIZE));
}

/** Los parámetros de ruta de `GET /api/v3/datos/datasets/{sequence}`: la secuencia de logs. */
export const dataDatasetsPageParamsSchema = z.strictObject({ sequence: logSequenceNameSchema });

/**
 * La consulta de `GET /api/v3/datos/datasets/{sequence}`: el número de la página, desde 1
 * (ADR-0032 §2).
 */
export const dataDatasetsPageQuerySchema = z.strictObject({
  page: z.string().regex(/^[1-9][0-9]{0,4}$/u),
});

/** El código saneado de un fallo de `data:replay` (`ReplayErrorCode`), como lo guarda la base. */
const replayErrorCodeSchema = z.string().regex(/^[A-Z][A-Z0-9_]{0,62}$/u);

/**
 * El último resultado de la verificación de un dataset en un modo de `data:replay` (ADR-0020 §8,
 * paso 7): `passed`, sin código; `failed`, con el código del fallo; `incomplete`, con el de su
 * última ejecución, si lo tiene.
 */
const datasetVerificationSchema = z.strictObject({
  status: z.enum(['passed', 'failed', 'incomplete']),
  verified_at_utc: utcTimestampMsSchema,
  error_code: replayErrorCodeSchema.nullable(),
});

/**
 * Cuántas incidencias de calidad de un tipo y una gravedad tiene un dataset, con todos los tipos de
 * `DataQualityIncident`, también los de los lotes (`contract_rejected`, `candle_repeated`,
 * `candle_missing` y `tick_gap`).
 */
const datasetIncidentCountSchema = z.strictObject({
  incident_type: dataQualityIncidentTypeSchema,
  severity: severitySchema,
  count: positiveCountSchema,
});

/**
 * Lo que solo tiene un dataset de los lotes, de su `DatasetManifestCore` 1.1.0 (ADR-0021 §3 y §4):
 * el período de sus velas, por su hora de apertura (`null` sin velas), y cuántas velas, horarios,
 * ofertas de contratos y cotizaciones tiene.
 */
const batchDatasetSchema = z.strictObject({
  candle_time_from_utc: utcTimestampMsSchema.nullable(),
  candle_time_to_utc: utcTimestampMsSchema.nullable(),
  market_candle_count: nonNegativeIntegerSchema,
  trading_session_count: nonNegativeIntegerSchema,
  contract_offer_count: nonNegativeIntegerSchema,
  contract_quote_count: nonNegativeIntegerSchema,
});

/**
 * Un dataset publicado de `buoh_datasets`, por su publicación activa (ADR-0020 §5 y §10): su
 * identificador, su publicación, su fuente y sus símbolos, su log y sus segmentos, su período
 * (`null` sin ticks) y sus conteos, los de su `DatasetManifestCore`; sus reglas y su perfil; cómo
 * terminó (`dataset_log_ranges`); sus incidencias, por tipo y gravedad; la última verificación de
 * cada modo, o `null` si todavía no tiene; y lo que solo tiene un dataset de los lotes (`batch`), o
 * `null` con un core 1.0.0, el de la captura en vivo.
 */
const publishedDatasetSchema = z.strictObject({
  dataset_id: datasetIdSchema,
  publication_id: uuidV7Schema,
  published_at_utc: utcTimestampMsSchema,
  source: nonEmptyStringSchema,
  symbols: z.array(symbolSchema).min(1),
  log: logNumberSchema,
  first_segment: nonNegativeIntegerSchema,
  last_segment: nonNegativeIntegerSchema,
  event_time_from_utc: utcTimestampMsSchema.nullable(),
  event_time_to_utc: utcTimestampMsSchema.nullable(),
  source_event_count: nonNegativeIntegerSchema,
  raw_frame_count: nonNegativeIntegerSchema,
  normalized_tick_count: nonNegativeIntegerSchema,
  incident_count: nonNegativeIntegerSchema,
  condition_event_count: nonNegativeIntegerSchema,
  quality_rule_version: z.string().regex(/^\d+\.\d+\.\d+$/u),
  quality_profile_id: nonEmptyStringSchema,
  clean: z.boolean(),
  pending_continuity_symbols: z.array(symbolSchema),
  open_condition_types: z.array(conditionTypeSchema),
  incidents: z.array(datasetIncidentCountSchema),
  verifications: z.strictObject({
    verify_only: datasetVerificationSchema.nullable(),
    recompute: datasetVerificationSchema.nullable(),
  }),
  batch: batchDatasetSchema.nullable(),
});

/**
 * El resumen de una secuencia de logs en la sección Datos (ADR-0032 §2): cuántos datasets publicados
 * tiene, uno como mínimo, cuándo se publicó el último y, por la última verificación de cada modo de
 * cada uno, cuántos pasaron los dos modos (`verified_count`), cuántos fallaron alguno
 * (`failed_count`) y cuántos no tienen todavía un resultado de los dos sin que falle ninguno, porque
 * esperan la verificación o terminó sin resultado (`pending_count`); los tres suman
 * `dataset_count`. Y cuántos tienen alguna incidencia de calidad (`with_incidents_count`).
 */
const dataDatasetSequenceSummarySchema = z
  .strictObject({
    sequence: logSequenceNameSchema,
    dataset_count: positiveCountSchema,
    latest_published_at_utc: utcTimestampMsSchema,
    verified_count: nonNegativeIntegerSchema,
    failed_count: nonNegativeIntegerSchema,
    pending_count: nonNegativeIntegerSchema,
    with_incidents_count: nonNegativeIntegerSchema,
  })
  .superRefine((value, context) => {
    if (value.verified_count + value.failed_count + value.pending_count !== value.dataset_count) {
      context.addIssue({
        code: 'custom',
        message: 'Los verificados, los fallidos y los pendientes suman dataset_count.',
        path: ['pending_count'],
      });
    }
    if (value.with_incidents_count > value.dataset_count) {
      context.addIssue({
        code: 'custom',
        message: 'Los que tienen incidencias son datasets de la secuencia.',
        path: ['with_incidents_count'],
      });
    }
  });

/**
 * La respuesta de `GET /api/v3/datos/datasets` (ADR-0032 §2): el resumen de cada secuencia con algún
 * dataset publicado de Deriv en el entorno de la API, sin los datasets, por su nombre, en el orden de
 * las unidades UTF-16 y sin repetir. Sustituye a `GET /api/v2/datos/datasets`, que traía hasta 200
 * datasets de cada secuencia (ADR-0019 §6).
 */
export const dataDatasetSummariesSchema = z
  .strictObject({ sequences: z.array(dataDatasetSequenceSummarySchema) })
  .superRefine((value, context) => {
    if (!isSortedUnique(value.sequences.map((item) => item.sequence))) {
      context.addIssue({
        code: 'custom',
        message: 'Las secuencias van por su nombre, sin repetir.',
        path: ['sequences'],
      });
    }
  })
  .meta({ id: 'DataDatasetSummaries', title: 'DataDatasetSummaries' });

/**
 * La respuesta de `GET /api/v3/datos/datasets/{sequence}?page=<n>` (ADR-0032 §2): una página de los
 * datasets publicados de una secuencia, del más nuevo al más viejo por `published_at_utc` y, a igual
 * hora, por `publication_id`, de mayor a menor, con su número (`page`), cuántas páginas hay
 * (`page_count`) y cuántos datasets tiene la secuencia (`dataset_count`, uno como mínimo: una
 * secuencia sin datasets es `not_found`). Cada página tiene `DATA_DATASETS_PAGE_SIZE`, salvo la
 * última, que tiene los que quedan, y una página después de la última va vacía, con los mismos
 * totales. Los datasets no vencen (ADR-0020 §6).
 */
export const dataDatasetsPageSchema = z
  .strictObject({
    sequence: logSequenceNameSchema,
    page: z.number().int().min(1).max(DATA_DATASETS_PAGE_MAX),
    page_count: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    dataset_count: positiveCountSchema,
    datasets: z.array(publishedDatasetSchema).max(DATA_DATASETS_PAGE_SIZE),
  })
  .superRefine((value, context) => {
    const issue = (message: string, path: readonly (number | string)[]) => {
      context.addIssue({ code: 'custom', message, path: [...path] });
    };
    if (value.page_count !== dataDatasetsPageCount(value.dataset_count)) {
      issue('page_count son las páginas de dataset_count.', ['page_count']);
    }
    const expected =
      value.page > value.page_count
        ? 0
        : Math.min(
            DATA_DATASETS_PAGE_SIZE,
            value.dataset_count - (value.page - 1) * DATA_DATASETS_PAGE_SIZE,
          );
    if (value.datasets.length !== expected) {
      issue('La página tiene los datasets que le tocan.', ['datasets']);
    }
    checkDatasetsGroup(value, issue);
  })
  .meta({ id: 'DataDatasetsPage', title: 'DataDatasetsPage' });

/** Las reglas de los datasets de una página. */
function checkDatasetsGroup(
  value: { readonly datasets: readonly z.infer<typeof publishedDatasetSchema>[] },
  issue: (message: string, path: readonly (number | string)[]) => void,
): void {
  const ids = new Set<string>();
  for (const [index, dataset] of value.datasets.entries()) {
    const at = (field: string) => ['datasets', index, field];
    const { batch } = dataset;
    if (batch !== null) {
      const candleFrom = batch.candle_time_from_utc;
      const candleTo = batch.candle_time_to_utc;
      const noCandles = batch.market_candle_count === 0;
      if (noCandles !== (candleFrom === null) || noCandles !== (candleTo === null)) {
        issue('El período de las velas es null exactamente cuando no hay velas.', [
          ...at('batch'),
          'candle_time_from_utc',
        ]);
      }
      if (candleFrom !== null && candleTo !== null && candleFrom > candleTo) {
        issue('El período de las velas va en orden.', [...at('batch'), 'candle_time_to_utc']);
      }
    }
    if (ids.has(dataset.dataset_id)) {
      issue('Cada dataset sale una vez.', at('dataset_id'));
    }
    ids.add(dataset.dataset_id);
    // Las publication_id son UUIDv7 en minúsculas: su orden de texto es el de la base.
    const previous = value.datasets[index - 1];
    if (
      previous !== undefined &&
      (previous.published_at_utc < dataset.published_at_utc ||
        (previous.published_at_utc === dataset.published_at_utc &&
          previous.publication_id <= dataset.publication_id))
    ) {
      issue('Los datasets van del más nuevo al más viejo.', at('published_at_utc'));
    }
    if (dataset.last_segment < dataset.first_segment) {
      issue('El último segmento no va antes del primero.', at('last_segment'));
    }
    const noRange = dataset.event_time_from_utc === null && dataset.event_time_to_utc === null;
    const partialRange =
      (dataset.event_time_from_utc === null) !== (dataset.event_time_to_utc === null);
    if (partialRange || (dataset.normalized_tick_count === 0) !== noRange) {
      issue('El período es null exactamente cuando no hay ticks.', at('event_time_from_utc'));
    }
    if (
      dataset.event_time_from_utc !== null &&
      dataset.event_time_to_utc !== null &&
      dataset.event_time_from_utc > dataset.event_time_to_utc
    ) {
      issue('El período va en orden.', at('event_time_to_utc'));
    }
    if (dataset.raw_frame_count > dataset.source_event_count) {
      issue('Los frames crudos son source events.', at('raw_frame_count'));
    }
    for (const field of [
      'symbols',
      'pending_continuity_symbols',
      'open_condition_types',
    ] as const) {
      if (!isSortedUnique(dataset[field])) {
        issue('Va en orden y sin repetir.', at(field));
      }
    }
    const clean =
      dataset.pending_continuity_symbols.length === 0 &&
      !dataset.open_condition_types.includes('connection_lost');
    if (dataset.clean !== clean) {
      issue('Limpio es sin continuidad pendiente ni connection_lost abierta.', at('clean'));
    }
    const keys = dataset.incidents.map((item) => `${item.incident_type} ${item.severity}`);
    if (!isSortedUnique(keys)) {
      issue('Las incidencias van por tipo y gravedad, sin repetir.', at('incidents'));
    }
    const total = dataset.incidents.reduce((sum, item) => sum + item.count, 0);
    if (total !== dataset.incident_count) {
      issue('Las incidencias suman incident_count.', at('incidents'));
    }
    for (const mode of ['verify_only', 'recompute'] as const) {
      const result = dataset.verifications[mode];
      if (result === null) {
        continue;
      }
      if (result.status === 'passed' && result.error_code !== null) {
        issue('Una verificación que pasó no lleva código.', [
          'datasets',
          index,
          'verifications',
          mode,
        ]);
      }
      if (result.status === 'failed' && result.error_code === null) {
        issue('Una verificación que falló lleva su código.', [
          'datasets',
          index,
          'verifications',
          mode,
        ]);
      }
    }
  }
}

// --- F2.4: las preferencias de la cuenta (F2-UI-001) ---

/**
 * Los temas de la web (guía de marca): `night`, el de por defecto, y `day`. En inglés, como los
 * demás valores de los contratos; la web los aplica como `data-theme="noche"` y `"dia"`.
 */
export const THEMES = ['night', 'day'] as const;
export const themeSchema = z.enum(THEMES);

/**
 * La respuesta de `GET /api/v1/preferencias` y de `POST /api/v1/preferencias` (ADR-0019 §7): las
 * preferencias de la cuenta de la sesión. En la Fase 2 solo el tema; sin ninguna guardada, `night`.
 */
export const accountPreferencesSchema = z
  .strictObject({ theme: themeSchema })
  .meta({ id: 'AccountPreferences', title: 'AccountPreferences' });

/** El cuerpo de `POST /api/v1/preferencias`: el tema que se guarda para la cuenta de la sesión. */
export const preferencesRequestSchema = z
  .strictObject({ theme: themeSchema })
  .meta({ id: 'PreferencesRequest', title: 'PreferencesRequest' });

// --- F2.6b: las rutas del motor de investigación (ADR-0023 §5 y §6; PR 3b de su §14) ---

/**
 * La clase de los datos de una secuencia para el motor: `ticks` (la captura en vivo y la historia
 * de R_100 y del oro), `candles` (las velas de Deriv de los siete mercados, por lotes y de la
 * historia) o `records` (los horarios, los contratos que se ofrecen y las cotizaciones de los lotes).
 */
export const RESEARCH_SEQUENCE_DATA = ['candles', 'records', 'ticks'] as const;
export const researchSequenceDataSchema = z.enum(RESEARCH_SEQUENCE_DATA);

/** El tope de datasets de un conjunto (`ResearchDatasetSet`) y de la respuesta que lo lleva. */
export const RESEARCH_DATASET_SET_MAX = 10_000;

const researchLogNumberSchema = z.number().int().min(1).max(999_999);
/** La identidad de una búsqueda o de un conjunto: `sha256:` y el SHA-256 de su JCS. */
const researchIdSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/u);

/**
 * Un tramo de una secuencia que el motor puede usar: datasets publicados y verificados en los dos
 * modos, seguidos desde el segmento 0 de su primer log y en logs consecutivos. Termina en un dataset
 * sin verificar, que deja fuera el resto de su log, o en un log que falta. `from_utc` y `to_utc` son
 * el primer y el último instante de sus datos: la hora de la fuente de sus ticks o el fin de sus
 * velas de 1 minuto, su apertura y un minuto (ADR-0024 §4), y `null` en una secuencia de registros o
 * si ningún dataset del tramo los tiene.
 */
const researchDatasetsIntervalSchema = z.strictObject({
  first_log: researchLogNumberSchema,
  last_log: researchLogNumberSchema,
  dataset_count: positiveCountSchema,
  from_utc: utcTimestampMsSchema.nullable(),
  to_utc: utcTimestampMsSchema.nullable(),
});

/**
 * Las reglas de los tramos de una secuencia: van por sus logs, sin solaparse, con sus instantes los
 * dos o ninguno y en orden, y sin ellos en una de registros.
 */
function checkIntervals(
  data: z.infer<typeof researchSequenceDataSchema>,
  intervals: readonly z.infer<typeof researchDatasetsIntervalSchema>[],
  path: readonly (number | string)[],
  context: z.core.$RefinementCtx,
): void {
  const issue = (message: string, index: number) => {
    context.addIssue({ code: 'custom', message, path: [...path, index] });
  };
  let previous: number | null = null;
  for (const [index, interval] of intervals.entries()) {
    if (
      interval.last_log < interval.first_log ||
      (previous !== null && interval.first_log <= previous)
    ) {
      issue('Los tramos van por sus logs, sin solaparse.', index);
    }
    previous = interval.last_log;
    if ((interval.from_utc === null) !== (interval.to_utc === null)) {
      issue('from_utc y to_utc van los dos o ninguno.', index);
    }
    if (data === 'records' && interval.from_utc !== null) {
      issue('Un tramo de registros no lleva instantes.', index);
    }
    if (
      interval.from_utc !== null &&
      interval.to_utc !== null &&
      interval.to_utc < interval.from_utc
    ) {
      issue('Un tramo no termina antes de empezar.', index);
    }
  }
}

/**
 * La respuesta de `GET /api/v1/investigacion/datasets` (ADR-0023 §4 y §5): de cada secuencia de
 * buoh con datasets publicados en el entorno de la API, la clase de sus datos y sus tramos, en orden.
 * Las secuencias van por su nombre, sin repetir.
 */
export const researchDatasetsSchema = z
  .strictObject({
    sequences: z.array(
      z.strictObject({
        sequence: logSequenceNameSchema,
        data: researchSequenceDataSchema,
        intervals: z.array(researchDatasetsIntervalSchema).max(RESEARCH_DATASET_SET_MAX),
      }),
    ),
  })
  .superRefine((value, context) => {
    const issue = (message: string, path: readonly (number | string)[]) => {
      context.addIssue({ code: 'custom', message, path: [...path] });
    };
    if (!isSortedUnique(value.sequences.map((item) => item.sequence))) {
      issue('Las secuencias van por su nombre, sin repetir.', ['sequences']);
    }
    for (const [at, item] of value.sequences.entries()) {
      checkIntervals(item.data, item.intervals, ['sequences', at, 'intervals'], context);
    }
  })
  .meta({ id: 'ResearchDatasets', title: 'ResearchDatasets' });

/**
 * La respuesta de `GET /api/v2/investigacion/datasets` (ADR-0023 §4 y §5; precisión del PR de la
 * agenda en su §14): la de `ResearchDatasets` y, de cada secuencia, lo que la agenda del motor
 * necesita para no componer una búsqueda que la API rechaza (`datasets_not_covered`): si su último
 * dataset publicado, en el orden de su log y de sus segmentos, está en un tramo
 * (`last_in_interval`), que es entonces el último, y cuándo se publicó (`last_published_at_utc`).
 * Sin tramos, `last_in_interval` es `false`.
 */
export const researchDatasetCoverageSchema = z
  .strictObject({
    sequences: z.array(
      z.strictObject({
        sequence: logSequenceNameSchema,
        data: researchSequenceDataSchema,
        intervals: z.array(researchDatasetsIntervalSchema).max(RESEARCH_DATASET_SET_MAX),
        last_in_interval: z.boolean(),
        last_published_at_utc: utcTimestampMsSchema,
      }),
    ),
  })
  .superRefine((value, context) => {
    const issue = (message: string, path: readonly (number | string)[]) => {
      context.addIssue({ code: 'custom', message, path: [...path] });
    };
    if (!isSortedUnique(value.sequences.map((item) => item.sequence))) {
      issue('Las secuencias van por su nombre, sin repetir.', ['sequences']);
    }
    for (const [at, item] of value.sequences.entries()) {
      checkIntervals(item.data, item.intervals, ['sequences', at, 'intervals'], context);
      if (item.last_in_interval && item.intervals.length === 0) {
        issue('Sin tramos, el último dataset no está en ninguno.', [
          'sequences',
          at,
          'last_in_interval',
        ]);
      }
    }
  })
  .meta({ id: 'ResearchDatasetCoverage', title: 'ResearchDatasetCoverage' });

/** Un segmento de un log, desde 0, como `dataset_log_ranges.first_segment` y `last_segment`. */
const researchSegmentSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

/**
 * El manifiesto de un dataset del conjunto, para que el motor lo lea de `buoh-captura` y lo compare
 * (ADR-0023 §4): la clave de su objeto en el bucket, el SHA-256 de su documento canónico y el de los
 * bytes de su objeto, los de su publicación activa (`PublishedManifestRecord`). (Precisión del PR
 * 4b de ADR-0024 §12; PR 4d2 de ADR-0023 §14.) Lleva también su lugar en `dataset_log_ranges`: su
 * secuencia, su log y sus segmentos, para que `apps/backtest` derive cada log desde su segmento 0.
 */
export const researchDatasetManifestSchema = z.strictObject({
  dataset_id: datasetIdSchema,
  sequence: logSequenceNameSchema,
  log_number: researchLogNumberSchema,
  first_segment: researchSegmentSchema,
  last_segment: researchSegmentSchema,
  manifest_key: z
    .string()
    .max(512)
    .regex(/^[A-Za-z0-9._:-]+(?:\/[A-Za-z0-9._:-]+)*$/u),
  manifest_document_sha256: sha256HexSchema,
  manifest_object_bytes_sha256: sha256HexSchema,
});

const researchSearchRegistrationShape = {
  search_id: researchIdSchema,
  registered_at_utc: utcTimestampMsSchema,
  dataset_set_id: researchIdSchema,
  dataset_set: researchDatasetSetSchema,
  /** Los manifiestos de los datasets del conjunto, en su orden. */
  datasets: z.array(researchDatasetManifestSchema).min(1).max(RESEARCH_DATASET_SET_MAX),
};

/**
 * Las reglas de un conjunto de datasets con sus manifiestos, en el registro de una búsqueda y en la
 * selección (`ResearchDatasetSelection`).
 */
function checkRegistration(
  value: Pick<
    z.infer<z.ZodObject<typeof researchSearchRegistrationShape>>,
    'dataset_set_id' | 'dataset_set' | 'datasets'
  >,
  context: z.core.$RefinementCtx,
): void {
  const ids = value.dataset_set.series.flatMap((item) => item.dataset_ids);
  if (ids.join() !== value.datasets.map((item) => item.dataset_id).join()) {
    context.addIssue({
      code: 'custom',
      message: 'Los manifiestos son los del conjunto, en su orden.',
      path: ['datasets'],
    });
  }
  const sequences = value.dataset_set.series.flatMap((item) =>
    item.dataset_ids.map(() => item.sequence),
  );
  for (const [index, item] of value.datasets.entries()) {
    if (item.sequence !== sequences[index] || item.last_segment < item.first_segment) {
      context.addIssue({
        code: 'custom',
        message: 'Cada manifiesto es de la secuencia de su serie, y sus segmentos van en orden.',
        path: ['datasets', index],
      });
    }
  }
  if (deriveResearchDatasetSetId(value.dataset_set) !== value.dataset_set_id) {
    context.addIssue({
      code: 'custom',
      message: 'dataset_set_id es la identidad del conjunto.',
      path: ['dataset_set_id'],
    });
  }
}

/**
 * La forma de `ResearchSearchRegistration`, para su JSON Schema, que lee `research/python` (PR 4d2
 * de ADR-0023 §14): el JSON Schema no lleva las reglas entre campos.
 */
export const researchSearchRegistrationStructuralSchema = z
  .strictObject(researchSearchRegistrationShape)
  .meta({ id: 'ResearchSearchRegistration', title: 'ResearchSearchRegistration' });

/**
 * La respuesta de `POST /api/v1/investigacion/busquedas` (ADR-0023 §5 y §6): la búsqueda registrada,
 * por su identidad (`deriveResearchSearchId`), con su hora y su conjunto de datasets, que la API
 * compone una sola vez, y los manifiestos de sus datasets. 201 la primera vez; 200, con lo mismo, si
 * ya estaba registrada.
 */
export const researchSearchRegistrationSchema =
  researchSearchRegistrationStructuralSchema.superRefine(checkRegistration);

/**
 * El cuerpo de `POST /api/v1/investigacion/datasets/seleccion` (`ResearchDatasetQuery`; precisión
 * del PR 1a de ADR-0033 §9): las series de las que el motor pide los datasets, con su mercado y su
 * período, como en `ResearchSearchSpec`, sin registrar ninguna búsqueda. La API elige los datasets
 * con las mismas reglas que al registrar una (ADR-0023 §6; ADR-0024 §4). Es para la medición de
 * ADR-0033 §7, que necesita los ticks del oro del período de una búsqueda en velas.
 */
export const researchDatasetQueryStructuralSchema = z
  .strictObject({
    market: z.strictObject({
      symbol: z.enum(STRATEGY_SYMBOLS),
      data: z.enum(['ticks', 'deriv_candles']),
    }),
    /** La serie entera, desde el arranque de los indicadores: `[from_utc, to_utc)`. */
    period: z.strictObject({ from_utc: utcTimestampMsSchema, to_utc: utcTimestampMsSchema }),
    series: z
      .array(
        z.strictObject({
          symbol: z.enum(STRATEGY_SYMBOLS),
          /** Las de `dataset_log_ranges` que usa, en orden y sin repetir. */
          sequences: z.array(logSequenceNameSchema).min(1).max(8),
        }),
      )
      .min(1)
      .max(3),
  })
  .meta({ id: 'ResearchDatasetQuery', title: 'ResearchDatasetQuery' });

export const researchDatasetQuerySchema = researchDatasetQueryStructuralSchema.superRefine(
  (query, context) => {
    const issue = (message: string, path: (number | string)[]) => {
      context.addIssue({ code: 'custom', message, path });
    };
    const place = STRATEGY_MARKETS[query.market.symbol];
    if (query.market.data === 'ticks' ? !place.ticks : !place.candles) {
      issue('El mercado no tiene esos datos (ADR-0022 §2).', ['market', 'data']);
    }
    if (!(query.period.from_utc < query.period.to_utc)) {
      issue('El intervalo [from_utc, to_utc) no puede estar vacío.', ['period']);
    }
    // El símbolo de cada serie es el del mercado o, en una del oro sobre ticks, también R_100, el
    // de su control, como el de los papeles de `ResearchSearchSpec` (ADR-0023 §6).
    const withR100 = query.market.data === 'ticks' && query.market.symbol === 'frxXAUUSD';
    query.series.forEach((item, index) => {
      if (!isSortedUnique(item.sequences)) {
        issue('sequences va en orden, sin repetir.', ['series', index, 'sequences']);
      }
      if (item.symbol !== query.market.symbol && !(withR100 && item.symbol === 'R_100')) {
        issue('El símbolo de la serie es el del mercado o el de su control.', [
          'series',
          index,
          'symbol',
        ]);
      }
    });
  },
  { when: (payload) => payload.issues.length === 0 },
);

export type ResearchDatasetQuery = z.infer<typeof researchDatasetQueryStructuralSchema>;

/**
 * La forma de `ResearchDatasetSelection`, para su JSON Schema, que leerá `research/python`: la de
 * `ResearchSearchRegistration` sin la búsqueda ni su hora.
 */
export const researchDatasetSelectionStructuralSchema = z
  .strictObject({
    dataset_set_id: researchSearchRegistrationShape.dataset_set_id,
    dataset_set: researchSearchRegistrationShape.dataset_set,
    datasets: researchSearchRegistrationShape.datasets,
  })
  .meta({ id: 'ResearchDatasetSelection', title: 'ResearchDatasetSelection' });

/**
 * La respuesta de `POST /api/v1/investigacion/datasets/seleccion` (precisión del PR 1a de ADR-0033
 * §9): el conjunto de datasets que la API registraría para una búsqueda con esas series, por su
 * identidad (`deriveResearchDatasetSetId`), con los manifiestos de sus datasets en su orden. La API
 * no lo guarda ni registra nada.
 */
export const researchDatasetSelectionSchema =
  researchDatasetSelectionStructuralSchema.superRefine(checkRegistration);

export type ResearchDatasetSelection = z.infer<typeof researchDatasetSelectionStructuralSchema>;

/** La forma de `ResearchSearch`, para su JSON Schema, como la del registro. */
export const researchSearchStructuralSchema = z
  .strictObject({ ...researchSearchRegistrationShape, spec: researchSearchSpecSchema })
  .meta({ id: 'ResearchSearch', title: 'ResearchSearch' });

/**
 * La respuesta de `GET /api/v1/investigacion/busquedas/{id}`: lo mismo que el registro, con la
 * especificación registrada, para que el motor siga tras un reinicio.
 */
export const researchSearchSchema = researchSearchStructuralSchema.superRefine((value, context) => {
  checkRegistration(value, context);
  if (deriveResearchSearchId(value.spec) !== value.search_id) {
    context.addIssue({
      code: 'custom',
      message: 'search_id es la identidad de la especificación.',
      path: ['search_id'],
    });
  }
});

/** Los parámetros de ruta de `GET /api/v1/investigacion/busquedas/{id}`: la identidad de la búsqueda. */
export const researchSearchParamsSchema = z.strictObject({ id: researchIdSchema });

/**
 * La respuesta de `POST /api/v1/investigacion/busquedas/{id}/resumen` (ADR-0023 §6; PR 3c de su
 * §14), cuyo cuerpo es un `ResearchSearchSummary`: la búsqueda, la identidad de su resumen
 * (`sha256:` y `researchDocumentSha256`, la de su objeto en la auditoría) y la hora en que la API lo
 * registró. 201 la primera vez; 200, con lo mismo, si ya tenía ese resumen.
 */
export const researchSearchSummaryRegistrationSchema = z
  .strictObject({
    search_id: researchIdSchema,
    summary_id: researchIdSchema,
    summarized_at_utc: utcTimestampMsSchema,
  })
  .meta({ id: 'ResearchSearchSummaryRegistration', title: 'ResearchSearchSummaryRegistration' });

/**
 * La forma de `ResearchConfirmationRegistration`, para su JSON Schema, que leerá `research/python`
 * desde el PR 4 de ADR-0033 §9: la de `ResearchSearchRegistration`, con la confirmación.
 */
export const researchConfirmationRegistrationStructuralSchema = z
  .strictObject({ confirmation_id: researchIdSchema, ...researchSearchRegistrationShape })
  .meta({ id: 'ResearchConfirmationRegistration', title: 'ResearchConfirmationRegistration' });

/**
 * La respuesta de `POST /api/v1/investigacion/confirmaciones` (ADR-0033 §3; PR 3b1 de su §9), cuyo
 * cuerpo es un `ResearchConfirmationSpec`: la confirmación registrada, por su identidad
 * (`deriveResearchConfirmationId`), su búsqueda en velas, su hora y el conjunto de datasets de su
 * serie de ticks, que la API compone una sola vez con las reglas de una búsqueda, con los
 * manifiestos de sus datasets. 201 la primera vez; 200, con lo mismo, si ya estaba registrada.
 */
export const researchConfirmationRegistrationSchema =
  researchConfirmationRegistrationStructuralSchema.superRefine(checkRegistration);

/**
 * Los parámetros de ruta de `POST /api/v1/investigacion/confirmaciones/{id}/resumen`: la identidad
 * de la confirmación.
 */
export const researchConfirmationParamsSchema = z.strictObject({ id: researchIdSchema });

/**
 * La respuesta de `POST /api/v1/investigacion/confirmaciones/{id}/resumen` (ADR-0033 §4; PR 3b1 de
 * su §9), cuyo cuerpo es un `ResearchConfirmationSummary`: la confirmación, la identidad de su
 * resumen (`sha256:` y `researchDocumentSha256`, la de su objeto en la auditoría), la hora en que la
 * API lo registró y cómo quedaron sus estadísticos: `consistent`, iguales a los que la API recalculó
 * desde sus filas (`researchConfirmationStatistics`), o `inconsistent`, distintos, que deja la
 * confirmación inconsistente sin rechazar el resumen. 201 la primera vez; 200, con lo mismo, si ya
 * tenía ese resumen.
 */
export const researchConfirmationSummaryRegistrationSchema = z
  .strictObject({
    confirmation_id: researchIdSchema,
    summary_id: researchIdSchema,
    summarized_at_utc: utcTimestampMsSchema,
    statistics: z.enum(['consistent', 'inconsistent']),
  })
  .meta({
    id: 'ResearchConfirmationSummaryRegistration',
    title: 'ResearchConfirmationSummaryRegistration',
  });

/** Las cuatro variantes de la validación de una finalista (ADR-0024 §6). */
export const RESEARCH_BACKTEST_VARIANTS = [
  'cost_scale_1.5',
  'cost_scale_2',
  'latency_0',
  'latency_2000',
] as const;

/**
 * La paridad de una repetición con las decisiones de Python (ADR-0024 §9): `not_compared` en las
 * variantes, que solo corren en TypeScript, y en un backtest fallido.
 */
export const RESEARCH_BACKTEST_PARITIES = ['match', 'mismatch', 'not_compared'] as const;

/**
 * `ResearchBacktest`, el cuerpo de `POST /api/v1/investigacion/backtests` (ADR-0024 §10; PR 5a de
 * su §12): la búsqueda; el backtest, por su identidad (`deriveBacktestId`), cuyo `BacktestSpec` está
 * en JCS en `permanente/` de `buoh-investigacion` con el SHA-256 de esa identidad como nombre; el
 * SHA-256 de su `BacktestResult`, que es su nombre en `permanente/`; y su paridad. Así el cuerpo no
 * crece con la serie, que puede tener 10 000 datasets. Desde el PR 3b2 de ADR-0033 §9, la repetición
 * de la versión en ticks de una finalista cita también la confirmación de su búsqueda en velas
 * (`confirmation_id`, ADR-0033 §4); sin ella, es la de una finalista de la búsqueda, como antes.
 */
export const researchBacktestSchema = z
  .strictObject({
    search_id: researchIdSchema,
    confirmation_id: researchIdSchema.optional(),
    backtest_id: researchIdSchema,
    result_sha256: sha256HexSchema,
    parity: z.enum(RESEARCH_BACKTEST_PARITIES),
  })
  .meta({ id: 'ResearchBacktest', title: 'ResearchBacktest' });

/**
 * La respuesta de `POST /api/v1/investigacion/backtests`: lo registrado, con la ventana de la
 * búsqueda en que está el backtest, su variante (`null` sin variante), su estado, el de su
 * resultado, y la hora en que la API lo registró. 201 la primera vez; 200, con lo mismo, si ya
 * estaba registrado igual. Lleva `confirmation_id` solo si lo lleva el cuerpo, así que la respuesta
 * a una repetición sin confirmación no cambia con el PR 3b2 de ADR-0033 §9.
 */
export const researchBacktestRegistrationSchema = z
  .strictObject({
    search_id: researchIdSchema,
    confirmation_id: researchIdSchema.optional(),
    backtest_id: researchIdSchema,
    result_sha256: sha256HexSchema,
    window: z.enum(['train', 'validation']),
    variant: z.enum(RESEARCH_BACKTEST_VARIANTS).nullable(),
    status: z.enum(['completed', 'failed']),
    parity: z.enum(RESEARCH_BACKTEST_PARITIES),
    registered_at_utc: utcTimestampMsSchema,
  })
  .meta({ id: 'ResearchBacktestRegistration', title: 'ResearchBacktestRegistration' });

// --- F2.6: el registro de estrategias (ADR-0022 §9 y §10; PR 4 de su §13) ---

/** Los estados del ciclo de vida de una versión (ADR-0022 §10). */
export const STRATEGY_LIFECYCLE_STATES = [
  'draft',
  'reviewed',
  'active',
  'paused',
  'retired',
] as const;
/** Quién cambia el estado: la cuenta, el sistema (la API) o el motor de investigación. */
export const STRATEGY_LIFECYCLE_ACTORS = ['account', 'system', 'research_engine'] as const;
/** El tope de versiones de `GET /api/v2/estrategias`. */
export const STRATEGY_VERSIONS_MAX = 100;
/** El tope de eventos de `GET /api/v1/estrategias/{id}`. */
export const STRATEGY_LIFECYCLE_EVENTS_MAX = 200;

/** Los estados de una versión en `disabled`; los demás son de una en `shadow` (ADR-0022 §10). */
const DISABLED_STATES: ReadonlySet<string> = new Set(['draft', 'reviewed', 'retired']);
const SHADOW_STATES: ReadonlySet<string> = new Set(['active', 'paused', 'retired']);

/**
 * Un cambio de estado de una versión (ADR-0022 §10): el estado al que pasa, su autor, su motivo, un
 * código en minúsculas, su hora UTC y su entrada de auditoría, de la misma cuenta, que lleva los
 * objetos afectados y el texto del propietario (ADR-0019 §5).
 */
export const strategyLifecycleEventSchema = z
  .strictObject({
    event_id: uuidV7Schema,
    state: z.enum(STRATEGY_LIFECYCLE_STATES),
    actor: z.enum(STRATEGY_LIFECYCLE_ACTORS),
    reason: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/u),
    recorded_at_utc: utcTimestampMsSchema,
    audit_event_id: uuidV7Schema,
  })
  .meta({ id: 'StrategyLifecycleEvent', title: 'StrategyLifecycleEvent' });

const strategyVersionIdSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/u);

/** Una versión registrada: su identidad, su hora de registro y su definición. */
const strategyVersionShape = {
  version_id: strategyVersionIdSchema,
  registered_at_utc: utcTimestampMsSchema,
  definition: strategyDefinitionSchema,
};

/**
 * Las reglas de una versión corren solo sin otros errores: con la forma mal, la definición no tiene
 * identidad, porque su JCS no admite, por ejemplo, un sustituto UTF-16 suelto, y calcularla lanza.
 */
const VERSION_RULES = { when: (payload: z.core.ParsePayload) => payload.issues.length === 0 };

function checkVersion(
  value: {
    readonly version_id: string;
    readonly definition: z.infer<typeof strategyDefinitionSchema>;
  },
  states: readonly { readonly state: string }[],
  path: readonly (number | string)[],
  context: z.core.$RefinementCtx,
): void {
  if (deriveStrategyVersionId(value.definition) !== value.version_id) {
    context.addIssue({
      code: 'custom',
      message: 'version_id es la identidad de la definición.',
      path: [...path, 'version_id'],
    });
  }
  const allowed = value.definition.execution_mode === 'shadow' ? SHADOW_STATES : DISABLED_STATES;
  if (states.some((item) => !allowed.has(item.state))) {
    context.addIssue({
      code: 'custom',
      message: 'El estado no es de una versión en su modo.',
      path: [...path],
    });
  }
}

/**
 * La respuesta de `GET /api/v2/estrategias` (ADR-0022 §10): las versiones de la cuenta de la sesión,
 * de la más nueva a la más vieja, cada una con su último estado y si es de demostración, y
 * `truncated` si quedaron fuera otras más viejas. `demonstration` es el de la congelación de la
 * versión o, en una de `shadow`, el de la congelada de la que viene (ADR-0025 §11): la web la marca
 * en la lista. Es la versión 2 del mensaje, que suma `demonstration`; la de `/api/v1/` ya no existe
 * (ADR-0019 §6).
 */
export const strategyVersionsSchema = z
  .strictObject({
    versions: z
      .array(
        z.strictObject({
          ...strategyVersionShape,
          state: strategyLifecycleEventSchema,
          demonstration: z.boolean(),
        }),
      )
      .max(STRATEGY_VERSIONS_MAX),
    truncated: z.boolean(),
  })
  .superRefine((value, context) => {
    for (const [index, item] of value.versions.entries()) {
      checkVersion(item, [item.state], ['versions', index], context);
    }
    if (new Set(value.versions.map((item) => item.version_id)).size !== value.versions.length) {
      context.addIssue({
        code: 'custom',
        message: 'Cada versión sale una vez.',
        path: ['versions'],
      });
    }
  }, VERSION_RULES)
  .meta({ id: 'StrategyVersions', title: 'StrategyVersions' });

/**
 * La respuesta de `GET /api/v1/estrategias/{id}` (ADR-0022 §10): una versión de la cuenta de la
 * sesión, con los eventos de su ciclo de vida, del más nuevo al más viejo, y `truncated` si quedaron
 * fuera otros más viejos.
 */
export const strategyVersionSchema = z
  .strictObject({
    ...strategyVersionShape,
    lifecycle: z.array(strategyLifecycleEventSchema).min(1).max(STRATEGY_LIFECYCLE_EVENTS_MAX),
    truncated: z.boolean(),
  })
  .superRefine((value, context) => {
    checkVersion(value, value.lifecycle, [], context);
    for (let index = 1; index < value.lifecycle.length; index += 1) {
      const newer = value.lifecycle[index - 1];
      const older = value.lifecycle[index];
      if (
        newer !== undefined &&
        older !== undefined &&
        newer.recorded_at_utc < older.recorded_at_utc
      ) {
        context.addIssue({
          code: 'custom',
          message: 'Los eventos van del más nuevo al más viejo.',
          path: ['lifecycle', index],
        });
      }
    }
  }, VERSION_RULES)
  .meta({ id: 'StrategyVersion', title: 'StrategyVersion' });

/** Los parámetros de ruta de `GET /api/v1/estrategias/{id}`: la identidad de la versión. */
export const strategyVersionParamsSchema = z.strictObject({ id: strategyVersionIdSchema });

// --- F2.6b: el Laboratorio del motor (ADR-0023 §10; PR 6a de su §14) ---

/** El tope de búsquedas de `GET /api/v1/laboratorio/busquedas`. */
export const LABORATORY_SEARCHES_MAX = 100;
/** El tope de informes de `GET /api/v1/laboratorio/informes`: dos años de semanas. */
export const LABORATORY_REPORTS_MAX = 104;

/** Si `object_sha256` es la identidad del documento: el SHA-256 de su JCS, su nombre en el bucket. */
function checkObjectName(
  document: Parameters<typeof researchDocumentSha256>[0] | null,
  objectSha256: string,
  path: readonly (number | string)[],
  context: z.core.$RefinementCtx,
): void {
  if (document !== null && researchDocumentSha256(document) !== objectSha256) {
    context.addIssue({
      code: 'custom',
      message: 'object_sha256 es el SHA-256 del JCS del documento.',
      path: [...path, 'object_sha256'],
    });
  }
}

/** Las reglas entre campos corren solo sin otros errores: sin la forma, el JCS puede lanzar. */
const LABORATORY_RULES = { when: (payload: z.core.ParsePayload) => payload.issues.length === 0 };

/** La carpeta de una hora UTC de las notas del motor: `2026-12-20T14` (ADR-0027 §3). */
export const LABORATORY_NOTE_HOUR_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}$/u;

/** Si `hour` es la carpeta de una hora UTC que existe, como la escribe el motor (`note.py`). */
export function isNoteHour(hour: string): boolean {
  if (!LABORATORY_NOTE_HOUR_PATTERN.test(hour)) {
    return false;
  }
  const ms = Date.parse(`${hour}:00:00.000Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 13) === hour;
}

/** El tope de secuencias de los datos del motor en el Laboratorio: las de buoh son 8. */
export const LABORATORY_DATASETS_SEQUENCES_MAX = 64;

/**
 * Una secuencia de los datos que puede usar el motor, en el Laboratorio (ADR-0027 §1, punto 10; PR
 * 2b de su §9): cuántos datasets tiene publicados en el entorno de la API, el primer y el último
 * instante de sus datos, como en `ResearchDatasets` (`null` en una de registros o sin datasets), y
 * sus tramos verificados (`intervals`), los mismos de `ResearchDatasets`, en orden: hasta dónde está
 * verificada. Sin datasets verificados, ninguno.
 */
const laboratoryDatasetsSequenceSchema = z.strictObject({
  sequence: logSequenceNameSchema,
  data: researchSequenceDataSchema,
  dataset_count: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  from_utc: utcTimestampMsSchema.nullable(),
  to_utc: utcTimestampMsSchema.nullable(),
  intervals: z.array(researchDatasetsIntervalSchema).max(RESEARCH_DATASET_SET_MAX),
});

/**
 * Los datos que puede usar el motor (ADR-0027 §1, punto 10, y §6; PR 2b de su §9): de cada
 * secuencia de buoh que puede usar una búsqueda, por su nombre y también sin datasets, lo de
 * `laboratoryDatasetsSequenceSchema`, leído de `buoh_datasets` con `buoh_api_lectura`, sin R2.
 * `read_at_utc` es la hora de esa lectura, que la API guarda 5 minutos.
 */
const laboratoryDatasetsSchema = z
  .strictObject({
    read_at_utc: utcTimestampMsSchema,
    sequences: z.array(laboratoryDatasetsSequenceSchema).max(LABORATORY_DATASETS_SEQUENCES_MAX),
  })
  .superRefine((value, context) => {
    const issue = (message: string, path: readonly (number | string)[]) => {
      context.addIssue({ code: 'custom', message, path: [...path] });
    };
    if (!isSortedUnique(value.sequences.map((item) => item.sequence))) {
      issue('Las secuencias van por su nombre, sin repetir.', ['sequences']);
    }
    for (const [at, item] of value.sequences.entries()) {
      const path = ['sequences', at];
      if ((item.from_utc === null) !== (item.to_utc === null)) {
        issue('from_utc y to_utc van los dos o ninguno.', path);
      }
      if (item.from_utc !== null && item.to_utc !== null && item.to_utc < item.from_utc) {
        issue('Una secuencia no termina antes de empezar.', path);
      }
      if ((item.data === 'records' || item.dataset_count === 0) && item.from_utc !== null) {
        issue('Una secuencia de registros, o sin datasets, no lleva instantes.', path);
      }
      checkIntervals(item.data, item.intervals, [...path, 'intervals'], context);
      let verified = 0;
      for (const [index, interval] of item.intervals.entries()) {
        verified += interval.dataset_count;
        if (
          interval.from_utc !== null &&
          interval.to_utc !== null &&
          (item.from_utc === null ||
            item.to_utc === null ||
            interval.from_utc < item.from_utc ||
            interval.to_utc > item.to_utc)
        ) {
          issue('Un tramo cae dentro de la secuencia.', [...path, 'intervals', index]);
        }
      }
      if (verified > item.dataset_count) {
        issue('Lo verificado no pasa de lo publicado.', [...path, 'intervals']);
      }
    }
  });

/**
 * La respuesta de `GET /api/v1/laboratorio/motor` (ADR-0023 §10, PR 6a de su §14; ADR-0027 §6, su
 * PR 2): lo más nuevo que dejó el motor en `buoh-investigacion`, con su nombre, la hora en que lo
 * guardó R2 y el documento, o `null` en él si ese objeto no es el JCS de uno válido con ese nombre.
 * Es la nota de cada minuto (`source: 'note'`, `ResearchEngineNote`, de `estado/notas/<hora>/`,
 * con la carpeta de su hora) o, si no hay notas o la más nueva tiene más de 5 minutos en la hora de
 * la API y un estado de cada hora es más nuevo, ese estado (`source: 'status'`,
 * `ResearchEngineStatus`, de `estado/estados/`). `latest` es `null` sin notas ni estados, que
 * vencen a los 8 días, o si la cuenta de la sesión nunca tuvo la credencial del motor; también, con
 * `too_many_objects`, si un listado tiene más objetos que su tope. `future_notes` dice que la API
 * dejó fuera una carpeta de notas con una hora posterior a la suya más 5 minutos, por un reloj
 * desajustado o una nota falsa. `read_at_utc` es la hora de la lectura, para que la web diga desde
 * cuándo no hay noticias comparándola con `written_at_utc` del documento, la hora del motor;
 * `stored_at_utc` es la de R2 (`LastModified`), que en producción llega con milisegundos.
 * `datasets` son los datos que puede usar el motor (PR 2b de ADR-0027 §9), o `null` si la cuenta
 * nunca tuvo la credencial del motor, si la API no tiene la credencial de `buoh_api_lectura` o si
 * su lectura falló.
 */
export const laboratoryEngineSchema = z
  .strictObject({
    read_at_utc: utcTimestampMsSchema,
    latest: z
      .discriminatedUnion('source', [
        z.strictObject({
          source: z.literal('note'),
          hour: z.string().regex(LABORATORY_NOTE_HOUR_PATTERN),
          object_sha256: sha256HexSchema,
          stored_at_utc: utcTimestampMsSchema,
          note: researchEngineNoteSchema.nullable(),
        }),
        z.strictObject({
          source: z.literal('status'),
          object_sha256: sha256HexSchema,
          stored_at_utc: utcTimestampMsSchema,
          status: researchEngineStatusSchema.nullable(),
        }),
      ])
      .nullable(),
    too_many_objects: z.boolean(),
    future_notes: z.boolean(),
    datasets: laboratoryDatasetsSchema.nullable(),
  })
  .superRefine((value, context) => {
    if (value.too_many_objects && value.latest !== null) {
      context.addIssue({
        code: 'custom',
        message: 'Con too_many_objects no hay último documento.',
        path: ['latest'],
      });
    }
    if (value.latest?.source === 'note' && !isNoteHour(value.latest.hour)) {
      context.addIssue({
        code: 'custom',
        message: 'La carpeta de la nota es una hora UTC que existe.',
        path: ['latest', 'hour'],
      });
    }
    if (value.latest?.source === 'note') {
      checkObjectName(value.latest.note, value.latest.object_sha256, ['latest'], context);
    } else if (value.latest?.source === 'status') {
      checkObjectName(value.latest.status, value.latest.object_sha256, ['latest'], context);
    }
  }, LABORATORY_RULES)
  .meta({ id: 'LaboratoryEngine', title: 'LaboratoryEngine' });

/** Una búsqueda de la lista: su mercado, sus ventanas y lo esencial de su resumen, si lo tiene. */
const laboratorySearchEntrySchema = z.strictObject({
  search_id: researchIdSchema,
  registered_at_utc: utcTimestampMsSchema,
  market: researchSearchSpecStructuralSchema.shape.market,
  windows: researchSearchSpecStructuralSchema.shape.windows,
  summary: z
    .strictObject({
      summary_id: researchIdSchema,
      summarized_at_utc: utcTimestampMsSchema,
      outcome: z.enum(['completed', 'interrupted']),
      finalists: nonNegativeIntegerSchema,
    })
    .nullable(),
});

/**
 * La respuesta de `GET /api/v1/laboratorio/busquedas`: las búsquedas que registró la credencial del
 * motor de la cuenta de la sesión, de la más nueva a la más vieja por su hora de registro, con su
 * mercado, sus ventanas y, si lo tienen, lo esencial de su resumen, y `truncated` si quedaron fuera
 * otras más viejas.
 */
export const laboratorySearchesSchema = z
  .strictObject({
    searches: z.array(laboratorySearchEntrySchema).max(LABORATORY_SEARCHES_MAX),
    truncated: z.boolean(),
  })
  .superRefine((value, context) => {
    if (new Set(value.searches.map((item) => item.search_id)).size !== value.searches.length) {
      context.addIssue({
        code: 'custom',
        message: 'Cada búsqueda sale una vez.',
        path: ['searches'],
      });
    }
    for (let index = 1; index < value.searches.length; index += 1) {
      const newer = value.searches[index - 1];
      const older = value.searches[index];
      if (
        newer !== undefined &&
        older !== undefined &&
        newer.registered_at_utc < older.registered_at_utc
      ) {
        context.addIssue({
          code: 'custom',
          message: 'Las búsquedas van de la más nueva a la más vieja.',
          path: ['searches', index],
        });
      }
    }
  })
  .meta({ id: 'LaboratorySearches', title: 'LaboratorySearches' });

/**
 * La respuesta de `GET /api/v1/laboratorio/busquedas/{id}`: una búsqueda de la cuenta de la sesión,
 * con su especificación registrada y, si lo tiene, su resumen, con su identidad y su hora.
 */
export const laboratorySearchSchema = z
  .strictObject({
    search_id: researchIdSchema,
    registered_at_utc: utcTimestampMsSchema,
    spec: researchSearchSpecSchema,
    summary: z
      .strictObject({
        summary_id: researchIdSchema,
        summarized_at_utc: utcTimestampMsSchema,
        summary: researchSearchSummarySchema,
      })
      .nullable(),
  })
  .superRefine((value, context) => {
    if (deriveResearchSearchId(value.spec) !== value.search_id) {
      context.addIssue({
        code: 'custom',
        message: 'search_id es la identidad de la especificación.',
        path: ['search_id'],
      });
    }
    if (value.summary !== null) {
      if (value.summary.summary.search_id !== value.search_id) {
        context.addIssue({
          code: 'custom',
          message: 'El resumen es el de la búsqueda.',
          path: ['summary', 'summary', 'search_id'],
        });
      }
      if (`sha256:${researchDocumentSha256(value.summary.summary)}` !== value.summary.summary_id) {
        context.addIssue({
          code: 'custom',
          message: 'summary_id es la identidad del resumen.',
          path: ['summary', 'summary_id'],
        });
      }
    }
  }, LABORATORY_RULES)
  .meta({ id: 'LaboratorySearch', title: 'LaboratorySearch' });

/** Los parámetros de ruta de `GET /api/v1/laboratorio/busquedas/{id}`: la identidad de la búsqueda. */
export const laboratorySearchParamsSchema = z.strictObject({ id: researchIdSchema });

/**
 * La respuesta de `GET /api/v1/laboratorio/informes`: los informes semanales en
 * `permanente/informes/` de `buoh-investigacion`, por su nombre y la hora en que los guardó R2, del
 * más nuevo al más viejo, sin leerlos, y `truncated` si quedaron fuera otros más viejos. Vacía si la
 * cuenta de la sesión nunca tuvo la credencial del motor, o, con `too_many_objects`, si el prefijo
 * tiene más objetos que su tope.
 */
export const laboratoryReportsSchema = z
  .strictObject({
    reports: z
      .array(
        z.strictObject({ object_sha256: sha256HexSchema, stored_at_utc: utcTimestampMsSchema }),
      )
      .max(LABORATORY_REPORTS_MAX),
    truncated: z.boolean(),
    too_many_objects: z.boolean(),
  })
  .superRefine((value, context) => {
    if (value.too_many_objects && (value.reports.length > 0 || value.truncated)) {
      context.addIssue({
        code: 'custom',
        message: 'Con too_many_objects no hay informes.',
        path: ['reports'],
      });
    }
    if (new Set(value.reports.map((item) => item.object_sha256)).size !== value.reports.length) {
      context.addIssue({
        code: 'custom',
        message: 'Cada informe sale una vez.',
        path: ['reports'],
      });
    }
    for (let index = 1; index < value.reports.length; index += 1) {
      const newer = value.reports[index - 1];
      const older = value.reports[index];
      if (newer !== undefined && older !== undefined && newer.stored_at_utc < older.stored_at_utc) {
        context.addIssue({
          code: 'custom',
          message: 'Los informes van del más nuevo al más viejo.',
          path: ['reports', index],
        });
      }
    }
  })
  .meta({ id: 'LaboratoryReports', title: 'LaboratoryReports' });

/**
 * La respuesta de `GET /api/v1/laboratorio/informes/{id}`: un informe semanal por su nombre, con el
 * informe (`ResearchWeeklyReport`), o `null` en `report` si el objeto no es el JCS de un informe
 * válido con ese nombre.
 */
export const laboratoryReportSchema = z
  .strictObject({
    object_sha256: sha256HexSchema,
    report: researchWeeklyReportSchema.nullable(),
  })
  .superRefine((value, context) => {
    checkObjectName(value.report, value.object_sha256, [], context);
  }, LABORATORY_RULES)
  .meta({ id: 'LaboratoryReport', title: 'LaboratoryReport' });

/** Los parámetros de ruta de `GET /api/v1/laboratorio/informes/{id}`: el nombre del informe. */
export const laboratoryReportParamsSchema = z.strictObject({ id: sha256HexSchema });

// --- F2.7: los backtests del Laboratorio (ADR-0024 §10; PR 6a de su §12) ---

/** Cuántas repeticiones trae cada página de `GET /api/v1/laboratorio/busquedas/{id}/repeticiones` (ADR-0032 §5). */
export const LABORATORY_BACKTESTS_PAGE_SIZE = 10;

/**
 * La página más alta que admite la consulta: 99 999, con cinco cifras. Una búsqueda registra unas 300
 * repeticiones (ADR-0027 §6, «Las 5 finalistas»), unas 30 páginas, así que el tope solo acota el
 * salto que hace PostgreSQL con `OFFSET`.
 */
export const LABORATORY_BACKTESTS_PAGE_MAX = 99_999;

/**
 * Una repetición registrada, como la guarda `research_backtests` (migración `0008_repeticiones.sql`):
 * su identidad, su búsqueda, la versión de la estrategia, la ventana de la búsqueda en que está, su
 * variante, su estado con su código si falló, su paridad, el nombre de su `BacktestResult` en
 * `permanente/` y la hora en que la API la registró. Sin el hash lógico del resultado, que solo
 * compara la réplica de F2.8. Desde el PR 3d2 de ADR-0033 §9, lleva también la confirmación que
 * cita la repetición de la versión en ticks de una finalista (migración
 * `0015_repeticiones_de_confirmaciones.sql`), y `null` la de una finalista de su búsqueda.
 */
const laboratoryBacktestEntrySchema = z
  .strictObject({
    backtest_id: researchIdSchema,
    search_id: researchIdSchema,
    confirmation_id: researchIdSchema.nullable(),
    strategy_version_id: strategyVersionIdSchema,
    window: z.enum(['train', 'validation']),
    variant: z.enum(RESEARCH_BACKTEST_VARIANTS).nullable(),
    status: z.enum(['completed', 'failed']),
    error_code: z.enum(BACKTEST_ERROR_CODES).nullable(),
    parity: z.enum(RESEARCH_BACKTEST_PARITIES),
    result_sha256: sha256HexSchema,
    registered_at_utc: utcTimestampMsSchema,
  })
  .superRefine((value, context) => {
    // Las tres reglas de la tabla (migración 0008), que el contrato repite.
    if ((value.status === 'failed') !== (value.error_code !== null)) {
      context.addIssue({
        code: 'custom',
        message: 'Solo un backtest fallido lleva error_code, y siempre.',
        path: ['error_code'],
      });
    }
    if (value.variant !== null && value.window !== 'validation') {
      context.addIssue({
        code: 'custom',
        message: 'Solo la validación tiene variantes.',
        path: ['variant'],
      });
    }
    if (
      (value.parity === 'not_compared') !==
      (value.status === 'failed' || value.variant !== null)
    ) {
      context.addIssue({
        code: 'custom',
        message: 'La paridad es not_compared exactamente en las variantes y en los fallidos.',
        path: ['parity'],
      });
    }
  });

/**
 * La consulta de `GET /api/v1/laboratorio/busquedas/{id}/repeticiones`: el número de la página,
 * desde 1 (ADR-0032 §5).
 */
export const laboratorySearchBacktestsQuerySchema = z.strictObject({
  page: z.string().regex(/^[1-9][0-9]{0,4}$/u),
});

/** Los parámetros de ruta de `GET /api/v1/laboratorio/busquedas/{id}/repeticiones`: la búsqueda. */
export const laboratorySearchBacktestsParamsSchema = z.strictObject({ id: researchIdSchema });

/**
 * Cuántas páginas de `LABORATORY_BACKTESTS_PAGE_SIZE` tiene una lista de `count` repeticiones: una
 * como mínimo, vacía si no hay ninguna.
 */
export function laboratoryBacktestsPageCount(count: number): number {
  return Math.max(1, Math.ceil(count / LABORATORY_BACKTESTS_PAGE_SIZE));
}

interface LaboratoryBacktestsPage {
  readonly search_id: string;
  readonly page: number;
  readonly page_count: number;
  readonly backtest_count: number;
  readonly backtests: readonly z.infer<typeof laboratoryBacktestEntrySchema>[];
}

/**
 * Las reglas de una página de repeticiones de una búsqueda: sus totales, cuántas le tocan, cada una
 * una vez, de la búsqueda y de la más nueva a la más vieja, y cada una de `confirmationId`, la
 * confirmación de la página, o de ninguna.
 */
function backtestsPageIssues(
  value: LaboratoryBacktestsPage,
  confirmationId: string | null,
  context: z.core.$RefinementCtx,
): void {
  const issue = (message: string, path: (number | string)[]) => {
    context.addIssue({ code: 'custom', message, path });
  };
  if (value.page_count !== laboratoryBacktestsPageCount(value.backtest_count)) {
    issue('page_count son las páginas de backtest_count.', ['page_count']);
  }
  const expected =
    value.page > value.page_count
      ? 0
      : Math.min(
          LABORATORY_BACKTESTS_PAGE_SIZE,
          value.backtest_count - (value.page - 1) * LABORATORY_BACKTESTS_PAGE_SIZE,
        );
  if (value.backtests.length !== expected) {
    issue('La página tiene las repeticiones que le tocan.', ['backtests']);
  }
  if (new Set(value.backtests.map((item) => item.backtest_id)).size !== value.backtests.length) {
    issue('Cada backtest sale una vez.', ['backtests']);
  }
  value.backtests.forEach((item, index) => {
    if (item.search_id !== value.search_id) {
      issue('Cada backtest es de la búsqueda.', ['backtests', index, 'search_id']);
    }
    if (item.confirmation_id !== confirmationId) {
      issue(
        confirmationId === null
          ? 'Las repeticiones de la confirmación van en su propia página.'
          : 'Cada backtest es de la confirmación.',
        ['backtests', index, 'confirmation_id'],
      );
    }
    const newer = index === 0 ? undefined : value.backtests[index - 1];
    if (
      newer !== undefined &&
      (newer.registered_at_utc < item.registered_at_utc ||
        (newer.registered_at_utc === item.registered_at_utc &&
          newer.backtest_id <= item.backtest_id))
    ) {
      issue('Los backtests van del más nuevo al más viejo.', ['backtests', index]);
    }
  });
}

const backtestsPageShape = {
  search_id: researchIdSchema,
  page: z.number().int().min(1).max(LABORATORY_BACKTESTS_PAGE_MAX),
  page_count: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  backtest_count: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  backtests: z.array(laboratoryBacktestEntrySchema).max(LABORATORY_BACKTESTS_PAGE_SIZE),
};

/**
 * La respuesta de `GET /api/v1/laboratorio/busquedas/{id}/repeticiones` (ADR-0032 §5): una página de
 * las repeticiones de una búsqueda de la cuenta de la sesión, de la más nueva a la más vieja por su
 * hora de registro y, a igual hora, por su identidad, de mayor a menor, sin leer `permanente/`. Lleva
 * su número (`page`), cuántas páginas hay (`page_count`, una como mínimo) y cuántas repeticiones tiene
 * la búsqueda (`backtest_count`). Cada página tiene `LABORATORY_BACKTESTS_PAGE_SIZE`, salvo la última,
 * que tiene las que quedan, y una página después de la última va vacía, con los mismos totales. Son
 * las de sus finalistas: las de su confirmación en ticks van en
 * `GET /api/v1/laboratorio/busquedas/{id}/confirmacion/repeticiones` (PR 3d2 de ADR-0033 §9).
 */
export const laboratorySearchBacktestsSchema = z
  .strictObject(backtestsPageShape)
  .superRefine((value, context) => {
    backtestsPageIssues(value, null, context);
  })
  .meta({ id: 'LaboratorySearchBacktests', title: 'LaboratorySearchBacktests' });

/**
 * La respuesta de `GET /api/v1/laboratorio/busquedas/{id}/confirmacion/repeticiones` (ADR-0033 §4;
 * PR 3d2 de su §9): una página de las repeticiones de la confirmación en ticks de una búsqueda en
 * velas de la cuenta de la sesión, las de las versiones en ticks de sus finalistas, con las reglas de
 * las de la búsqueda. `confirmation_id` es su confirmación, o `null` si la búsqueda no tiene, y
 * entonces la página va vacía.
 */
export const laboratoryConfirmationBacktestsSchema = z
  .strictObject({ ...backtestsPageShape, confirmation_id: researchIdSchema.nullable() })
  .superRefine((value, context) => {
    backtestsPageIssues(value, value.confirmation_id, context);
    if (value.confirmation_id === null && value.backtest_count !== 0) {
      context.addIssue({
        code: 'custom',
        message: 'Sin confirmación no hay repeticiones de ella.',
        path: ['backtest_count'],
      });
    }
  })
  .meta({ id: 'LaboratoryConfirmationBacktests', title: 'LaboratoryConfirmationBacktests' });

/**
 * La respuesta de `GET /api/v1/laboratorio/busquedas/{id}/confirmacion` (ADR-0033 §3 y §4; PR 3d2 de
 * su §9): la confirmación en ticks de una búsqueda en velas de la cuenta de la sesión, o `null` si no
 * tiene, con su especificación, su identidad y la hora de su registro, y su resumen, si lo tiene, con
 * su identidad, su hora y cómo quedaron sus estadísticos (`consistent` o `inconsistent`), como los
 * registró la API, sin leer R2. Las filas de su resumen son las mediciones en ticks de sus
 * finalistas.
 */
export const laboratorySearchConfirmationSchema = z
  .strictObject({
    search_id: researchIdSchema,
    confirmation: z
      .strictObject({
        confirmation_id: researchIdSchema,
        registered_at_utc: utcTimestampMsSchema,
        spec: researchConfirmationSpecSchema,
        summary: z
          .strictObject({
            summary_id: researchIdSchema,
            summarized_at_utc: utcTimestampMsSchema,
            statistics: z.enum(['consistent', 'inconsistent']),
            summary: researchConfirmationSummarySchema,
          })
          .nullable(),
      })
      .nullable(),
  })
  .superRefine((value, context) => {
    const issue = (message: string, path: (number | string)[]) => {
      context.addIssue({ code: 'custom', message, path });
    };
    const { confirmation } = value;
    if (confirmation === null) {
      return;
    }
    if (confirmation.spec.search_id !== value.search_id) {
      issue('La confirmación es de la búsqueda.', ['confirmation', 'spec', 'search_id']);
    }
    if (deriveResearchConfirmationId(confirmation.spec) !== confirmation.confirmation_id) {
      issue('confirmation_id es la identidad de la especificación.', [
        'confirmation',
        'confirmation_id',
      ]);
    }
    const { summary } = confirmation;
    if (summary !== null) {
      if (summary.summary.confirmation_id !== confirmation.confirmation_id) {
        issue('El resumen es el de la confirmación.', [
          'confirmation',
          'summary',
          'summary',
          'confirmation_id',
        ]);
      }
      if (`sha256:${researchDocumentSha256(summary.summary)}` !== summary.summary_id) {
        issue('summary_id es la identidad del resumen.', ['confirmation', 'summary', 'summary_id']);
      }
    }
  }, LABORATORY_RULES)
  .meta({ id: 'LaboratorySearchConfirmation', title: 'LaboratorySearchConfirmation' });

/**
 * La respuesta de `GET /api/v1/laboratorio/backtests/{id}`: una repetición de la cuenta de la sesión,
 * con su `BacktestSpec` y su `BacktestResult`, leídos de `permanente/` de `buoh-investigacion`, de
 * donde sale su bloque de contexto (ADR-0024 §10, «El Laboratorio»). Cada uno es `null` si su objeto
 * no está o no vale: el `BacktestSpec`, con el SHA-256 de la identidad del backtest como nombre, y el
 * resultado, con `result_sha256`. Los dos son del backtest: el `BacktestSpec` tiene su identidad y su
 * versión de estrategia, y el resultado, su identidad, su estado y su código.
 */
export const laboratoryBacktestSchema = z
  .strictObject({
    backtest: laboratoryBacktestEntrySchema,
    spec: backtestSpecSchema.nullable(),
    result: backtestResultSchema.nullable(),
  })
  .superRefine((value, context) => {
    const issue = (message: string, path: (number | string)[]) => {
      context.addIssue({ code: 'custom', message, path });
    };
    const { backtest, spec, result } = value;
    if (spec !== null) {
      if (deriveBacktestId(spec) !== backtest.backtest_id) {
        issue('backtest_id es la identidad del BacktestSpec.', ['spec']);
      }
      if (spec.strategy_version_id !== backtest.strategy_version_id) {
        issue('El BacktestSpec es de la versión de la estrategia.', [
          'spec',
          'strategy_version_id',
        ]);
      }
    }
    if (result !== null) {
      if (researchDocumentSha256(result) !== backtest.result_sha256) {
        issue('result_sha256 es el SHA-256 del JCS del resultado.', ['result']);
      }
      if (result.backtest_id !== backtest.backtest_id) {
        issue('El resultado es del backtest.', ['result', 'backtest_id']);
      }
      if (result.status !== backtest.status || result.error_code !== backtest.error_code) {
        issue('El resultado tiene el estado y el código registrados.', ['result', 'status']);
      }
    }
  }, LABORATORY_RULES)
  .meta({ id: 'LaboratoryBacktest', title: 'LaboratoryBacktest' });

/** Los parámetros de ruta de `GET /api/v1/laboratorio/backtests/{id}`: la identidad del backtest. */
export const laboratoryBacktestParamsSchema = z.strictObject({ id: researchIdSchema });

// --- ADR-0027: las 5 finalistas de cada búsqueda (§6, «Las 5 finalistas»; PR 5b de su §9) ---

/** Cuántas finalistas muestra la tarjeta de cada búsqueda (ADR-0027 §1, punto 12). */
export const LABORATORY_FINALISTS_SHOWN = 5;
/**
 * Las operaciones mínimas de la repetición sobre validación de una finalista que entra: las de la
 * muestra mínima de ADR-0025 §4. Con menos, o ninguna, la caída es casi cero (ADR-0027 §6).
 */
export const LABORATORY_FINALISTS_MIN_TRADES = 30;

/** Un decimal de `fixed6Schema` (sin signo, 6 decimales) en millonésimas, para compararlo exacto. */
function fixed6Micros(value: string): bigint {
  return BigInt(value.replace('.', ''));
}

/**
 * Lo que ordena las finalistas que entran (ADR-0027 §6, «El orden»): primero la menor peor caída
 * (`max_drawdown.percent`); con la misma, el mayor resultado después de costos (`net_result_cents`);
 * y con el mismo, el menor número de candidata. Negativo si `a` va antes que `b`.
 */
export function compareLaboratoryFinalists(
  a: {
    readonly candidate_number: number;
    readonly max_drawdown_percent: string;
    readonly net_result_cents: number;
  },
  b: {
    readonly candidate_number: number;
    readonly max_drawdown_percent: string;
    readonly net_result_cents: number;
  },
): number {
  const drawdown = fixed6Micros(a.max_drawdown_percent) - fixed6Micros(b.max_drawdown_percent);
  if (drawdown !== 0n) {
    return drawdown < 0n ? -1 : 1;
  }
  if (a.net_result_cents !== b.net_result_cents) {
    return b.net_result_cents - a.net_result_cents;
  }
  return a.candidate_number - b.candidate_number;
}

/**
 * Una de las finalistas que muestra la tarjeta: su número de candidata en el resumen; su repetición
 * sobre validación, sin variante, terminada y con la paridad en `match`; su `BacktestResult`, con
 * al menos 30 operaciones, de donde salen sus cifras; su `BacktestSpec`, `null` si no está o no
 * vale, y entonces la tarjeta no da cifras; y su definición, de `permanente/estrategias/`, `null` si
 * no está guardada o no vale (PR 5a de ADR-0027 §9).
 */
const laboratoryFinalistSchema = z.strictObject({
  candidate_number: nonNegativeIntegerSchema,
  backtest: laboratoryBacktestEntrySchema,
  result: backtestResultSchema,
  spec: backtestSpecSchema.nullable(),
  definition: strategyDefinitionSchema.nullable(),
});

/**
 * La respuesta de `GET /api/v1/laboratorio/busquedas/{id}/finalistas` (ADR-0027 §6, «Las 5
 * finalistas»): de una búsqueda con resumen de la cuenta de la sesión, cuántas finalistas tiene su
 * resumen, cuántas entran y cuántas quedan fuera por cada motivo, y las 5 que entran con menor caída,
 * en su orden (`compareLaboratoryFinalists`). Una finalista entra si su repetición sobre validación,
 * sin variante, está registrada `completed`, con la paridad en `match`, y su resultado tiene al menos
 * 30 operaciones. Quedan fuera:
 * - `not_registered`: sin esa repetición registrada;
 * - `failed`: la repetición falló;
 * - `mismatch`: su paridad es `mismatch`;
 * - `unreadable`: su resultado no está en `permanente/` o no vale, así que no se saben sus cifras;
 * - `few_trades`: con menos de 30 operaciones.
 * Nada de esto es evidencia: las cifras son de la repetición en el VPS, no de la réplica de la API.
 */
export const laboratorySearchFinalistsSchema = z
  .strictObject({
    search_id: researchIdSchema,
    finalists: z.number().int().min(0).max(1000),
    eligible: z.number().int().min(0).max(1000),
    excluded: z.strictObject({
      not_registered: z.number().int().min(0).max(1000),
      failed: z.number().int().min(0).max(1000),
      mismatch: z.number().int().min(0).max(1000),
      unreadable: z.number().int().min(0).max(1000),
      few_trades: z.number().int().min(0).max(1000),
    }),
    shown: z.array(laboratoryFinalistSchema).max(LABORATORY_FINALISTS_SHOWN),
  })
  .superRefine((value, context) => {
    const issue = (message: string, path: (number | string)[]) => {
      context.addIssue({ code: 'custom', message, path });
    };
    const { excluded } = value;
    const out =
      excluded.not_registered +
      excluded.failed +
      excluded.mismatch +
      excluded.unreadable +
      excluded.few_trades;
    if (value.eligible + out !== value.finalists) {
      issue('Cada finalista entra o queda fuera por un motivo.', ['eligible']);
    }
    if (value.shown.length !== Math.min(LABORATORY_FINALISTS_SHOWN, value.eligible)) {
      issue('La tarjeta muestra las 5 que entran, o todas si entran menos.', ['shown']);
    }
    // Dos finalistas con la misma definición, que el resumen admite, comparten su repetición.
    const numbers = new Set(value.shown.map((item) => item.candidate_number));
    if (numbers.size !== value.shown.length) {
      issue('Cada finalista sale una vez.', ['shown']);
    }
    value.shown.forEach((item, index) => {
      const { backtest, result, spec, definition } = item;
      const at = (...path: (number | string)[]) => ['shown', index, ...path];
      if (backtest.search_id !== value.search_id) {
        issue('La repetición es de la búsqueda.', at('backtest', 'search_id'));
      }
      // Las de su confirmación en ticks no son de sus finalistas (PR 3d2 de ADR-0033 §9).
      if (backtest.confirmation_id !== null) {
        issue('La repetición es de una finalista, no de su confirmación.', [
          ...at('backtest', 'confirmation_id'),
        ]);
      }
      if (
        backtest.window !== 'validation' ||
        backtest.variant !== null ||
        backtest.status !== 'completed' ||
        backtest.parity !== 'match'
      ) {
        issue(
          'Entra la repetición sobre validación, sin variante, terminada y que coincide.',
          at('backtest'),
        );
      }
      if (researchDocumentSha256(result) !== backtest.result_sha256) {
        issue('result_sha256 es el SHA-256 del JCS del resultado.', at('result'));
      }
      if (result.backtest_id !== backtest.backtest_id || result.status !== backtest.status) {
        issue('El resultado es de la repetición, con su estado.', at('result'));
      }
      if (result.metrics === null || result.metrics.trade_count < LABORATORY_FINALISTS_MIN_TRADES) {
        issue('Una finalista que entra tiene al menos 30 operaciones.', at('result', 'metrics'));
      }
      if (spec !== null) {
        if (deriveBacktestId(spec) !== backtest.backtest_id) {
          issue('backtest_id es la identidad del BacktestSpec.', at('spec'));
        }
        if (spec.strategy_version_id !== backtest.strategy_version_id) {
          issue('El BacktestSpec es de la versión de la estrategia.', at('spec'));
        }
      }
      if (
        definition !== null &&
        deriveStrategyVersionId(definition) !== backtest.strategy_version_id
      ) {
        issue('La definición es la de la versión de la estrategia.', at('definition'));
      }
      const before = value.shown[index - 1];
      if (
        before?.result.metrics != null &&
        result.metrics !== null &&
        compareLaboratoryFinalists(
          {
            candidate_number: before.candidate_number,
            max_drawdown_percent: before.result.metrics.max_drawdown.percent,
            net_result_cents: before.result.metrics.net_result_cents,
          },
          {
            candidate_number: item.candidate_number,
            max_drawdown_percent: result.metrics.max_drawdown.percent,
            net_result_cents: result.metrics.net_result_cents,
          },
        ) >= 0
      ) {
        issue(
          'Las finalistas van de la menor peor caída a la mayor, con sus desempates.',
          at('candidate_number'),
        );
      }
    });
  }, LABORATORY_RULES)
  .meta({ id: 'LaboratorySearchFinalists', title: 'LaboratorySearchFinalists' });

/** Los parámetros de ruta de `GET /api/v1/laboratorio/busquedas/{id}/finalistas`: la búsqueda. */
export const laboratorySearchFinalistsParamsSchema = z.strictObject({ id: researchIdSchema });

export type ApiErrorCode = z.infer<typeof apiErrorCodeSchema>;
export type ApiError = z.infer<typeof apiErrorSchema>;
export type ApiHealth = z.infer<typeof apiHealthSchema>;
export type PasswordRejectionReason = z.infer<typeof passwordRejectionReasonSchema>;
export type LinkPurpose = z.infer<typeof linkPurposeSchema>;
export type LinkSecretRequest = z.infer<typeof linkSecretRequestSchema>;
export type LinkSecret = z.infer<typeof linkSecretSchema>;
export type LinkUseRequest = z.infer<typeof linkUseRequestSchema>;
export type LinkUse = z.infer<typeof linkUseSchema>;
export type SessionLoginRequest = z.infer<typeof sessionLoginRequestSchema>;
export type SessionInfo = z.infer<typeof sessionInfoSchema>;
export type SessionsClosedResult = z.infer<typeof sessionsClosedResultSchema>;
export type AuditEventsResponse = z.infer<typeof auditEventsResponseSchema>;
export type DataHealth = z.infer<typeof dataHealthSchema>;
export type DataChartQuery = z.infer<typeof dataChartQuerySchema>;
export type DataChart = z.infer<typeof dataChartSchema>;
export type DataChartGap = DataChart['gaps'][number];
export type DataCatalog = z.infer<typeof dataCatalogSchema>;
export type DataEvents = z.infer<typeof dataEventsSchema>;
export type DataEventsSequence = DataEvents['sequences'][number];
export type DataEvent = DataEventsSequence['events'][number];
export type DataDatasetsPageParams = z.infer<typeof dataDatasetsPageParamsSchema>;
export type DataDatasetsPageQuery = z.infer<typeof dataDatasetsPageQuerySchema>;
export type DataDatasetSummaries = z.infer<typeof dataDatasetSummariesSchema>;
export type DataDatasetSequenceSummary = DataDatasetSummaries['sequences'][number];
export type DataDatasetsPage = z.infer<typeof dataDatasetsPageSchema>;
export type DataDataset = DataDatasetsPage['datasets'][number];
export type Theme = z.infer<typeof themeSchema>;
export type AccountPreferences = z.infer<typeof accountPreferencesSchema>;
export type PreferencesRequest = z.infer<typeof preferencesRequestSchema>;
export type ResearchSearchRejection = z.infer<typeof researchSearchRejectionSchema>;
export type ResearchSequenceData = z.infer<typeof researchSequenceDataSchema>;
export type ResearchDatasets = z.infer<typeof researchDatasetsSchema>;
export type ResearchDatasetCoverage = z.infer<typeof researchDatasetCoverageSchema>;
export type ResearchDatasetManifest = z.infer<typeof researchDatasetManifestSchema>;
export type ResearchSearchRegistration = z.infer<typeof researchSearchRegistrationSchema>;
export type ResearchSearch = z.infer<typeof researchSearchSchema>;
export type ResearchSearchParams = z.infer<typeof researchSearchParamsSchema>;
export type ResearchSummaryRejection = z.infer<typeof researchSummaryRejectionSchema>;
export type ResearchBacktestRejection = z.infer<typeof researchBacktestRejectionSchema>;
export type ResearchBacktest = z.infer<typeof researchBacktestSchema>;
export type ResearchBacktestRegistration = z.infer<typeof researchBacktestRegistrationSchema>;
export type ResearchBacktestVariant = (typeof RESEARCH_BACKTEST_VARIANTS)[number];
export type ResearchSearchSummaryRegistration = z.infer<
  typeof researchSearchSummaryRegistrationSchema
>;
export type ResearchConfirmationRejection = z.infer<typeof researchConfirmationRejectionSchema>;
export type ResearchConfirmationRegistration = z.infer<
  typeof researchConfirmationRegistrationStructuralSchema
>;
export type ResearchConfirmationParams = z.infer<typeof researchConfirmationParamsSchema>;
export type ResearchConfirmationSummaryRegistration = z.infer<
  typeof researchConfirmationSummaryRegistrationSchema
>;
export type StrategyLifecycleState = (typeof STRATEGY_LIFECYCLE_STATES)[number];
export type StrategyLifecycleActor = (typeof STRATEGY_LIFECYCLE_ACTORS)[number];
export type StrategyLifecycleEvent = z.infer<typeof strategyLifecycleEventSchema>;
export type StrategyActionRejection = z.infer<typeof strategyActionRejectionSchema>;
export type StrategyVersions = z.infer<typeof strategyVersionsSchema>;
export type StrategyVersionEntry = StrategyVersions['versions'][number];
export type StrategyVersion = z.infer<typeof strategyVersionSchema>;
export type StrategyVersionParams = z.infer<typeof strategyVersionParamsSchema>;
export type LaboratoryEngine = z.infer<typeof laboratoryEngineSchema>;
export type LaboratorySearches = z.infer<typeof laboratorySearchesSchema>;
export type LaboratorySearchEntry = LaboratorySearches['searches'][number];
export type LaboratorySearch = z.infer<typeof laboratorySearchSchema>;
export type LaboratorySearchParams = z.infer<typeof laboratorySearchParamsSchema>;
export type LaboratoryReports = z.infer<typeof laboratoryReportsSchema>;
export type LaboratoryReport = z.infer<typeof laboratoryReportSchema>;
export type LaboratoryReportParams = z.infer<typeof laboratoryReportParamsSchema>;
export type LaboratorySearchBacktestsQuery = z.infer<typeof laboratorySearchBacktestsQuerySchema>;
export type LaboratorySearchBacktestsParams = z.infer<typeof laboratorySearchBacktestsParamsSchema>;
export type LaboratorySearchBacktests = z.infer<typeof laboratorySearchBacktestsSchema>;
export type LaboratoryConfirmationBacktests = z.infer<typeof laboratoryConfirmationBacktestsSchema>;
export type LaboratorySearchConfirmation = z.infer<typeof laboratorySearchConfirmationSchema>;
export type LaboratoryBacktestEntry = LaboratorySearchBacktests['backtests'][number];
export type LaboratoryBacktest = z.infer<typeof laboratoryBacktestSchema>;
export type LaboratoryBacktestParams = z.infer<typeof laboratoryBacktestParamsSchema>;
export type LaboratorySearchFinalists = z.infer<typeof laboratorySearchFinalistsSchema>;
export type LaboratoryFinalist = LaboratorySearchFinalists['shown'][number];
export type LaboratorySearchFinalistsParams = z.infer<typeof laboratorySearchFinalistsParamsSchema>;
