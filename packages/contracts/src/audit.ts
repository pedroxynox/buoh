import { z } from 'zod';

import {
  NO_RESULT_CODES,
  NOT_VALIDATED_CODES,
  ownerTextSchema,
  RESEARCH_FAMILY_FAILURES,
  REVIEW_FAILURE_CODES,
} from './evaluation.js';
import { compareUtc, isSortedUnique, utcTimestampMsSchema, uuidV7Schema } from './scalars.js';

/**
 * `AuditEvent` (ADR-0019 §5 y §6; contratos de dominio, «AuditEvent»): una entrada de la auditoría
 * de la API, que se guarda en `buoh_api.audit_events` y nunca se modifica ni se borra. Dice quién
 * hizo qué, cuándo, por qué y sobre qué objetos. No tiene ningún campo para un secreto, una
 * dirección IP, el navegador ni el nombre de usuario escrito en un intento fallido.
 */

/**
 * Versiones de `AuditEvent` con lector. Cada incremento que suma acciones sube el minor (plan de
 * Fase 2, §9); la 1.0.0 trae las de F2.3; la 1.1.0, las del motor de investigación (ADR-0023 §5); y
 * la 1.2.0, las de F2.7, el registro de las repeticiones de las finalistas (ADR-0024 §10); la
 * 1.3.0, las siete de F2.8 (ADR-0025 §12); la 1.4.0, las tres de F2.9, la pausa, la reanudación y
 * la retirada de una versión en `shadow` por el propietario (ADR-0026 §4); la 1.5.0, la de F2.10,
 * la pausa por deriva (ADR-0025 §9 y §12; PR 7b de ADR-0026 §13); y la 1.6.0, las dos de la
 * confirmación en ticks de una búsqueda en velas (ADR-0033 §3 y §4; PR 3b1 de su §9). Lo de cada
 * versión vale en las siguientes. Otra versión se rechaza.
 */
export const AUDIT_EVENT_SCHEMA_VERSIONS = [
  '1.0.0',
  '1.1.0',
  '1.2.0',
  '1.3.0',
  '1.4.0',
  '1.5.0',
  '1.6.0',
] as const;

/**
 * El autor de una entrada: la cuenta de la sesión (`account`), la orden `cuenta` desde la consola
 * de Render (`operator`), la propia API (`system`), quien todavía no tiene sesión (`anonymous`) o,
 * desde la 1.1.0, el motor de investigación con su credencial (`research_engine`).
 */
export const auditActorSchema = z.enum([
  'account',
  'operator',
  'system',
  'anonymous',
  'research_engine',
]);

/** Las clases de objeto con un identificador UUIDv7: las de F2.3 y la credencial del motor. */
const UUID_OBJECT_KINDS = [
  'account',
  'credential',
  'link',
  'research_credential',
  'session',
] as const;
/**
 * Las de la investigación que se nombran por su hash (ADR-0023 §5), `sha256:` y el SHA-256 de su
 * JCS: el conjunto de datasets, la búsqueda, cuyo identificador es el de su especificación, y su
 * resumen; y, desde la 1.2.0 (ADR-0024 §10), el backtest, cuyo identificador es el de su
 * `BacktestSpec`, su resultado y la versión de la estrategia (`deriveStrategyVersionId`); y, desde la
 * 1.3.0 (ADR-0025 §12), el informe de evidencia, la congelación, los estadísticos de una búsqueda,
 * el resultado fuera de muestra, el registro previo, la réplica y la huella de las reglas; y, desde
 * la 1.6.0 (ADR-0033 §3 y §4), la confirmación, cuyo identificador es el de su especificación
 * (`deriveResearchConfirmationId`), y su resumen.
 */
const HASH_OBJECT_KINDS = [
  'evidence_report',
  'research_backtest',
  'research_backtest_result',
  'research_candidate_freeze',
  'research_confirmation',
  'research_confirmation_summary',
  'research_dataset_set',
  'research_search',
  'research_search_statistics',
  'research_search_summary',
  'strategy_oos_result',
  'strategy_pre_registration',
  'strategy_replica',
  'strategy_rules',
  'strategy_version',
] as const;

/** Las clases de objeto que solo existen desde la 1.2.0. */
const V1_2_OBJECT_KINDS: readonly string[] = [
  'research_backtest',
  'research_backtest_result',
  'strategy_version',
];

/** Las clases de objeto que solo existen desde la 1.3.0. */
const V1_3_OBJECT_KINDS: readonly string[] = [
  'evidence_report',
  'research_candidate_freeze',
  'research_search_statistics',
  'strategy_oos_result',
  'strategy_pre_registration',
  'strategy_replica',
  'strategy_rules',
];

/** Las clases de objeto que solo existen desde la 1.6.0. */
const V1_6_OBJECT_KINDS: readonly string[] = [
  'research_confirmation',
  'research_confirmation_summary',
];

