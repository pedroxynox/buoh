import {
  canonicalJson,
  deriveCatalogContentSha256,
  deriveCatalogSnapshotId,
  derivActiveSymbolEntrySchema,
  sha256Hex,
  sourceCatalogSnapshotSchema,
  type DerivActiveSymbolEntry,
  type JsonValue,
  type RawSourceFrame,
  type SourceCatalogSnapshot,
} from '@buoh/contracts';

import { getMember, parseJsonPreservingNumbers, type JsonNode } from './json-lexeme.js';
import {
  checkRequestedResponse,
  type RequestedResponseInvalidReason,
} from './requested-response.js';
import { compileSourceSchema, parseJsonDocument } from './source-schema.js';

/**
 * Esquema de respuesta de `active_symbols` con que se valida el catálogo, con su identidad: el de la
 * release fijada sin exigir `underlying_symbol_type` (`relaxCatalogResponseSchema`). El SHA-256 del
 * JCS de ese documento es el `source_schema_sha256` del snapshot.
 */
export interface CatalogResponseSchema {
  readonly release: string;
  readonly sha256: string;
  readonly validate: (value: unknown) => boolean;
}

/**
 * Campos de cada entrada que la release fijada exige y Deriv ya no manda. En algún momento del
 * 2026-11-24, entre las 13:18 y las 14:12 UTC, `active_symbols` empezó a llegar sin
 * `underlying_symbol_type`, aunque el esquema publicado de `production_v20260901_0` lo sigue
 * exigiendo, igual que el de `production_v20261119_0`, la última release ese día (ADR-0012 §2 y §7).
 */
export const CATALOG_FIELDS_NO_LONGER_SENT = ['underlying_symbol_type'] as const;

/**
 * El documento de esquema con `CATALOG_FIELDS_NO_LONGER_SENT` fuera de la lista `required` de cada
 * entrada (`properties.active_symbols.items.required`). No cambia nada más: el campo sigue descrito,
 * así que si llega tiene que ser texto, y una entrada sigue sin admitir campos ajenos. Sin esa ruta,
 * o sin esos campos en ella, el documento queda igual. No modifica el documento recibido.
 */
export function relaxCatalogResponseSchema(document: JsonValue): JsonValue {
  const items = memberOf(memberOf(memberOf(document, 'properties'), 'active_symbols'), 'items');
  const required = memberOf(items, 'required');
  if (
    items === undefined ||
    !Array.isArray(required) ||
    !required.some((field) => (CATALOG_FIELDS_NO_LONGER_SENT as readonly unknown[]).includes(field))
  ) {
    return document;
  }
  const relaxed = structuredClone(document) as Record<string, JsonValue>;
  const relaxedItems = memberOf(
    memberOf(memberOf(relaxed, 'properties'), 'active_symbols'),
    'items',
  ) as Record<string, JsonValue>;
  relaxedItems['required'] = required.filter(
    (field) => !(CATALOG_FIELDS_NO_LONGER_SENT as readonly unknown[]).includes(field),
  );
  return relaxed;
}

function memberOf(value: JsonValue | undefined, key: string): JsonValue | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value[key]
    : undefined;
}

export function createCatalogResponseSchema(input: {
  readonly source_schema_bytes: Uint8Array;
  readonly source_schema_release: string;
}): CatalogResponseSchema {
  if (input.source_schema_release.length === 0) {
    throw new TypeError('source_schema_release es obligatorio.');
  }
  const document = relaxCatalogResponseSchema(
    parseJsonDocument(input.source_schema_bytes, 'El esquema de catálogo'),
  );
  return {
    release: input.source_schema_release,
    sha256: sha256Hex(canonicalJson(document)),
    validate: compileSourceSchema(document),
  };
}

export type CatalogConversionResult =
  | { readonly ok: true; readonly snapshot: SourceCatalogSnapshot }
  | { readonly ok: false; readonly reason: RequestedResponseInvalidReason };

