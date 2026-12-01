import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

import { describe, expect, it } from 'vitest';

import { PartSequence, type ResultStore } from '../src/result.js';

// Las partes del resultado (ADR-0024 §10; precisión del PR 4c en §12): un gzip de varios miembros,
// cada uno con 256 KiB de NDJSON como mucho, que se descomprime entero en las filas de la parte.

describe('las partes del resultado', () => {
  it('cada miembro del gzip lleva 256 KiB de NDJSON como mucho, y juntos dan la parte', async () => {
    const members: Buffer[] = [];
    let name: string | null = null;
    const store: ResultStore = {
      openPart: () => ({
        abort: () => undefined,
        close: (sha) => {
          name = sha;
        },
        write: (chunk) => {
          members.push(Buffer.from(chunk));
        },
      }),
    };
    const parts = new PartSequence(store, 'decisions');
    // Filas de unos 60 KiB: con la quinta, lo acumulado pasaría de 256 KiB.
    const rows = Array.from({ length: 9 }, (_, index) => ({ index, pad: 'x'.repeat(60_000) }));
    for (const row of rows) {
      parts.add(row);
    }
    const [part] = await parts.finish();
    expect(members.length).toBeGreaterThan(1);
    for (const member of members) {
      expect(gunzipSync(member).byteLength).toBeLessThanOrEqual(256 * 1024);
    }
    const object = Buffer.concat(members);
    const logical = gunzipSync(object);
    expect(logical.toString('utf8')).toBe(rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
    expect(part).toMatchObject({
      logical_bytes: logical.byteLength,
      logical_sha256: createHash('sha256').update(logical).digest('hex'),
      object_bytes: object.byteLength,
      object_sha256: createHash('sha256').update(object).digest('hex'),
      row_count: 9,
    });
    expect(name).toBe(part?.object_sha256);
  });
});