/** Las clases de los objetos que afecta una entrada. */
export const auditObjectKindSchema = z.enum([...UUID_OBJECT_KINDS, ...HASH_OBJECT_KINDS]);

/**
 * Un objeto afectado. Nunca un token, un hash con clave ni un nombre: su identificador, o el hash de
 * su contenido, que no tiene clave y no revela nada que la cuenta no vea ya.
 */
export const auditObjectSchema = z.union([
  z.strictObject({ kind: z.enum(UUID_OBJECT_KINDS), id: uuidV7Schema }),
  z.strictObject({
    kind: z.enum(HASH_OBJECT_KINDS),
    id: z.string().regex(/^sha256:[0-9a-f]{64}$/u),
  }),
]);

/**
 * Las acciones de la versión 1.6.0: las de F2.3 (ADR-0019 §5), las del motor, las de la evaluación
 * de F2.8 (ADR-0025 §12), las de F2.9 (ADR-0026 §4), la de F2.10 (ADR-0025 §12) y las de la
 * confirmación (ADR-0033 §3 y §4), en orden.
 */
export const AUDIT_ACTIONS = [
  'account_enrolled',
  'credential_disabled',
  'credential_reset',
  'link_created',
  'link_used',
  'login_failed',
  'login_failures',
  'oos_test_completed',
  'research_backtest_registered',
  'research_candidate_frozen',
  'research_confirmation_registered',
  'research_confirmation_summarized',
  'research_credential_created',
  'research_credential_revoked',
  'research_family_computed',
  'research_freeze_rejected',
  'research_requests_rejected',
  'research_search_registered',
  'research_search_summarized',
  'session_closed',
  'session_started',
  'sessions_closed',
  'strategy_drift_detected',
  'strategy_paused',
  'strategy_promoted',
  'strategy_rejected',
  'strategy_resumed',
  'strategy_retired',
  'strategy_reviewed',
] as const;

/** Las acciones del motor de investigación (ADR-0023 §5), que se admiten desde la 1.1.0. */
const RESEARCH_ACTIONS: readonly string[] = AUDIT_ACTIONS.filter((action) =>
  action.startsWith('research_'),
);

/** Las acciones que solo existen desde la 1.2.0. */
const V1_2_ACTIONS: readonly string[] = ['research_backtest_registered'];

/** Las acciones de la evaluación de F2.8, que solo existen desde la 1.3.0 (ADR-0025 §12). */
const V1_3_ACTIONS: readonly string[] = [
  'oos_test_completed',
  'research_candidate_frozen',
  'research_family_computed',
  'research_freeze_rejected',
  'strategy_promoted',
  'strategy_rejected',
  'strategy_reviewed',
];

/**
 * Las del propietario sobre una versión en `shadow` (ADR-0026 §4), que solo existen desde la 1.4.0:
 * la pausa, la reanudación y la retirada.
 */
const V1_4_ACTIONS: readonly string[] = ['strategy_paused', 'strategy_resumed', 'strategy_retired'];

/** La de F2.10, la pausa por deriva (ADR-0025 §9 y §12), que solo existe desde la 1.5.0. */
const V1_5_ACTIONS: readonly string[] = ['strategy_drift_detected'];

/**
 * Las de la confirmación en ticks de una búsqueda en velas (ADR-0033 §3 y §4), que solo existen desde
 * la 1.6.0.
 */
const V1_6_ACTIONS: readonly string[] = [
  'research_confirmation_registered',
  'research_confirmation_summarized',
];

/**
 * Las acciones cuyos objetos se comprueban uno por uno: las del motor, también las de la
 * confirmación, las de la evaluación y las de F2.9 y F2.10.
 */
const CHECKED_ACTIONS: readonly string[] = [
  ...RESEARCH_ACTIONS,
  ...V1_3_ACTIONS,
  ...V1_4_ACTIONS,
  ...V1_5_ACTIONS,
];

/**
 * Las clases que solo nombran esas acciones: las de la investigación y las de la evaluación, también
 * la versión de la estrategia.
 */
const researchKind = (kind: string): boolean =>
  kind.startsWith('research_') || kind.startsWith('strategy_') || kind === 'evidence_report';

const schemaVersion = z.enum(AUDIT_EVENT_SCHEMA_VERSIONS);
/** El identificador de la petición que causó la entrada: el UUID de `ApiError` (ADR-0019 §6). */
const requestId = z.uuid();
const objects = z.array(auditObjectSchema);
const failureCount = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
/** `cuenta alta` o `cuenta restablecer` crearon un enlace, y el anterior de la cuenta dejó de valer. */
const linkCreatedSchema = z.strictObject({
  schema_version: schemaVersion,
  audit_event_id: uuidV7Schema,
  occurred_at_utc: utcTimestampMsSchema,
  account_id: uuidV7Schema,
  actor: z.literal('operator'),
  action: z.literal('link_created'),
  reason: z.enum(['enrollment', 'reset']),
  objects,
  request_id: z.null(),
});

