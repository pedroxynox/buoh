import { canonicalJson, sha256Hex } from '@buoh/contracts';
import { z } from 'zod';

import { compileSourceSchema, parseJsonDocument } from './source-schema.js';

/**
 * Conjuntos de reglas implementados. El perfil elige uno con `quality_rule_version`; cada conjunto
 * fija la versión del normalizador y del esquema de incidencias que emite. Un input con otra
 * versión aborta; no se migra.
 * - 1.0.0: vectores sintéticos v1 (todo frame es candidato a tick).
 * - 2.0.0: fuentes con varios tipos de mensaje como Deriv (contratos de dominio, reglas 2.0.0).
 *   Es mayor porque cambia el resultado de entradas que 1.0.0 ya define.
 * - 3.0.0: las 2.0.0 más los ticks de la historia (`history_ticks`) y los artefactos derivados por
 *   partes de `derived_part_records` registros (ADR-0020 §2, §3 y §7). Es mayor por lo mismo: una
 *   respuesta `history` deja de producir solo raw, y un rol grande deja de ser un artefacto.
 * - 5.0.0: las 3.0.0 más la continuidad pendiente tras un cierre pedido (`requested_close_pending`,
 *   ADR-0031 §2): un `ConnectionClosed` `requested` la deja pendiente en cada símbolo afectado, como
 *   uno no pedido, sin `connection_lost`. Es mayor porque cambia el resultado de una entrada que 3.0.0
 *   ya define; las 4.x y la 6.0.0 son de los lotes (`batch-rules.ts`), y las dos tablas no
 *   comparten ninguna versión.
 *
 * `derived_part_records` es `null` cuando cada rol derivado va en un solo artefacto.
 */
export const RULE_SETS = {
  '1.0.0': {
    classifies_msg_type: false,
    derived_part_records: null,
    history_ticks: false,
    incident_schema_version: '1.0.0',
    normalizer_version: '1.0.0',
    quality_rule_version: '1.0.0',
    requested_close_pending: false,
  },
  '2.0.0': {
    classifies_msg_type: true,
    derived_part_records: null,
    history_ticks: false,
    incident_schema_version: '2.0.0',
    normalizer_version: '2.0.0',
    quality_rule_version: '2.0.0',
    requested_close_pending: false,
  },
  '3.0.0': {
    classifies_msg_type: true,
    derived_part_records: 5000,
    history_ticks: true,
    incident_schema_version: '2.0.0',
    normalizer_version: '3.0.0',
    quality_rule_version: '3.0.0',
    requested_close_pending: false,
  },
  '5.0.0': {
    classifies_msg_type: true,
    derived_part_records: 5000,
    history_ticks: true,
    incident_schema_version: '2.0.0',
    normalizer_version: '5.0.0',
    quality_rule_version: '5.0.0',
    requested_close_pending: true,
  },
} as const;

export type RuleSet = (typeof RULE_SETS)[keyof typeof RULE_SETS];

/** Conjunto de reglas de una versión, o `null` si no está implementada. */
export function ruleSetFor(qualityRuleVersion: string): RuleSet | null {
  return Object.hasOwn(RULE_SETS, qualityRuleVersion)
    ? RULE_SETS[qualityRuleVersion as keyof typeof RULE_SETS]
    : null;
}

/** Versión de las reglas de los vectores v1 y del registro operativo. */
export const NORMALIZER_VERSION = RULE_SETS['1.0.0'].normalizer_version;
export const QUALITY_RULE_VERSION = RULE_SETS['1.0.0'].quality_rule_version;
export const SEGMENT_POLICY_VERSION = '1.0.0';
/** Versión de los contratos emitidos (SourceEvent, MarketTick, incidencias, condiciones, manifiesto, salud). */
export const CONTRACT_SCHEMA_VERSION = '1.0.0';
export const CANONICALIZATION_VERSION = 'RFC8785';

const thresholdSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

