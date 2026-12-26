import { migrateCommand } from '../migrate-command.js';
import { createPool } from '../postgres/metadata-store.js';
import { migrateSignals } from '../postgres/migrate.js';

/**
 * Las migraciones de `buoh_senales`, el esquema del motor de señales (ADR-0026 §6; PR 4 de su §13),
 * que viven en `apps/signal-engine/migrations/`: el paso 1 de `buoh-operaciones` las corre en un
 * proceso aparte con la credencial dueña y el rol dueño, como las de `buoh_datasets`. Siempre en
 * `buoh_senales`, que crea el dueño si no existe, sea cual sea `BUOH_POSTGRES_SCHEMA`. Escribe una
 * sola línea JSON saneada en stdout (`migrateCommand`). Salida 0: aplicadas; 1: fallaron; 2:
 * configuración inválida.
 */
const { exitCode, line } = await migrateCommand(process.env, {
  createPool: (postgres) => createPool(postgres),
  migrate: migrateSignals,
});
console.log(line);
process.exitCode = exitCode;