/** Alguien sin sesión usó un enlace válido: de alta (`enrollment`) o de restablecimiento. */
const linkUsedSchema = z.strictObject({
  schema_version: schemaVersion,
  audit_event_id: uuidV7Schema,
  occurred_at_utc: utcTimestampMsSchema,
  account_id: uuidV7Schema,
  actor: z.literal('anonymous'),
  action: z.literal('link_used'),
  reason: z.enum(['enrollment', 'reset']),
  objects,
  request_id: requestId,
});

/** El alta de la cuenta terminó con su enlace: su primera credencial, con un código válido. */
const accountEnrolledSchema = z.strictObject({
  schema_version: schemaVersion,
  audit_event_id: uuidV7Schema,
  occurred_at_utc: utcTimestampMsSchema,
  account_id: uuidV7Schema,
  actor: z.literal('anonymous'),
  action: z.literal('account_enrolled'),
  reason: z.literal('enrollment_link'),
  objects,
  request_id: requestId,
});

/** Un restablecimiento terminó: la credencial nueva vale y la anterior queda deshabilitada. */
const credentialResetSchema = z.strictObject({
  schema_version: schemaVersion,
  audit_event_id: uuidV7Schema,
  occurred_at_utc: utcTimestampMsSchema,
  account_id: uuidV7Schema,
  actor: z.literal('anonymous'),
  action: z.literal('credential_reset'),
  reason: z.literal('reset_link'),
  objects,
  request_id: requestId,
});

/** La API deshabilitó la credencial con su fallo número 100 seguido (ADR-0019 §1). */
const credentialDisabledSchema = z.strictObject({
  schema_version: schemaVersion,
  audit_event_id: uuidV7Schema,
  occurred_at_utc: utcTimestampMsSchema,
  account_id: uuidV7Schema,
  actor: z.literal('system'),
  action: z.literal('credential_disabled'),
  reason: z.literal('failure_limit'),
  objects,
  request_id: requestId,
});

/** Un inicio de sesión con la contraseña y el código válidos. */
const sessionStartedSchema = z.strictObject({
  schema_version: schemaVersion,
  audit_event_id: uuidV7Schema,
  occurred_at_utc: utcTimestampMsSchema,
  account_id: uuidV7Schema,
  actor: z.literal('account'),
  action: z.literal('session_started'),
  reason: z.literal('password_and_totp'),
  objects,
  request_id: requestId,
});

/** Un intento fallido con una cuenta que existe y su credencial vigente: uno por entrada (§5). */
const loginFailedSchema = z.strictObject({
  schema_version: schemaVersion,
  audit_event_id: uuidV7Schema,
  occurred_at_utc: utcTimestampMsSchema,
  account_id: uuidV7Schema,
  actor: z.literal('anonymous'),
  action: z.literal('login_failed'),
  reason: z.literal('invalid_credentials'),
  objects,
  request_id: requestId,
});

/**
 * Los demás intentos fallidos de una ventana de 5 minutos, agrupados por clase y, si la hay, por
 * cuenta (§5): los de un nombre que no existe (`unknown_username`), los que llegan a una credencial
 * deshabilitada (`disabled_credential`) y los que rechaza un límite (`rate_limited`). Lleva su
 * número y el principio de su ventana, y no es de ninguna petición.
 */
const loginFailuresSchema = z.strictObject({
  schema_version: schemaVersion,
  audit_event_id: uuidV7Schema,
  occurred_at_utc: utcTimestampMsSchema,
  account_id: uuidV7Schema.nullable(),
  actor: z.literal('anonymous'),
  action: z.literal('login_failures'),
  reason: z.enum(['unknown_username', 'disabled_credential', 'rate_limited']),
  objects,
  request_id: z.null(),
  failure_count: failureCount,
  window_started_at_utc: utcTimestampMsSchema,
});

/** Se cerró una sesión: «Cerrar sesión» (`logout`) o el tope de 10 sesiones (`session_limit`). */
const sessionClosedSchema = z.strictObject({
  schema_version: schemaVersion,
  audit_event_id: uuidV7Schema,
  occurred_at_utc: utcTimestampMsSchema,
  account_id: uuidV7Schema,
  actor: z.enum(['account', 'system']),
  action: z.literal('session_closed'),
  reason: z.enum(['logout', 'session_limit']),
  objects,
  request_id: requestId,
});

/**
 * Se cerraron varias sesiones: «Cerrar las demás sesiones» (`other_sessions`), `cuenta
 * cerrar-sesiones` (`operator_command`) o un restablecimiento (`credential_reset`).
 */
const sessionsClosedSchema = z.strictObject({
  schema_version: schemaVersion,
  audit_event_id: uuidV7Schema,
  occurred_at_utc: utcTimestampMsSchema,
  account_id: uuidV7Schema,
  actor: z.enum(['account', 'operator', 'system']),
  action: z.literal('sessions_closed'),
  reason: z.enum(['other_sessions', 'operator_command', 'credential_reset']),
  objects,
  request_id: requestId.nullable(),
});

