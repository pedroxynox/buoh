import { createHmac } from 'node:crypto';

/**
 * El token de la credencial del motor de investigación (ADR-0023 §5): 32 bytes aleatorios en
 * base64url sin relleno, con el prefijo `buoh_motor_` para reconocerlo si aparece donde no debe. El
 * servidor solo guarda su HMAC-SHA-256 con `BUOH_API_TOKEN_KEY`, que vive fuera de la base, y la
 * etiqueta del motor, distinta de las de los enlaces, las sesiones y el CSRF: con la contraseña del
 * rol de la API no se fabrica uno.
 */
export const RESEARCH_TOKEN_PREFIX = 'buoh_motor_';
export const RESEARCH_TOKEN_BYTES = 32;
const KEY_BYTES = 32;
const RESEARCH_LABEL = Buffer.from('buoh/motor/v1\u0000', 'utf8');
/** El prefijo y los 43 caracteres de 32 bytes en base64url. */
const TOKEN_PATTERN = /^buoh_motor_[A-Za-z0-9_-]{43}$/u;

/** Un token nuevo, con los 32 bytes aleatorios que da `randomBytes`. */
export function newResearchToken(randomBytes: (size: number) => Uint8Array): string {
  const bytes = randomBytes(RESEARCH_TOKEN_BYTES);
  if (bytes.byteLength !== RESEARCH_TOKEN_BYTES) {
    throw new TypeError(`Un token del motor son ${String(RESEARCH_TOKEN_BYTES)} bytes aleatorios.`);
  }
  return `${RESEARCH_TOKEN_PREFIX}${Buffer.from(bytes).toString('base64url')}`;
}

/**
 * La huella que se guarda de un token: HMAC-SHA-256(clave, etiqueta del motor ‖ sus 32 bytes), o
 * `null` si el texto no es exactamente un token: el prefijo y la escritura canónica en base64url de
 * 32 bytes.
 */
export function researchTokenDigest(key: Uint8Array, token: string): Buffer | null {
  if (key.byteLength !== KEY_BYTES) {
    throw new TypeError(`La clave de los tokens debe tener ${String(KEY_BYTES)} bytes.`);
  }
  if (!TOKEN_PATTERN.test(token)) {
    return null;
  }
  const encoded = token.slice(RESEARCH_TOKEN_PREFIX.length);
  const bytes = Buffer.from(encoded, 'base64url');
  if (bytes.length !== RESEARCH_TOKEN_BYTES || bytes.toString('base64url') !== encoded) {
    return null;
  }
  return createHmac('sha256', key).update(RESEARCH_LABEL).update(bytes).digest();
}

/**
 * El token de una cabecera `Authorization: Bearer <token>`, o `null` sin ella o con otra forma: el
 * esquema, sin distinguir mayúsculas, un solo espacio y el token (RFC 6750 §2.1). Una cabecera
 * repetida llega unida con comas y no pasa.
 */
export function bearerToken(header: string | undefined): string | null {
  if (header === undefined) {
    return null;
  }
  const match = /^Bearer ([^\s,]+)$/iu.exec(header);
  return match?.[1] ?? null;
}
