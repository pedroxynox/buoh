import pg from 'pg';

/**
 * Lo que tendrá el rol del motor en `buoh_senales` (ADR-0026 §10): leer e insertar, nada más. En
 * producción se lo da `buoh-operaciones` (`grantSignalsPrivileges` del worker, PR 4 de su §13), con
 * las tablas de `migrations/`, que aplican estas pruebas con `migrateSignals` del worker; aquí, sin los roles de
 * producción, se lo da el superusuario.
 */
export function senalesGrantsSql(schema: string, role: string): string {
  const s = pg.escapeIdentifier(schema);
  const r = pg.escapeIdentifier(role);
  return `
GRANT USAGE ON SCHEMA ${s} TO ${r};
GRANT SELECT, INSERT ON ALL TABLES IN SCHEMA ${s} TO ${r};
`;
}