/**
 * `cuenta motor crear` creó la credencial del motor de la cuenta (`created`) o la creó y anuló la
 * anterior (`replaced`), que también nombra (ADR-0023 §5).
 */
const researchCredentialCreatedSchema = z.strictObject({
  schema_version: schemaVersion,
  audit_event_id: uuidV7Schema,
  occurred_at_utc: utcTimestampMsSchema,
  account_id: uuidV7Schema,
  actor: z.literal('operator'),
  action: z.literal('research_credential_created'),
  reason: z.enum(['created', 'replaced']),
  objects,
  request_id: z.null(),
});

/** `cuenta motor revocar` anuló la credencial del motor de la cuenta. */
const researchCredentialRevokedSchema = z.strictObject({
  schema_version: schemaVersion,
  audit_event_id: uuidV7Schema,
  occurred_at_utc: utcTimestampMsSchema,
  account_id: uuidV7Schema,
  actor: z.literal('operator'),
  action: z.literal('research_credential_revoked'),
  reason: z.literal('revoked'),
  objects,
  request_id: z.null(),
});

/** El motor registró una búsqueda, con su conjunto de datasets (ADR-0023 §6). */
const researchSearchRegisteredSchema = z.strictObject({
  schema_version: schemaVersion,
  audit_event_id: uuidV7Schema,
  occurred_at_utc: utcTimestampMsSchema,
  account_id: uuidV7Schema,
  actor: z.literal('research_engine'),
  action: z.literal('research_search_registered'),
  reason: z.literal('registered'),
  objects,
  request_id: requestId,
});

/** El motor registró el resumen de una búsqueda, terminada o interrumpida (ADR-0023 §6). */
const researchSearchSummarizedSchema = z.strictObject({
  schema_version: schemaVersion,
  audit_event_id: uuidV7Schema,
  occurred_at_utc: utcTimestampMsSchema,
  account_id: uuidV7Schema,
  actor: z.literal('research_engine'),
  action: z.literal('research_search_summarized'),
  reason: z.enum(['completed', 'interrupted']),
  objects,
  request_id: requestId,
});

/**
 * El motor registró la confirmación en ticks de una búsqueda del oro en velas, antes de medir, con
 * el conjunto de datasets de su serie de ticks (ADR-0033 §3).
 */
const researchConfirmationRegisteredSchema = z.strictObject({
  schema_version: schemaVersion,
  audit_event_id: uuidV7Schema,
  occurred_at_utc: utcTimestampMsSchema,
  account_id: uuidV7Schema,
  actor: z.literal('research_engine'),
  action: z.literal('research_confirmation_registered'),
  reason: z.literal('registered'),
  objects,
  request_id: requestId,
});

/**
 * El motor registró el resumen de una confirmación, terminada o interrumpida a las 12 horas
 * (ADR-0033 §4).
 */
const researchConfirmationSummarizedSchema = z.strictObject({
  schema_version: schemaVersion,
  audit_event_id: uuidV7Schema,
  occurred_at_utc: utcTimestampMsSchema,
  account_id: uuidV7Schema,
  actor: z.literal('research_engine'),
  action: z.literal('research_confirmation_summarized'),
  reason: z.enum(['completed', 'interrupted']),
  objects,
  request_id: requestId,
});

/**
 * El motor registró la repetición de una finalista en `apps/backtest`, terminada o fallida, con su
 * resultado en `permanente/` de `buoh-investigacion` (ADR-0024 §10).
 */
const researchBacktestRegisteredSchema = z.strictObject({
  schema_version: schemaVersion,
  audit_event_id: uuidV7Schema,
  occurred_at_utc: utcTimestampMsSchema,
  account_id: uuidV7Schema,
  actor: z.literal('research_engine'),
  action: z.literal('research_backtest_registered'),
  reason: z.enum(['completed', 'failed']),
  objects,
  request_id: requestId,
});

/**
 * Las peticiones de las rutas del motor que rechazó la credencial o un límite en una ventana de 5
 * minutos, agrupadas por motivo y por credencial, como `login_failures` (ADR-0023 §5). Con un token
 * que existe, también revocado, lleva su cuenta y su credencial; con uno que no existe
 * (`unknown_credential`), ninguna.
 */
const researchRequestsRejectedSchema = z.strictObject({
  schema_version: schemaVersion,
  audit_event_id: uuidV7Schema,
  occurred_at_utc: utcTimestampMsSchema,
  account_id: uuidV7Schema.nullable(),
  actor: z.literal('anonymous'),
  action: z.literal('research_requests_rejected'),
  reason: z.enum([
    'address_not_allowed',
    'limit_reached',
    'rate_limited',
    'revoked_credential',
    'unknown_credential',
  ]),
  objects,
  request_id: z.null(),
  failure_count: failureCount,
  window_started_at_utc: utcTimestampMsSchema,
});

