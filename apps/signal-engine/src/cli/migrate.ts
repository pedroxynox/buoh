import { createPool, migrateCommand } from '@buoh/market-data-worker';

import { migrateSignals } from '../migrate.js';

/**
 * `node apps/signal-engine/dist/cli/migrate.js` (`pnpm --filter @buoh/signal-engine run db:migrate`):
 * aplica las migraciones de `buoh_senales` (ADR-0026 §6; PR 4 de su §13). El paso 1 de
 * `buoh-operaciones` lo corre en un proceso aparte con la credencial dueña y el rol dueño, como el
 * `db:migrate` de la API, y lee su única línea JSON saneada (`migrateCommand` del worker). Siempre en
 * `buoh_senales`, sea cual sea `BUOH_POSTGRES_SCHEMA`. Salida 0: aplicadas; 1: fallaron; 2:
 * configuración inválida.
 */
const { exitCode, line } = await migrateCommand(process.env, {
  createPool: (postgres) => createPool(postgres),
  migrate: migrateSignals,
});
console.log(line);
process.exitCode = exitCode;