const qualityProfileFields = {
  allowed_symbols: z.array(z.string().min(1)).min(1),
  gap_detection: z.literal('after_reconnection'),
  /**
   * Reglas 2.0.0, 3.0.0 y 5.0.0 (obligatorio en ellas, prohibido en 1.0.0): tipos de respuesta de la fuente que no
   * son ticks y se conservan raw sin incidencia. Cualquier otro `msg_type` sigue siendo candidato a
   * tick y, si no lo es, `invalid_source_frame`.
   */
  non_tick_msg_types: z.array(z.string().min(1)).min(1).optional(),
  profile_id: z.string().min(1),
  quality_rule_version: z.string().min(1),
  source: z.string().min(1),
};

/**
 * Perfil de calidad (contratos de dominio, «Perfil de medición»; ADR-0012 §8 y ADR-0015 §2). Sin
 * `purpose`, es un perfil de publicación, con sus dos umbrales, y conserva los bytes y el hash de
 * siempre. Con `purpose: "measurement"`, no lleva umbrales y nunca publica un dataset: sirve para
 * normalizar, medir y derivar el estado vivo antes de fijar los umbrales live.
 *
 * Hay una copia de la forma de publicación en packages/contracts/src/vector-integrity.ts para
 * verificar los vectores; mantenerlas iguales es el pendiente 4 de F1.2 (PROJECT_STATUS.md).
 */
export const qualityProfileSchema = z.union([
  z.strictObject({
    ...qualityProfileFields,
    maximum_delivery_delay_ms: thresholdSchema,
    maximum_event_gap_ms: thresholdSchema,
  }),
  z.strictObject({ ...qualityProfileFields, purpose: z.literal('measurement') }),
]);

export type QualityProfile = z.infer<typeof qualityProfileSchema>;
export type ProfilePurpose = 'measurement' | 'publication';

export interface PipelineProfileInput {
  /** Versión del conector que produjo/produce los source events. */
  connector_version: string;
  /** Release fijada del esquema de fuente. */
  source_schema_release: string;
  /** Bytes exactos del esquema de fuente (JSON Schema 2020-12 o draft-04, según su `$schema`). */
  source_schema_bytes: Uint8Array;
  /** Bytes exactos del perfil de calidad firmado. */
  quality_profile_bytes: Uint8Array;
}

export interface PipelineProfile {
  readonly connector_version: string;
  /** Tipos de mensaje que no son ticks (reglas 2.0.0); vacío con reglas 1.0.0. */
  readonly nonTickMsgTypes: ReadonlySet<string>;
  /** `measurement` si el perfil declara `purpose: "measurement"`; si no, `publication`. */
  readonly purpose: ProfilePurpose;
  /** Conjunto de reglas elegido por `quality_profile.quality_rule_version`. */
  readonly rules: RuleSet;
  readonly quality_profile: QualityProfile;
  readonly quality_profile_bytes: Uint8Array;
  readonly quality_profile_sha256: string;
  readonly source: string;
  readonly source_schema_bytes: Uint8Array;
  readonly source_schema_release: string;
  readonly source_schema_sha256: string;
  readonly validateSourcePayload: (value: unknown) => boolean;
}

/**
 * Construye el perfil inmutable del pipeline a partir de artefactos firmados.
 * Los digests lógicos (JCS) son los que participan en `DatasetManifestCore`.
 */