/**
 * La API calculó en su cola los estadísticos de una búsqueda desde sus listas (ADR-0025 §3):
 * `consistent`, iguales a los del resumen; `inconsistent`, distintos; o `failed`, con su código.
 */
const researchFamilyComputedSchema = z.strictObject({
  schema_version: schemaVersion,
  audit_event_id: uuidV7Schema,
  occurred_at_utc: utcTimestampMsSchema,
  account_id: uuidV7Schema,
  actor: z.literal('system'),
  action: z.literal('research_family_computed'),
  reason: z.enum(['consistent', 'inconsistent', 'failed']),
  code: z.enum(RESEARCH_FAMILY_FAILURES).nullable(),
  objects,
  request_id: z.null(),
});

/** El motor congeló una candidata (ADR-0025 §5), o una de demostración (§4). */
const researchCandidateFrozenSchema = z.strictObject({
  schema_version: schemaVersion,
  audit_event_id: uuidV7Schema,
  occurred_at_utc: utcTimestampMsSchema,
  account_id: uuidV7Schema,
  actor: z.literal('research_engine'),
  action: z.literal('research_candidate_frozen'),
  reason: z.enum(['frozen', 'demonstration']),
  objects,
  request_id: requestId,
});

/**
 * La API rechazó una congelación (ADR-0025 §5): `already_frozen` es el segundo intento rechazado de
 * `F2-EVAL-001`.
 */
const researchFreezeRejectedSchema = z.strictObject({
  schema_version: schemaVersion,
  audit_event_id: uuidV7Schema,
  occurred_at_utc: utcTimestampMsSchema,
  account_id: uuidV7Schema,
  actor: z.literal('research_engine'),
  action: z.literal('research_freeze_rejected'),
  reason: z.enum(['already_frozen', 'family_pending', 'too_many_open', 'demonstration_pending']),
  objects,
  request_id: requestId,
});

/** La revisión técnica de la API, con su réplica (ADR-0025 §6): `passed`, o `failed` con su código. */
const strategyReviewedSchema = z.strictObject({
  schema_version: schemaVersion,
  audit_event_id: uuidV7Schema,
  occurred_at_utc: utcTimestampMsSchema,
  account_id: uuidV7Schema,
  actor: z.literal('system'),
  action: z.literal('strategy_reviewed'),
  reason: z.enum(['passed', 'failed']),
  code: z.enum(REVIEW_FAILURE_CODES).nullable(),
  objects,
  request_id: z.null(),
});

/**
 * Terminó la prueba fuera de muestra de una versión (ADR-0025 §7): `passed` o `failed`, con o sin su
 * criterio de promoción; `demonstration`, la de una de demostración; o `not_validated`, con su
 * código, que es el de error si no se completó.
 */
const oosTestCompletedSchema = z.strictObject({
  schema_version: schemaVersion,
  audit_event_id: uuidV7Schema,
  occurred_at_utc: utcTimestampMsSchema,
  account_id: uuidV7Schema,
  actor: z.literal('system'),
  action: z.literal('oos_test_completed'),
  reason: z.enum(['passed', 'failed', 'not_validated', 'demonstration']),
  code: z.enum(NOT_VALIDATED_CODES).nullable(),
  objects,
  request_id: z.null(),
});

/** El propietario aprobó una versión, que pasa a `shadow` (ADR-0025 §11), con su texto si lo escribe. */
const strategyPromotedSchema = z.strictObject({
  schema_version: schemaVersion,
  audit_event_id: uuidV7Schema,
  occurred_at_utc: utcTimestampMsSchema,
  account_id: uuidV7Schema,
  actor: z.literal('account'),
  action: z.literal('strategy_promoted'),
  reason: z.literal('approved'),
  text: ownerTextSchema.nullable(),
  objects,
  request_id: requestId,
});

/** El propietario rechazó una versión, con su motivo (ADR-0025 §11). */
const strategyRejectedSchema = z.strictObject({
  schema_version: schemaVersion,
  audit_event_id: uuidV7Schema,
  occurred_at_utc: utcTimestampMsSchema,
  account_id: uuidV7Schema,
  actor: z.literal('account'),
  action: z.literal('strategy_rejected'),
  reason: z.literal('rejected'),
  text: ownerTextSchema,
  objects,
  request_id: requestId,
});

/** El propietario pausó una versión en `shadow` (ADR-0026 §4), con su texto si lo escribe. */
const strategyPausedSchema = z.strictObject({
  schema_version: schemaVersion,
  audit_event_id: uuidV7Schema,
  occurred_at_utc: utcTimestampMsSchema,
  account_id: uuidV7Schema,
  actor: z.literal('account'),
  action: z.literal('strategy_paused'),
  reason: z.literal('paused'),
  text: ownerTextSchema.nullable(),
  objects,
  request_id: requestId,
});

