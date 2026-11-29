import { describe, expect, it } from 'vitest';

import { bearerToken, newResearchToken, researchTokenDigest } from '../src/research/token.js';
import { useDeterminismGuards } from './support.js';

// El token de la credencial del motor (ADR-0023 §5). La huella esperada se calculó fuera del
// paquete, con `hmac` de Python: HMAC-SHA-256(clave, 'buoh/motor/v1\0' ‖ bytes 0..31).
useDeterminismGuards();

const KEY = Buffer.alloc(32, 3);
const BYTES = Uint8Array.from({ length: 32 }, (_, index) => index);
const TOKEN = 'buoh_motor_AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
const DIGEST = 'bb5bd255e774fdd7763b5c1006b771b202b7b38050f422c6282cdeed21d4e6a2';

describe('el token del motor', () => {
  it('son el prefijo buoh_motor_ y 32 bytes aleatorios en base64url', () => {
    expect(newResearchToken(() => BYTES)).toBe(TOKEN);
    expect(() => newResearchToken(() => new Uint8Array(31))).toThrow(TypeError);
  });

  it('se guarda su HMAC con la etiqueta del motor, no su SHA-256 sin clave', () => {
    expect(researchTokenDigest(KEY, TOKEN)?.toString('hex')).toBe(DIGEST);
    expect(researchTokenDigest(Buffer.alloc(32, 4), TOKEN)?.toString('hex')).not.toBe(DIGEST);
    expect(() => researchTokenDigest(Buffer.alloc(31), TOKEN)).toThrow(TypeError);
  });

  it.each([
    ['sin prefijo', TOKEN.slice('buoh_motor_'.length)],
    ['con otro prefijo', `buoh_motoR_${TOKEN.slice(11)}`],
    ['corto', TOKEN.slice(0, -1)],
    ['largo', `${TOKEN}A`],
    ['con relleno', `${TOKEN}=`],
    ['en base64 estándar', `${TOKEN.slice(0, -1)}/`],
    // El último carácter de 32 bytes solo puede llevar 4 bits: «h» no es la escritura canónica.
    ['no canónico', `${TOKEN.slice(0, -1)}h`],
  ])('un texto %s no es un token', (_name, value) => {
    expect(researchTokenDigest(KEY, value)).toBeNull();
  });

  it('llega en Authorization: Bearer, con un solo espacio y sin comas', () => {
    expect(bearerToken(`Bearer ${TOKEN}`)).toBe(TOKEN);
    expect(bearerToken(`bearer ${TOKEN}`)).toBe(TOKEN);
    for (const header of [
      undefined,
      '',
      TOKEN,
      `Basic ${TOKEN}`,
      `Bearer  ${TOKEN}`,
      `Bearer ${TOKEN} x`,
      `Bearer ${TOKEN}, Bearer ${TOKEN}`,
    ]) {
      expect(bearerToken(header), String(header)).toBeNull();
    }
  });
});