/**
 * Los normalizadores del catálogo de `SourceCatalogSnapshot` 2.0.0 (contratos de dominio,
 * «SourceCatalogSnapshot»; ADR-0012 §7). El 2.0.0 rechaza un `pip_size` con exponente
 * (`catalog_exponent_not_supported`); el 2.1.0, desde la precisión del 2026-12-28, lo guarda como su
 * decimal exacto, sin exponente, porque Deriv manda `1e-05` en lugar de `0.00001` desde el
 * 2026-12-22. Las reglas de los lotes 4.0.0 y 4.1.0 siguen con el 2.0.0, así que sus datasets
 * publicados se vuelven a derivar igual, y las 6.0.0, las del perfil v2 de los horarios, usan el
 * 2.1.0 (`BATCH_SCHEDULES_RULE_SET`); la captura en vivo usa el 2.1.0
 * (`LIVE_CATALOG_NORMALIZER_VERSION`).
 */
export type CatalogNormalizerVersion = '2.0.0' | '2.1.0';

/** El normalizador del catálogo de la captura en vivo (precisión del 2026-12-28 de ADR-0012 §7). */
export const LIVE_CATALOG_NORMALIZER_VERSION: CatalogNormalizerVersion = '2.1.0';

/** El exponente de un `pip_size`, como mucho en valor absoluto: los de Deriv van de 0 a -5. */
const MAX_PIP_SIZE_EXPONENT = 20;

/** Un número JSON (RFC 8259 §6): signo, parte entera, fracción y exponente. */
const JSON_NUMBER = /^(-?)(0|[1-9][0-9]*)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/u;

/**
 * El valor exacto de un lexema numérico de JSON como decimal sin exponente, con dígitos y sin pasar
 * por un número binario: `1e-05` da `0.00001`, `1.5E-3`, `0.0015`, y `2e2`, `200`. Sin ceros a la
 * izquierda de más ni a la derecha de la fracción, y `0` sin signo. `null` si no es un número JSON
 * o si su exponente pasa de `MAX_PIP_SIZE_EXPONENT`, para no armar un texto enorme.
 */
export function exactDecimalOfLexeme(lexeme: string): string | null {
  const match = JSON_NUMBER.exec(lexeme);
  if (match === null) {
    return null;
  }
  const [, sign = '', integer = '', fraction = '', exponentText] = match;
  const exponent = exponentText === undefined ? 0 : Number(exponentText);
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > MAX_PIP_SIZE_EXPONENT) {
    return null;
  }
  let digits = integer + fraction;
  // Dónde va la coma entre los dígitos: tras la parte entera, movida por el exponente.
  let point = integer.length + exponent;
  if (point <= 0) {
    digits = '0'.repeat(1 - point) + digits;
    point = 1;
  } else if (point > digits.length) {
    digits += '0'.repeat(point - digits.length);
  }
  const whole = digits.slice(0, point).replace(/^0+(?=[0-9])/u, '');
  const decimals = digits.slice(point).replace(/0+$/u, '');
  const value = decimals === '' ? whole : `${whole}.${decimals}`;
  return value === '0' ? value : `${sign}${value}`;
}

/** El `pip_size` de una entrada: el lexema recibido o, con exponente y el normalizador 2.1.0, su decimal exacto. */
function pipSizeText(lexeme: string, normalizer: CatalogNormalizerVersion): string | undefined {
  if (!/[eE]/u.test(lexeme)) {
    return lexeme;
  }
  return normalizer === '2.1.0' ? (exactDecimalOfLexeme(lexeme) ?? undefined) : undefined;
}

const TEXT_FIELDS = [
  'underlying_symbol',
  'underlying_symbol_name',
  'market',
  'submarket',
  'subgroup',
] as const;
const FLAG_FIELDS = ['exchange_is_open', 'is_trading_suspended'] as const;

/**
 * Proyecta los ocho campos del contrato 2.0.0 desde el árbol que conserva los lexemas: los textos
 * tal cual, `pip_size` como el lexema recibido (o, con exponente y el normalizador 2.1.0, su decimal
 * exacto) y los indicadores como número. `trade_count`, `underlying_symbol_type`, aunque llegue, y
 * cualquier otro campo quedan fuera. `null` si la entrada no cumple el contrato.
 */