/**
 * El propietario reanudó una versión en `shadow` (ADR-0026 §4), tras su pausa o una detención del
 * motor que solo vuelve a mano, con el análisis escrito que la reanudación exige.
 */
const strategyResumedSchema = z.strictObject({
  schema_version: schemaVersion,
  audit_event_id: uuidV7Schema,
  occurred_at_utc: utcTimestampMsSchema,
  account_id: uuidV7Schema,
  actor: z.literal('account'),
  action: z.literal('strategy_resumed'),
  reason: z.literal('resumed'),
  text: ownerTextSchema,
  objects,
  request_id: requestId,
});

/**
 * La prueba diaria de la deriva pausó una versión en `shadow` (ADR-0025 §9 y §12; ADR-0026 §7): por
 * su frecuencia, o por su resultado si la frecuencia no la detectó.
 */
const strategyDriftDetectedSchema = z.strictObject({
  schema_version: schemaVersion,
  audit_event_id: uuidV7Schema,
  occurred_at_utc: utcTimestampMsSchema,
  account_id: uuidV7Schema,
  actor: z.literal('system'),
  action: z.literal('strategy_drift_detected'),
  reason: z.enum(['frequency', 'result']),
  objects,
  request_id: z.null(),
});

/** El propietario retiró una versión en `shadow` (ADR-0022 §10), con su motivo. */
const strategyRetiredSchema = z.strictObject({
  schema_version: schemaVersion,
  audit_event_id: uuidV7Schema,
  occurred_at_utc: utcTimestampMsSchema,
  account_id: uuidV7Schema,
  actor: z.literal('account'),
  action: z.literal('strategy_retired'),
  reason: z.literal('retired'),
  text: ownerTextSchema,
  objects,
  request_id: requestId,
});

export const auditEventStructuralSchema = z
  .discriminatedUnion('action', [
    accountEnrolledSchema,
    credentialDisabledSchema,
    credentialResetSchema,
    linkCreatedSchema,
    linkUsedSchema,
    loginFailedSchema,
    loginFailuresSchema,
    oosTestCompletedSchema,
    researchBacktestRegisteredSchema,
    researchCandidateFrozenSchema,
    researchConfirmationRegisteredSchema,
    researchConfirmationSummarizedSchema,
    researchCredentialCreatedSchema,
    researchCredentialRevokedSchema,
    researchFamilyComputedSchema,
    researchFreezeRejectedSchema,
    researchRequestsRejectedSchema,
    researchSearchRegisteredSchema,
    researchSearchSummarizedSchema,
    sessionClosedSchema,
    sessionStartedSchema,
    sessionsClosedSchema,
    strategyDriftDetectedSchema,
    strategyPausedSchema,
    strategyPromotedSchema,
    strategyRejectedSchema,
    strategyResumedSchema,
    strategyRetiredSchema,
    strategyReviewedSchema,
  ])
  .meta({ id: 'AuditEvent', title: 'AuditEvent' });

/** El autor de cada motivo de `session_closed` y de `sessions_closed`. */
const SESSION_CLOSED_ACTOR = { logout: 'account', session_limit: 'system' } as const;
const SESSIONS_CLOSED_ACTOR = {
  credential_reset: 'system',
  operator_command: 'operator',
  other_sessions: 'account',
} as const;

/**
 * Los objetos de cada acción del motor y de la evaluación, además de la cuenta: cuántos de cada
 * clase (ADR-0023 §5; ADR-0025 §12). `research_requests_rejected` los lleva solo con cuenta; un
 * cálculo fallido de los estadísticos no los nombra, y una prueba fuera de muestra sin resultado
 * tampoco nombra el suyo. Una revisión técnica que falla antes de su réplica, porque la definición
 * no es la de la congelación o el registro previo no está completo, no nombra la réplica.
 */
const RESEARCH_OBJECTS: Readonly<Record<string, Readonly<Record<string, number>>>> = {
  oos_test_completed: { strategy_oos_result: 1, strategy_version: 1 },
  oos_test_completed_no_result: { strategy_version: 1 },
  research_candidate_frozen: {
    research_candidate_freeze: 1,
    research_search: 1,
    strategy_pre_registration: 1,
    strategy_version: 1,
  },
  research_family_computed: { research_search: 1, research_search_statistics: 1 },
  research_family_computed_failed: { research_search: 1 },
  research_freeze_rejected: { research_search: 1, strategy_rules: 1 },
  strategy_drift_detected: { strategy_version: 1 },
  strategy_paused: { strategy_version: 1 },
  strategy_promoted: { evidence_report: 1, strategy_version: 2 },
  strategy_rejected: { evidence_report: 1, strategy_version: 1 },
  strategy_resumed: { strategy_version: 1 },
  strategy_retired: { strategy_version: 1 },
  strategy_reviewed: { strategy_pre_registration: 1, strategy_replica: 1, strategy_version: 1 },
  strategy_reviewed_no_replica: { strategy_pre_registration: 1, strategy_version: 1 },
  research_backtest_registered: {
    research_backtest: 1,
    research_backtest_result: 1,
    research_search: 1,
    strategy_version: 1,
  },
  research_confirmation_registered: {
    research_confirmation: 1,
    research_dataset_set: 1,
    research_search: 1,
  },
  research_confirmation_summarized: { research_confirmation: 1, research_confirmation_summary: 1 },
  research_credential_created: { research_credential: 1 },
  research_credential_replaced: { research_credential: 2 },
  research_credential_revoked: { research_credential: 1 },
  research_requests_rejected: { research_credential: 1 },
  research_search_registered: { research_dataset_set: 1, research_search: 1 },
  research_search_summarized: { research_search: 1, research_search_summary: 1 },
};