export function createPipelineProfile(input: PipelineProfileInput): PipelineProfile {
  const schemaDocument = parseJsonDocument(input.source_schema_bytes, 'El esquema de fuente');
  const profileDocument = parseJsonDocument(input.quality_profile_bytes, 'El perfil de calidad');
  const qualityProfile = qualityProfileSchema.parse(profileDocument);

  const rules = ruleSetFor(qualityProfile.quality_rule_version);
  if (rules === null) {
    throw new TypeError(
      `quality_rule_version ${qualityProfile.quality_rule_version} no está implementada; se esperaba una de ${Object.keys(RULE_SETS).join(', ')}.`,
    );
  }
  const nonTick = qualityProfile.non_tick_msg_types;
  if (rules.classifies_msg_type !== (nonTick !== undefined)) {
    throw new TypeError(
      `non_tick_msg_types es obligatorio con reglas ${RULE_SETS['2.0.0'].quality_rule_version}, ${RULE_SETS['3.0.0'].quality_rule_version} y ${RULE_SETS['5.0.0'].quality_rule_version}, y está prohibido con ${RULE_SETS['1.0.0'].quality_rule_version}.`,
    );
  }
  if (
    nonTick !== undefined &&
    (nonTick.includes('tick') ||
      nonTick.some((value, index) => index > 0 && (nonTick[index - 1] ?? '') >= value))
  ) {
    throw new TypeError('non_tick_msg_types debe ser único, ordenado y no incluir "tick".');
  }
  if (rules.history_ticks && !nonTick?.includes('history')) {
    // Las respuestas `history` esperan su resultado solo si no son candidatas a tick (ADR-0020 §3).
    throw new TypeError(
      `Las reglas ${rules.quality_rule_version} exigen history en non_tick_msg_types: sus ticks salen de esas respuestas.`,
    );
  }
  const purpose: ProfilePurpose = 'purpose' in qualityProfile ? 'measurement' : 'publication';
  if (purpose === 'measurement' && rules !== RULE_SETS['2.0.0']) {
    throw new TypeError(
      `Un perfil de medición usa las reglas ${RULE_SETS['2.0.0'].quality_rule_version}; el perfil declara ${qualityProfile.quality_rule_version}.`,
    );
  }
  if (input.connector_version.length === 0 || input.source_schema_release.length === 0) {
    throw new TypeError('connector_version y source_schema_release son obligatorios.');
  }

  const validate = compileSourceSchema(schemaDocument);

  return {
    connector_version: input.connector_version,
    quality_profile: qualityProfile,
    quality_profile_bytes: input.quality_profile_bytes,
    nonTickMsgTypes: new Set(nonTick ?? []),
    purpose,
    quality_profile_sha256: sha256Hex(canonicalJson(profileDocument)),
    rules,
    source: qualityProfile.source,
    source_schema_bytes: input.source_schema_bytes,
    source_schema_release: input.source_schema_release,
    source_schema_sha256: sha256Hex(canonicalJson(schemaDocument)),
    validateSourcePayload: validate,
  };
}

/**
 * Umbrales de un perfil de publicación. Un perfil de medición no los tiene y nunca publica un
 * dataset (ADR-0004 §13, ADR-0012 §8 y ADR-0015 §2), así que aquí falla cerrado.
 */
export function publicationThresholds(profile: PipelineProfile): {
  readonly maximum_delivery_delay_ms: number;
  readonly maximum_event_gap_ms: number;
} {
  const quality = profile.quality_profile;
  if ('purpose' in quality) {
    throw new TypeError(`El perfil ${quality.profile_id} es de medición: no publica datasets.`);
  }
  return {
    maximum_delivery_delay_ms: quality.maximum_delivery_delay_ms,
    maximum_event_gap_ms: quality.maximum_event_gap_ms,
  };
}

/**
 * Umbrales con los que se deriva (ADR-0015 §2): los de un perfil de publicación o, en un perfil de
 * medición, `null`. Sin umbral de retraso no se evalúa `delivery_delayed`. Sin umbral de hueco, la
 * separación tras una reconexión nunca demuestra continuidad: solo la decide la historia.
 */
export function derivationThresholds(profile: PipelineProfile): {
  readonly maximum_delivery_delay_ms: number | null;
  readonly maximum_event_gap_ms: number | null;
} {
  return profile.purpose === 'measurement'
    ? { maximum_delivery_delay_ms: null, maximum_event_gap_ms: null }
    : publicationThresholds(profile);
}
