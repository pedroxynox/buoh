import { readFileSync } from 'node:fs';

import { fileURLToPath } from 'node:url';

import {
  DATASETS_MIGRATIONS,
  LOG_MIGRATIONS,
  loadMigrations,
  SIGNALS_API_TABLES,
  SIGNALS_MIGRATIONS,
  SIGNALS_SCHEMA as WORKER_SIGNALS_SCHEMA,
  SIGNALS_WRITE_TABLES,
} from '@buoh/market-data-worker';
import { describe, expect, it } from 'vitest';

import { SIGNALS_SCHEMA } from '../src/store.js';

// Las migraciones de `buoh_senales`, en `migrations/`, las aplica `buoh-operaciones` con el código del
// worker (`SIGNALS_MIGRATIONS`), y sus privilegios los da su paso 1 (ADR-0026 §6 y §10; PR 4 de su
// §13). Tienen que nombrar lo mismo que lee y escribe el motor: si una tabla nueva o una lectura nueva
// de la API no está en las listas del worker, el rol no podría usarla en producción.

const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

describe('las migraciones de buoh_senales (PR 4 de ADR-0026 §13)', () => {
  it('son las de este paquete, en buoh_senales, el esquema del motor y el de los privilegios, con su propia clave', () => {
    expect(fileURLToPath(SIGNALS_MIGRATIONS.directory)).toBe(
      fileURLToPath(new URL('../migrations/', import.meta.url)),
    );
    expect(SIGNALS_MIGRATIONS.schema).toBe(SIGNALS_SCHEMA);
    expect(WORKER_SIGNALS_SCHEMA).toBe(SIGNALS_SCHEMA);
    expect(SIGNALS_MIGRATIONS.lockKey).toBe(4_100_022);
    // Ni la de los logs, ni las de la API (`apps/api/src/accounts/store.ts`), ni la de los datasets.
    expect([
      LOG_MIGRATIONS.lockKey,
      4_100_019,
      4_100_020,
      DATASETS_MIGRATIONS.lockKey,
    ]).not.toContain(SIGNALS_MIGRATIONS.lockKey);
  });

  it('crean las tablas en las que el rol del motor lee e inserta, y ninguna más', async () => {
    const migrations = await loadMigrations(SIGNALS_MIGRATIONS);
    expect(migrations.map((item) => item.name)).toEqual([
      '0001_senales.sql',
      '0002_indices_de_la_api.sql',
      '0003_posiciones.sql',
    ]);
    const created = migrations.flatMap((item) =>
      [...item.sql.matchAll(/^CREATE TABLE ([a-z_]+) \(/gmu)].map((match) => match[1]),
    );
    expect(created.sort()).toEqual([...SIGNALS_WRITE_TABLES].sort());
    // Sin esquema: la migración corre con el `search_path` en `buoh_senales`.
    expect(migrations.some((item) => /"?buoh_senales"?\.[a-z_]/u.test(item.sql))).toBe(false);
  });

  it('el motor escribe y lee solo esas tablas de su esquema, y de buoh_api solo las que lee su rol', () => {
    const store = source('../src/store.ts');
    const written = new Set(
      [...store.matchAll(/\$\{this\.#schema\}\.([a-z_]+)/gu)].map((match) => match[1]),
    );
    expect([...written].sort()).toEqual([...SIGNALS_WRITE_TABLES].sort());
    const registry = source('../src/registry.ts');
    const read = new Set(
      [...registry.matchAll(/\$\{API_SCHEMA\}\.([a-z_]+)/gu)].map((match) => match[1]),
    );
    expect([...read].sort()).toEqual([...SIGNALS_API_TABLES].sort());
  });
});