/**
 * El esquema runtime: la forma, y además:
 * - los objetos, únicos y en orden por `kind` y después por `id`, y al menos uno salvo en
 *   `login_failures`. Una entrada sin cuenta, que ninguna cuenta ve (ADR-0019 §4), no nombra
 *   ninguno, y una cuenta entre los objetos es siempre la de `account_id`;
 * - en `session_closed` y `sessions_closed`, cada motivo con su autor. `sessions_closed` solo va sin
 *   petición cuando lo pide la orden `cuenta`;
 * - en `login_failures`, un nombre que no existe no tiene cuenta; una credencial deshabilitada sí la
 *   tiene; y la ventana no empieza después de la entrada;
 * - las acciones, los autores y las clases de objeto del motor, desde la versión 1.1.0, las de
 *   F2.7, desde la 1.2.0, las de F2.8, desde la 1.3.0, las de F2.9, desde la 1.4.0, la de F2.10,
 *   desde la 1.5.0, y las de la confirmación, solo en la 1.6.0, y esas clases, solo en sus acciones;
 *   cada acción del motor, de la evaluación, de F2.9 y de F2.10, con la cuenta y exactamente sus
 *   objetos
 *   (`RESEARCH_OBJECTS`), y en `research_requests_rejected`, sin cuenta ni objetos solo con
 *   `unknown_credential`, y la ventana como la de `login_failures`;
 * - en `research_family_computed` y `strategy_reviewed`, el código solo con `failed`, y en
 *   `oos_test_completed`, solo con `not_validated`.
 */
export const auditEventSchema = auditEventStructuralSchema.superRefine((event, context) => {
  const issue = (path: string, message: string): void => {
    context.addIssue({ code: 'custom', message, path: [path] });
  };
  if (!isSortedUnique(event.objects.map((object) => `${object.kind}:${object.id}`))) {
    issue('objects', 'objects debe ser único y estar ordenado por kind e id.');
  }
  if (
    event.action !== 'login_failures' &&
    event.action !== 'research_requests_rejected' &&
    event.objects.length === 0
  ) {
    issue('objects', 'Una entrada que no agrupa intentos nombra al menos un objeto.');
  }
  if (event.account_id === null && event.objects.length > 0) {
    issue('objects', 'Una entrada sin cuenta no nombra objetos.');
  } else if (
    event.objects.some((object) => object.kind === 'account' && object.id !== event.account_id)
  ) {
    issue('objects', 'Una entrada solo nombra la cuenta de su account_id.');
  }
  if (event.action === 'session_closed' && SESSION_CLOSED_ACTOR[event.reason] !== event.actor) {
    issue('actor', 'El autor no corresponde al motivo del cierre.');
  }
  if (event.action === 'sessions_closed') {
    if (SESSIONS_CLOSED_ACTOR[event.reason] !== event.actor) {
      issue('actor', 'El autor no corresponde al motivo del cierre.');
    }
    if ((event.request_id === null) !== (event.actor === 'operator')) {
      issue('request_id', 'Solo un cierre de la orden cuenta va sin petición.');
    }
  }
  if (event.action === 'login_failures') {
    if (event.reason === 'unknown_username' && event.account_id !== null) {
      issue('account_id', 'Los intentos con un nombre que no existe no tienen cuenta.');
    }
    if (event.reason === 'disabled_credential' && event.account_id === null) {
      issue('account_id', 'Una credencial deshabilitada es de una cuenta.');
    }
    if (compareUtc(event.window_started_at_utc, event.occurred_at_utc) > 0) {
      issue('window_started_at_utc', 'La ventana no puede empezar después de la entrada.');
    }
  }
  const research =
    RESEARCH_ACTIONS.includes(event.action) ||
    event.actor === 'research_engine' ||
    event.objects.some((object) => researchKind(object.kind));
  if (research && event.schema_version === '1.0.0') {
    issue('schema_version', 'Lo del motor de investigación solo existe desde la versión 1.1.0.');
  }
  const fromV1_2 =
    V1_2_ACTIONS.includes(event.action) ||
    event.objects.some((object) => V1_2_OBJECT_KINDS.includes(object.kind));
  if (fromV1_2 && (event.schema_version === '1.0.0' || event.schema_version === '1.1.0')) {
    issue('schema_version', 'Lo de F2.7 solo existe desde la versión 1.2.0.');
  }
  const fromV1_3 =
    V1_3_ACTIONS.includes(event.action) ||
    event.objects.some((object) => V1_3_OBJECT_KINDS.includes(object.kind));
  if (fromV1_3 && before(event.schema_version, '1.3.0')) {
    issue('schema_version', 'Lo de F2.8 solo existe desde la versión 1.3.0.');
  }
  if (V1_4_ACTIONS.includes(event.action) && before(event.schema_version, '1.4.0')) {
    issue('schema_version', 'Lo de F2.9 solo existe desde la versión 1.4.0.');
  }
  if (V1_5_ACTIONS.includes(event.action) && before(event.schema_version, '1.5.0')) {
    issue('schema_version', 'Lo de F2.10 solo existe desde la versión 1.5.0.');
  }
  const fromV1_6 =
    V1_6_ACTIONS.includes(event.action) ||
    event.objects.some((object) => V1_6_OBJECT_KINDS.includes(object.kind));
  if (fromV1_6 && before(event.schema_version, '1.6.0')) {
    issue('schema_version', 'Lo de la confirmación solo existe desde la versión 1.6.0.');
  }
  if (
    (event.action === 'research_family_computed' || event.action === 'strategy_reviewed') &&
    (event.reason === 'failed') !== (event.code !== null)
  ) {
    issue('code', 'Solo un fallo lleva su código.');
  }
  if (
    event.action === 'oos_test_completed' &&
    (event.reason === 'not_validated') !== (event.code !== null)
  ) {
    issue('code', 'Solo una versión no validada lleva su código.');
  }
  if (CHECKED_ACTIONS.includes(event.action)) {
    checkResearchObjects(event, issue);
  } else if (event.objects.some((object) => researchKind(object.kind))) {
    issue('objects', 'Solo una acción del motor o de la evaluación nombra sus objetos.');
  }
});

