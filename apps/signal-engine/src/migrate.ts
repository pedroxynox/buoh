import {
  migrateSequence,
  type MigrateOptions,
  type MigrationSequence,
} from '@buoh/market-data-worker';
import type { Pool } from 'pg';

import { SIGNALS_SCHEMA } from './store.js';

/**
 * Las migraciones de `buoh_senales` (ADR-0026 §6; PR 4 de su §13), con su propia secuencia, en
 * `apps/signal-engine/migrations/`: siempre en ese esquema, que crea el dueño si no existe, y con su
 * propia clave de `pg_advisory_xact_lock`, que no es la de los logs (4 100 013), ni las de la API
 * (4 100 019 y 4 100 020), ni la de `buoh_datasets` (4 100 021). Las aplica `buoh-operaciones` en un
 * proceso aparte con la credencial dueña (`cli/migrate.ts`). No las exportan `@buoh/signal-engine`
 * ni `@buoh/signal-engine/servicio`: el motor no migra, y este módulo carga el punto de entrada
 * principal del worker.
 */
export const SIGNALS_MIGRATIONS: MigrationSequence = {
  directory: new URL('../migrations/', import.meta.url),
  lockKey: 4_100_022,
  schema: SIGNALS_SCHEMA,
};

/**
 * Aplica las migraciones pendientes de `buoh_senales`, todas en una transacción, como las de
 * `buoh_datasets`: con `ownerRole`, el esquema, las tablas, la tabla de migraciones y la función de
 * los disparadores son de ese rol, sea cual sea el `search_path` del pool.
 */
export function migrateSignals(
  pool: Pick<Pool, 'connect'>,
  options: MigrateOptions = {},
): Promise<{ applied: string[]; current: string[] }> {
  return migrateSequence(pool, SIGNALS_MIGRATIONS, options);
}