function projectEntry(
  node: JsonNode,
  normalizer: CatalogNormalizerVersion,
): DerivActiveSymbolEntry | null {
  if (node.type !== 'object') {
    return null;
  }
  const candidate: Record<string, unknown> = {};
  for (const field of TEXT_FIELDS) {
    const value = node.entries.get(field);
    candidate[field] = value?.type === 'string' ? value.value : undefined;
  }
  const pipSize = node.entries.get('pip_size');
  candidate['pip_size'] =
    pipSize?.type === 'number' ? pipSizeText(pipSize.lexeme, normalizer) : undefined;
  for (const field of FLAG_FIELDS) {
    const value = node.entries.get(field);
    candidate[field] = value?.type === 'number' ? Number(value.lexeme) : undefined;
  }
  const parsed = derivActiveSymbolEntrySchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

/**
 * Convierte un frame durable de respuesta a `active_symbols` en un `SourceCatalogSnapshot` 2.0.0,
 * con el normalizador de catálogo de `options.normalizer`, el 2.0.0 si no se dice (contratos de
 * dominio, «SourceCatalogSnapshot»; ADR-0012 §7). Es pura: el mismo frame, el mismo esquema y el
 * mismo normalizador dan siempre el mismo resultado, así que el snapshot y la incidencia se pueden
 * volver a derivar del frame.
 *
 * Las comprobaciones van en el orden del contrato, y la primera que falla da el motivo. El frame
 * tiene que ser JSON, porque quien lo correlacionó ya lo leyó con el mismo lector; si no lo es, es un
 * error del llamador y se lanza.
 */
export function deriveCatalogSnapshot(
  frame: RawSourceFrame,
  schema: CatalogResponseSchema,
  options: { readonly normalizer?: CatalogNormalizerVersion } = {},
): CatalogConversionResult {
  const normalizer = options.normalizer ?? '2.0.0';
  let root: JsonNode;
  try {
    root = parseJsonPreservingNumbers(frame.payload_utf8);
  } catch (error) {
    throw new TypeError(
      `El frame ${frame.observation_id} no es JSON; solo se convierten respuestas ya correlacionadas.`,
      { cause: error },
    );
  }

  // 1 y 2: un objeto `error`, y después el esquema fijado.
  const common = checkRequestedResponse(root, schema.validate);
  if (common !== null) {
    return { ok: false, reason: common };
  }

  // 3: la lista falta, no es una lista o está vacía.
  const list = getMember(root, 'active_symbols');
  if (list?.type !== 'array' || list.items.length === 0) {
    return { ok: false, reason: 'catalog_empty' };
  }

  // 4: un `pip_size` con exponente: con el normalizador 2.0.0, siempre; con el 2.1.0, solo si no
  // tiene un decimal exacto que quepa (`exactDecimalOfLexeme`). Va antes que el contrato de la
  // entrada, que también rechazaría el exponente, para que el motivo sea el preciso.
  if (
    list.items.some((item) => {
      const pipSize = getMember(item, 'pip_size');
      return (
        pipSize?.type === 'number' &&
        /[eE]/u.test(pipSize.lexeme) &&
        pipSizeText(pipSize.lexeme, normalizer) === undefined
      );
    })
  ) {
    return { ok: false, reason: 'catalog_exponent_not_supported' };
  }

  // 5: cada entrada cumple el contrato del snapshot.
  const entries: DerivActiveSymbolEntry[] = [];
  for (const item of list.items) {
    const entry = projectEntry(item, normalizer);
    if (entry === null) {
      return { ok: false, reason: 'catalog_entry_invalid' };
    }
    entries.push(entry);
  }

  // 6: ningún código se repite.
  if (new Set(entries.map((entry) => entry.underlying_symbol)).size !== entries.length) {
    return { ok: false, reason: 'catalog_duplicate_symbol' };
  }

  // Orden por unidades UTF-16: el mismo `<` de `isSortedUnique`, que valida el contrato. Los
  // códigos ya son únicos, así que nunca hay empate.
  entries.sort((left, right) => (left.underlying_symbol < right.underlying_symbol ? -1 : 1));

  const body = {
    catalog_format: 'deriv_active_symbols' as const,
    catalog_normalizer_version: normalizer,
    connector_version: frame.connector_version,
    content_sha256: deriveCatalogContentSha256(entries),
    entries,
    entry_count: entries.length,
    observation_id: frame.observation_id,
    raw_payload_sha256: frame.raw_payload_sha256,
    received_at_utc: frame.received_at_utc,
    schema_version: '2.0.0' as const,
    source: frame.source,
    source_schema_release: schema.release,
    source_schema_sha256: schema.sha256,
  };
  return {
    ok: true,
    snapshot: sourceCatalogSnapshotSchema.parse({
      ...body,
      snapshot_id: deriveCatalogSnapshotId(body),
    }),
  };
}