/** Si la versión `version` es anterior a `minimum`, en el orden de `AUDIT_EVENT_SCHEMA_VERSIONS`. */
function before(
  version: (typeof AUDIT_EVENT_SCHEMA_VERSIONS)[number],
  minimum: (typeof AUDIT_EVENT_SCHEMA_VERSIONS)[number],
): boolean {
  return (
    AUDIT_EVENT_SCHEMA_VERSIONS.indexOf(version) < AUDIT_EVENT_SCHEMA_VERSIONS.indexOf(minimum)
  );
}

/** Los objetos de una acción del motor: la cuenta y exactamente los de `RESEARCH_OBJECTS`. */
function checkResearchObjects(
  event: z.infer<typeof auditEventStructuralSchema>,
  issue: (path: string, message: string) => void,
): void {
  if (event.action === 'research_requests_rejected') {
    if ((event.reason === 'unknown_credential') !== (event.account_id === null)) {
      issue('account_id', 'Solo un token que no existe va sin cuenta.');
    }
    if (compareUtc(event.window_started_at_utc, event.occurred_at_utc) > 0) {
      issue('window_started_at_utc', 'La ventana no puede empezar después de la entrada.');
    }
    if (event.account_id === null) {
      return;
    }
  }
  const key = objectsKey(event);
  const expected: Record<string, number> = { account: 1, ...RESEARCH_OBJECTS[key] };
  const actual: Record<string, number> = {};
  for (const object of event.objects) {
    actual[object.kind] = (actual[object.kind] ?? 0) + 1;
  }
  const kinds = new Set([...Object.keys(expected), ...Object.keys(actual)]);
  if ([...kinds].some((kind) => expected[kind] !== actual[kind])) {
    issue('objects', 'Los objetos no son los de su acción.');
  }
}

/** La entrada de `RESEARCH_OBJECTS` de una acción, con sus variantes. */
function objectsKey(event: z.infer<typeof auditEventStructuralSchema>): string {
  if (event.action === 'research_credential_created' && event.reason === 'replaced') {
    return 'research_credential_replaced';
  }
  if (event.action === 'research_family_computed' && event.reason === 'failed') {
    return 'research_family_computed_failed';
  }
  if (
    event.action === 'strategy_reviewed' &&
    (event.code === 'definition_mismatch' || event.code === 'pre_registration_incomplete')
  ) {
    return 'strategy_reviewed_no_replica';
  }
  if (
    event.action === 'oos_test_completed' &&
    event.code !== null &&
    NO_RESULT_CODES.includes(event.code)
  ) {
    return 'oos_test_completed_no_result';
  }
  return event.action;
}

export type AuditEvent = z.infer<typeof auditEventSchema>;
export type AuditAction = AuditEvent['action'];
export type AuditActor = z.infer<typeof auditActorSchema>;
export type AuditObject = z.infer<typeof auditObjectSchema>;
