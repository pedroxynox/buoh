import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';

import pg, { type PoolClient } from 'pg';

import { POSTGRES_IDENTIFIER } from '../config.js';
import { DATASETS_SCHEMA } from '../datasets/location.js';
import { logOfSchema, type LogSequence } from '../successive-logs.js';

/**
 * Los roles de PostgreSQL de producción (ADR-0018 §8):
 * - `buoh_dueno`, sin inicio de sesión y con `CREATEROLE`: dueño de los esquemas de los logs y de
 *   sus tablas, y creador y administrador de los roles de ejecución. El usuario por defecto de
 *   Render es su miembro y actúa con `SET ROLE`, así que rotar esa credencial, que crea un usuario
 *   con otro nombre, no cambia de dueño nada;
 * - `buoh_ingesta`, el de `ingest`: lee e inserta en las tablas del log y nada más;
 * - `buoh_lectura`, sin inicio de sesión: lee las tablas de los logs;
 * - `buoh_salud` y `buoh_agente`, miembros de `buoh_lectura`: `data:health` en producción y el
 *   agente, desde fuera de Render, con un límite de conexiones y de tiempo por consulta.
 */
export const POSTGRES_ROLES = {
  agent: 'buoh_agente',
  health: 'buoh_salud',
  ingest: 'buoh_ingesta',
  owner: 'buoh_dueno',
  reader: 'buoh_lectura',
} as const;

/** Los roles de ejecución que inician sesión, a los que se les pone contraseña. */
export const LOGIN_ROLES = [
  POSTGRES_ROLES.ingest,
  POSTGRES_ROLES.health,
  POSTGRES_ROLES.agent,
] as const;
export type LoginRole = (typeof LOGIN_ROLES)[number];

/**
 * El rol de la API (ADR-0019 §7), que inicia sesión: en el esquema `buoh_api`, uso del esquema y de
 * sus secuencias, `SELECT` e `INSERT` en sus tablas y solo `SELECT` en la de migraciones; nada en
 * los logs. No es un rol de ejecución del worker: `buoh-operaciones` solo lo crea cuando tiene su
 * contraseña, que le llega con el PR 6 de ADR-0019 §14.
 */
export const API_ROLE = 'buoh_api';
/** El esquema de la API, aparte de los logs, del que es dueño `buoh_dueno` (ADR-0019 §7). */
export const API_SCHEMA = 'buoh_api';
/**
 * El rol de lectura de la API (ADR-0019 §7 y §8), que inicia sesión y es miembro de `buoh_lectura`:
 * en cada log, el uso del esquema y `SELECT` en sus tablas; nada en `buoh_api`. Lo usan las lecturas
 * de datos de la API (F2.4) y, desde F2.7, los backtests. Como `buoh_api`, `buoh-operaciones` solo
 * lo crea cuando tiene su contraseña.
 */
export const API_READER_ROLE = 'buoh_api_lectura';
/**
 * El rol de la publicación de los datasets vivos (ADR-0020 §5), que inicia sesión y es miembro de
 * `buoh_lectura`, del que hereda la lectura de los logs y de `buoh_datasets`: en `buoh_datasets`,
 * además, `SELECT` e `INSERT` en sus tablas, salvo `dataset_verifications`, y el uso de sus
 * secuencias. Lo usa el paso 6 de `buoh-operaciones` (ADR-0020 §8). Como los de la API, no es un
 * rol de `LOGIN_ROLES`: `buoh-operaciones` solo lo crea cuando tiene su contraseña, que le llega con
 * el PR 4 de ADR-0020 §13.
 */
export const PUBLICATION_ROLE = 'buoh_publicacion';
/**
 * El rol de los lotes (ADR-0021 §3), que inicia sesión: el escritor de los logs de las secuencias
 * por lotes, con los privilegios que tiene `buoh_ingesta` en un log en vivo, y nada en los logs en
 * vivo, en `buoh_datasets` ni en `buoh_api`. No es miembro de `buoh_lectura`, que lee todos los
 * logs. Como el de la publicación, no es un rol de `LOGIN_ROLES`: `buoh-operaciones` solo lo crea
 * cuando tiene su contraseña, que le llega con el PR 5f de ADR-0021 §9.
 */
export const BATCH_ROLE = 'buoh_lotes';
/**
 * El rol del motor de señales `shadow` (ADR-0026 §10; PR 4 de su §13), que inicia sesión y es
 * miembro de `buoh_lectura`, del que hereda la lectura de los logs en vivo y de los lotes y de
 * `buoh_datasets`: en `buoh_senales`, además, `SELECT` e `INSERT` en sus tablas
 * (`SIGNALS_WRITE_TABLES`) y solo `SELECT` en la de migraciones; en `buoh_api`, solo `SELECT` en
 * `SIGNALS_API_TABLES`, y nada más. Como los de la API, no es un rol de `LOGIN_ROLES`:
 * `buoh-operaciones` solo lo crea cuando tiene su contraseña.
 */
export const SIGNALS_ROLE = 'buoh_senales';
/** El esquema del motor de señales, del que es dueño `buoh_dueno` (ADR-0026 §6). */
export const SIGNALS_SCHEMA = 'buoh_senales';
/**
 * Los roles a los que `buoh-operaciones` pone contraseña: los de ejecución, los de la API, el de la
 * publicación, el de los lotes y el del motor de señales.
 */
export type PasswordRole =
  | LoginRole
  | typeof API_ROLE
  | typeof API_READER_ROLE
  | typeof PUBLICATION_ROLE
  | typeof BATCH_ROLE
  | typeof SIGNALS_ROLE;

/**
 * El escritor de un log (ADR-0021 §3): `buoh_ingesta` en los de las secuencias en vivo y
 * `buoh_lotes` en los de las secuencias por lotes. Solo él inserta en el log.
 */
export type LogWriterRole = typeof POSTGRES_ROLES.ingest | typeof BATCH_ROLE;

/** El escritor de los logs de `sequence`: `buoh_lotes` en una secuencia por lotes. */
export function logWriterOf(sequence: Pick<LogSequence, 'kind'>): LogWriterRole {
  return sequence.kind === 'batch' ? BATCH_ROLE : POSTGRES_ROLES.ingest;
}

/** Conexiones de `buoh_agente` a la vez, para que no ocupe las 100 de Basic-256mb. */
export const AGENT_CONNECTION_LIMIT = 4;
/**
 * Plazos de `buoh_agente`: una consulta suya no le quita a la captura los 0,1 CPU de Basic-256mb
 * más de 30 s, ni deja una transacción abierta más de un minuto. Son los valores por defecto de sus
 * sesiones (`ALTER ROLE … SET`), y una sesión suya podría cambiarlos con `SET`: el servidor solo
 * impone el límite de conexiones. El cliente del agente no los cambia.
 */
export const AGENT_STATEMENT_TIMEOUT = '30s';
export const AGENT_IDLE_IN_TRANSACTION_TIMEOUT = '60s';

/** La tabla de migraciones de cada esquema: `buoh_ingesta` solo la lee. */
export const MIGRATIONS_TABLE = 'buoh_schema_migrations';

/**
 * Las tablas del log en las que `ingest` lee e inserta: las de las migraciones `0002` en adelante,
 * salvo la de informes de `buoh-operaciones` (ADR-0018 §8).
 */
export const INGEST_WRITE_TABLES = [
  'source_event_index',
  'closed_source_segments',
  'operational_incidents',
  'operational_conditions',
  'source_catalog_versions',
  'requested_response_incidents',
  'ingestion_cursors',
  'ingestion_heartbeats',
  'live_derivation_checkpoints',
] as const;

/**
 * Las tablas de un log que `buoh_ingesta` solo lee: el perfil del log (`0007`, ADR-0020 §4), que
 * inserta solo `buoh-operaciones`, como `buoh_dueno`. Ningún rol de ejecución puede dar perfil a un
 * log.
 */
export const INGEST_READ_TABLES = ['log_quality_profile'] as const;

/**
 * Las tablas de un log que `buoh_ingesta` no toca: las de datasets de `0001`, que no viven en un
 * log de producción (ADR-0018 §7), y la de informes de `buoh-operaciones` (`0006`, §11), que solo
 * escribe ese servicio como `buoh_dueno`.
 */
export const INGEST_DENIED_TABLES = [
  'datasets',
  'published_manifest_records',
  'dataset_quality_incidents',
  'operations_reports',
] as const;

/**
 * Las tablas de `buoh_datasets` en las que la publicación lee e inserta (ADR-0020 §5 y §9): los
 * datasets, sus records y sus incidencias, sus rangos y el registro operativo de la publicación.
 */
export const DATASETS_PUBLICATION_TABLES = [
  'datasets',
  'published_manifest_records',
  'dataset_quality_incidents',
  'dataset_log_ranges',
  'operational_incidents',
  'operational_conditions',
] as const;

/**
 * Las tablas de `buoh_datasets` que solo escribe `buoh-operaciones`, como `buoh_dueno`: las
 * verificaciones (ADR-0020 §8, paso 7). `buoh_publicacion` solo las lee.
 */
export const DATASETS_OWNER_TABLES = ['dataset_verifications'] as const;

/**
 * Las tablas de `buoh_senales` en las que el motor lee e inserta (ADR-0026 §6 y §7; precisiones de
 * los PR 3b1 y 7a de su §13): las filas de la cadena, las señales, el estado de cada minuto, el
 * estado del motor y, desde el PR 7a, las posiciones. Son append-only: sus disparadores rechazan
 * `UPDATE`, `DELETE` y `TRUNCATE`, también al dueño.
 */
export const SIGNALS_WRITE_TABLES = [
  'chain_rows',
  'signal_events',
  'engine_status',
  'engine_states',
  'positions',
] as const;

/**
 * Las tablas de `buoh_api` que lee el motor (ADR-0026 §10; precisión del PR 3b2 de su §13): el
 * registro de estrategias y el informe de evidencia de cada versión congelada. Nada más de ese
 * esquema.
 */
export const SIGNALS_API_TABLES = [
  'strategy_versions',
  'strategy_lifecycle_events',
  'strategy_oos_tests',
] as const;

/** Una tabla de un esquema que no está en ninguna de las listas: hay que decidir sus privilegios. */
export class UnclassifiedTableError extends TypeError {
  readonly table: string;

  constructor(table: string) {
    super(
      `La tabla ${table} no tiene privilegios decididos: añádela a la lista de privilegios de su esquema.`,
    );
    this.name = 'UnclassifiedTableError';
    this.table = table;
  }
}

type Client = Pick<PoolClient, 'query'>;

const ident = (name: string): string => pg.escapeIdentifier(name);

function assertIdentifier(name: string, what: string): void {
  if (!POSTGRES_IDENTIFIER.test(name)) {
    throw new TypeError(`${what} debe ser un nombre de minúsculas, cifras y _.`);
  }
}

/** Ejecuta `work` en una transacción del cliente; la deshace entera si falla. */
async function inTransaction(client: Client, work: () => Promise<void>): Promise<void> {
  await client.query('BEGIN');
  try {
    await work();
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

async function roleExists(client: Client, role: string): Promise<boolean> {
  const { rows } = await client.query<{ exists: boolean }>(
    'SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1) AS exists',
    [role],
  );
  return rows[0]?.exists === true;
}

/** Los atributos de cada rol (ADR-0018 §8): si inicia sesión y si crea roles. */
const ROLE_ATTRIBUTES = {
  [POSTGRES_ROLES.agent]: 'LOGIN NOCREATEROLE',
  [POSTGRES_ROLES.health]: 'LOGIN NOCREATEROLE',
  [POSTGRES_ROLES.ingest]: 'LOGIN NOCREATEROLE',
  [POSTGRES_ROLES.owner]: 'NOLOGIN CREATEROLE',
  [POSTGRES_ROLES.reader]: 'NOLOGIN NOCREATEROLE',
  [API_ROLE]: 'LOGIN NOCREATEROLE',
  [API_READER_ROLE]: 'LOGIN NOCREATEROLE',
  [PUBLICATION_ROLE]: 'LOGIN NOCREATEROLE',
  [BATCH_ROLE]: 'LOGIN NOCREATEROLE',
  [SIGNALS_ROLE]: 'LOGIN NOCREATEROLE',
} as const;

/** Crea `role` con sus atributos o, si ya existe, se los vuelve a fijar. */
async function ensureRole(client: Client, role: keyof typeof ROLE_ATTRIBUTES): Promise<void> {
  const verb = (await roleExists(client, role)) ? 'ALTER' : 'CREATE';
  await client.query(`${verb} ROLE ${ident(role)} ${ROLE_ATTRIBUTES[role]}`);
}

/**
 * Crea los roles que falten y fija los atributos de todos (ADR-0018 §8), en una transacción, con el
 * usuario del cliente, que necesita `CREATEROLE`: el usuario por defecto de Render, o el
 * superusuario de los servicios locales. Es idempotente.
 *
 * 1. `buoh_dueno`, sin inicio de sesión y con `CREATEROLE`, y la pertenencia del usuario a él con
 *    `SET`, para poder actuar como él. Un usuario de una rotación ya la recibió, con
 *    `ADMIN OPTION`, del anterior.
 * 2. El privilegio `CREATE` de la base para `buoh_dueno`, si no lo tiene, para que cree los esquemas
 *    de los logs. Solo puede darlo el dueño de la base.
 * 3. Como `buoh_dueno` (`SET LOCAL ROLE`), para que los administre él, los roles de ejecución:
 *    `buoh_lectura`, sin inicio de sesión, y `buoh_ingesta`, `buoh_salud` y `buoh_agente`, con él,
 *    ninguno con `CREATEROLE`; sus pertenencias, y los límites de `buoh_agente`. Sin contraseña: la
 *    pone `setRolePassword`.
 *
 * Un rol que ya existía vuelve a tener esos atributos (`ALTER ROLE`). Los que solo puede cambiar un
 * superusuario, como `SUPERUSER` o `BYPASSRLS`, no se tocan.
 */
export async function ensureRuntimeRoles(client: Client): Promise<void> {
  await inTransaction(client, async () => {
    const owner = ident(POSTGRES_ROLES.owner);
    await ensureRole(client, POSTGRES_ROLES.owner);
    const { rows: member } = await client.query<{ can_set: boolean }>(
      "SELECT pg_has_role(current_user, $1, 'SET') AS can_set",
      [POSTGRES_ROLES.owner],
    );
    if (member[0]?.can_set !== true) {
      await client.query(`GRANT ${owner} TO CURRENT_USER WITH SET TRUE`);
    }
    const { rows } = await client.query<{ allowed: boolean }>(
      "SELECT has_database_privilege($1, current_database(), 'CREATE') AS allowed",
      [POSTGRES_ROLES.owner],
    );
    if (rows[0]?.allowed !== true) {
      const { rows: names } = await client.query<{ name: string }>(
        'SELECT current_database() AS name',
      );
      await client.query(`GRANT CREATE ON DATABASE ${ident(names[0]?.name ?? '')} TO ${owner}`);
    }
    await client.query(`SET LOCAL ROLE ${owner}`);
    const reader = ident(POSTGRES_ROLES.reader);
    for (const role of [POSTGRES_ROLES.reader, ...LOGIN_ROLES]) {
      await ensureRole(client, role);
    }
    for (const role of [POSTGRES_ROLES.health, POSTGRES_ROLES.agent]) {
      await client.query(`GRANT ${reader} TO ${ident(role)}`);
    }
    const agent = ident(POSTGRES_ROLES.agent);
    await client.query(`ALTER ROLE ${agent} CONNECTION LIMIT ${String(AGENT_CONNECTION_LIMIT)}`);
    await client.query(
      `ALTER ROLE ${agent} SET statement_timeout = ${pg.escapeLiteral(AGENT_STATEMENT_TIMEOUT)}`,
    );
    await client.query(
      `ALTER ROLE ${agent} SET idle_in_transaction_session_timeout = ${pg.escapeLiteral(AGENT_IDLE_IN_TRANSACTION_TIMEOUT)}`,
    );
  });
}

/**
 * Da a los roles de ejecución sus privilegios en el esquema de un log (ADR-0018 §8), en una
 * transacción y como `buoh_dueno`, el dueño de sus tablas. Es idempotente.
 * - `buoh_lectura`: uso del esquema y `SELECT` en todas sus tablas.
 * - el escritor del log (`writer`; `logWriterOf`), `buoh_ingesta` en un log en vivo y `buoh_lotes`
 *   en uno de los lotes (ADR-0021 §3): uso del esquema, `SELECT` e `INSERT` en
 *   `INGEST_WRITE_TABLES`, `SELECT` en la tabla de migraciones y en `INGEST_READ_TABLES` y uso de
 *   las secuencias; nada en `INGEST_DENIED_TABLES`. El otro no recibe nada.
 *
 * El escritor tiene que ser el de la secuencia del esquema, si es el de un log de `LOG_SEQUENCES`:
 * así un log de los lotes nunca llega a `buoh_ingesta`, tampoco si una llamada olvida el escritor,
 * que por defecto es `buoh_ingesta`, como en un esquema de `development` o `test`. Si no lo es, lanza
 * `TypeError` sin enviar nada. Antes de dar ninguno, comprueba también que cada tabla del esquema
 * esté en una de esas listas: una tabla nueva sin privilegios decididos lanza
 * `UnclassifiedTableError`.
 */
export async function grantLogPrivileges(
  client: Client,
  schema: string,
  writer: LogWriterRole = POSTGRES_ROLES.ingest,
): Promise<void> {
  assertIdentifier(schema, 'El esquema');
  // También en tiempo de ejecución: el rol va tal cual en las órdenes `GRANT`.
  if (![POSTGRES_ROLES.ingest, BATCH_ROLE].includes(writer)) {
    throw new TypeError(`${writer} no es el escritor de un log.`);
  }
  const log = logOfSchema(schema);
  if (log !== null && logWriterOf(log.sequence) !== writer) {
    throw new TypeError(`${writer} no es el escritor de los logs de ${log.sequence.name}.`);
  }
  const known = new Set<string>([
    MIGRATIONS_TABLE,
    ...INGEST_WRITE_TABLES,
    ...INGEST_READ_TABLES,
    ...INGEST_DENIED_TABLES,
  ]);
  await inTransaction(client, async () => {
    await client.query(`SET LOCAL ROLE ${ident(POSTGRES_ROLES.owner)}`);
    const { rows } = await client.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = $1 AND table_type = 'BASE TABLE' ORDER BY table_name`,
      [schema],
    );
    const unknown = rows.find((row) => !known.has(row.table_name));
    if (unknown !== undefined) {
      throw new UnclassifiedTableError(unknown.table_name);
    }
    const present = new Set(rows.map((row) => row.table_name));
    const s = ident(schema);
    const author = ident(writer);
    const reader = ident(POSTGRES_ROLES.reader);
    await client.query(`GRANT USAGE ON SCHEMA ${s} TO ${author}, ${reader}`);
    await client.query(`GRANT SELECT ON ALL TABLES IN SCHEMA ${s} TO ${reader}`);
    for (const table of INGEST_WRITE_TABLES) {
      if (present.has(table)) {
        await client.query(`GRANT SELECT, INSERT ON ${s}.${ident(table)} TO ${author}`);
      }
    }
    for (const table of [MIGRATIONS_TABLE, ...INGEST_READ_TABLES]) {
      if (present.has(table)) {
        await client.query(`GRANT SELECT ON ${s}.${ident(table)} TO ${author}`);
      }
    }
    await client.query(`GRANT USAGE ON ALL SEQUENCES IN SCHEMA ${s} TO ${author}`);
  });
}

/**
 * Crea el rol `buoh_lotes` o, si ya existe, le vuelve a fijar sus atributos (ADR-0021 §3): inicia
 * sesión y no crea roles. No lo hace miembro de ningún rol, tampoco de `buoh_lectura`: sus únicos
 * privilegios son los de escritor de los logs de las secuencias por lotes (`grantLogPrivileges`).
 * Lo crea `buoh_dueno` (`SET LOCAL ROLE`), que lo administra como a los demás, en una transacción.
 * Necesita `buoh_dueno` (`ensureRuntimeRoles`). Sin contraseña: la pone `setRolePassword`. Es
 * idempotente.
 */
export async function ensureBatchRole(client: Client): Promise<void> {
  await inTransaction(client, async () => {
    await client.query(`SET LOCAL ROLE ${ident(POSTGRES_ROLES.owner)}`);
    await ensureRole(client, BATCH_ROLE);
  });
}

/**
 * Crea el rol `buoh_api` o, si ya existe, le vuelve a fijar sus atributos (ADR-0019 §7): inicia
 * sesión y no crea roles. Lo crea `buoh_dueno` (`SET LOCAL ROLE`), que lo administra como a los
 * demás, en una transacción. Necesita `buoh_dueno` (`ensureRuntimeRoles`). Sin contraseña: la pone
 * `setRolePassword`. Es idempotente.
 */
export async function ensureApiRole(client: Client): Promise<void> {
  await inTransaction(client, async () => {
    await client.query(`SET LOCAL ROLE ${ident(POSTGRES_ROLES.owner)}`);
    await ensureRole(client, API_ROLE);
  });
}

/**
 * Crea el rol `buoh_api_lectura` o, si ya existe, le vuelve a fijar sus atributos (ADR-0019 §7 y
 * §8): inicia sesión y no crea roles. Lo hace miembro de `buoh_lectura`, del que hereda el uso de
 * cada esquema de log y `SELECT` en sus tablas, y nada más: no recibe privilegios propios ni nada en
 * `buoh_api`. Lo crea `buoh_dueno` (`SET LOCAL ROLE`), que lo administra como a los demás, en una
 * transacción. Necesita `buoh_dueno` y `buoh_lectura` (`ensureRuntimeRoles`). Sin contraseña: la
 * pone `setRolePassword`. Es idempotente.
 */
export async function ensureApiReaderRole(client: Client): Promise<void> {
  await inTransaction(client, async () => {
    await client.query(`SET LOCAL ROLE ${ident(POSTGRES_ROLES.owner)}`);
    await ensureRole(client, API_READER_ROLE);
    await client.query(`GRANT ${ident(POSTGRES_ROLES.reader)} TO ${ident(API_READER_ROLE)}`);
  });
}

/**
 * Da a `buoh_api` sus privilegios en el esquema de la API (ADR-0019 §7), en una transacción y como
 * `buoh_dueno`, el dueño de sus tablas: uso del esquema, `SELECT` e `INSERT` en cada tabla, solo
 * `SELECT` en la de migraciones, para que no pueda anotar una migración, y uso de las secuencias.
 * Nada más: ni `UPDATE`, ni `DELETE`, ni `TRUNCATE`, ni crear objetos. `buoh_lectura` no recibe
 * nada. Es idempotente, y una tabla nueva de la API recibe sus privilegios en la ejecución que la
 * migra.
 */
export async function grantApiPrivileges(client: Client): Promise<void> {
  await inTransaction(client, async () => {
    await client.query(`SET LOCAL ROLE ${ident(POSTGRES_ROLES.owner)}`);
    const { rows } = await client.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = $1 AND table_type = 'BASE TABLE' ORDER BY table_name`,
      [API_SCHEMA],
    );
    const s = ident(API_SCHEMA);
    const api = ident(API_ROLE);
    await client.query(`GRANT USAGE ON SCHEMA ${s} TO ${api}`);
    for (const { table_name: table } of rows) {
      const privileges = table === MIGRATIONS_TABLE ? 'SELECT' : 'SELECT, INSERT';
      await client.query(`GRANT ${privileges} ON ${s}.${ident(table)} TO ${api}`);
    }
    await client.query(`GRANT USAGE ON ALL SEQUENCES IN SCHEMA ${s} TO ${api}`);
  });
}

/**
 * Crea el rol `buoh_publicacion` o, si ya existe, le vuelve a fijar sus atributos (ADR-0020 §5):
 * inicia sesión y no crea roles. Lo hace miembro de `buoh_lectura`, del que hereda el uso de cada
 * esquema de log y de `buoh_datasets` y `SELECT` en sus tablas. Lo crea `buoh_dueno`
 * (`SET LOCAL ROLE`), que lo administra como a los demás, en una transacción. Necesita `buoh_dueno`
 * y `buoh_lectura` (`ensureRuntimeRoles`). Sin contraseña: la pone `setRolePassword`. Es idempotente.
 */
export async function ensurePublicationRole(client: Client): Promise<void> {
  await inTransaction(client, async () => {
    await client.query(`SET LOCAL ROLE ${ident(POSTGRES_ROLES.owner)}`);
    await ensureRole(client, PUBLICATION_ROLE);
    await client.query(`GRANT ${ident(POSTGRES_ROLES.reader)} TO ${ident(PUBLICATION_ROLE)}`);
  });
}

/**
 * Da sus privilegios en `buoh_datasets` (ADR-0020 §5), en una transacción y como `buoh_dueno`, el
 * dueño de sus tablas. Es idempotente.
 * - `buoh_lectura`: uso del esquema y `SELECT` en todas sus tablas. Lo heredan `buoh_salud`, para la
 *   verificación y el último dataset de `data:health`, `buoh_agente`, `buoh_api_lectura`, para Datos y
 *   la Auditoría, y `buoh_publicacion`.
 * - `buoh_publicacion`: uso del esquema, `SELECT` e `INSERT` en `DATASETS_PUBLICATION_TABLES` y uso
 *   de las secuencias; ni `INSERT` en `DATASETS_OWNER_TABLES` ni en la tabla de migraciones.
 * - `buoh_ingesta`: nada.
 *
 * Nadie más que `buoh_dueno` puede actualizar, borrar, vaciar ni cambiar el esquema de una tabla.
 * Necesita `buoh_publicacion` (`ensurePublicationRole`) y las migraciones de `buoh_datasets`. Antes
 * comprueba que cada tabla del esquema esté en una de esas listas: una tabla nueva sin privilegios
 * decididos lanza `UnclassifiedTableError` sin dar ninguno.
 */
export async function grantDatasetsPrivileges(client: Client): Promise<void> {
  const known = new Set<string>([
    MIGRATIONS_TABLE,
    ...DATASETS_PUBLICATION_TABLES,
    ...DATASETS_OWNER_TABLES,
  ]);
  await inTransaction(client, async () => {
    await client.query(`SET LOCAL ROLE ${ident(POSTGRES_ROLES.owner)}`);
    const { rows } = await client.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = $1 AND table_type = 'BASE TABLE' ORDER BY table_name`,
      [DATASETS_SCHEMA],
    );
    const unknown = rows.find((row) => !known.has(row.table_name));
    if (unknown !== undefined) {
      throw new UnclassifiedTableError(unknown.table_name);
    }
    const present = new Set(rows.map((row) => row.table_name));
    const s = ident(DATASETS_SCHEMA);
    const reader = ident(POSTGRES_ROLES.reader);
    const publication = ident(PUBLICATION_ROLE);
    await client.query(`GRANT USAGE ON SCHEMA ${s} TO ${reader}, ${publication}`);
    await client.query(`GRANT SELECT ON ALL TABLES IN SCHEMA ${s} TO ${reader}`);
    for (const table of DATASETS_PUBLICATION_TABLES) {
      if (present.has(table)) {
        await client.query(`GRANT SELECT, INSERT ON ${s}.${ident(table)} TO ${publication}`);
      }
    }
    await client.query(`GRANT USAGE ON ALL SEQUENCES IN SCHEMA ${s} TO ${publication}`);
  });
}

/**
 * Crea el rol `buoh_senales` o, si ya existe, le vuelve a fijar sus atributos (ADR-0026 §10): inicia
 * sesión y no crea roles. Lo hace miembro de `buoh_lectura`, del que hereda el uso de cada esquema de
 * log, en vivo y de los lotes, y de `buoh_datasets` y `SELECT` en sus tablas. Lo crea `buoh_dueno`
 * (`SET LOCAL ROLE`), que lo administra como a los demás, en una transacción. Necesita `buoh_dueno` y
 * `buoh_lectura` (`ensureRuntimeRoles`). Sin contraseña: la pone `setRolePassword`. Es idempotente.
 */
export async function ensureSignalsRole(client: Client): Promise<void> {
  await inTransaction(client, async () => {
    await client.query(`SET LOCAL ROLE ${ident(POSTGRES_ROLES.owner)}`);
    await ensureRole(client, SIGNALS_ROLE);
    await client.query(`GRANT ${ident(POSTGRES_ROLES.reader)} TO ${ident(SIGNALS_ROLE)}`);
  });
}

/**
 * Da sus privilegios en `buoh_senales` y en `buoh_api` (ADR-0026 §10), en una transacción y como
 * `buoh_dueno`, el dueño de sus tablas. Es idempotente.
 * - `buoh_senales`: uso del esquema, `SELECT` e `INSERT` en `SIGNALS_WRITE_TABLES` y solo `SELECT`
 *   en la tabla de migraciones. Nadie más que `buoh_dueno` puede actualizar, borrar, vaciar ni
 *   cambiar el esquema de una tabla, y los disparadores rechazan las tres primeras también al dueño.
 * - `buoh_lectura`: uso del esquema y `SELECT` en todas sus tablas, para el agente y, por
 *   `buoh_api_lectura`, la API.
 * - `buoh_api`: uso del esquema y `SELECT` en `SIGNALS_API_TABLES`, nada más.
 *
 * Necesita `buoh_senales` (`ensureSignalsRole`), las migraciones de `buoh_senales` y las de la API.
 * Antes comprueba que cada tabla de `buoh_senales` esté en una de esas listas: una tabla nueva sin
 * privilegios decididos lanza `UnclassifiedTableError` sin dar ninguno.
 */
export async function grantSignalsPrivileges(client: Client): Promise<void> {
  const known = new Set<string>([MIGRATIONS_TABLE, ...SIGNALS_WRITE_TABLES]);
  await inTransaction(client, async () => {
    await client.query(`SET LOCAL ROLE ${ident(POSTGRES_ROLES.owner)}`);
    const { rows } = await client.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = $1 AND table_type = 'BASE TABLE' ORDER BY table_name`,
      [SIGNALS_SCHEMA],
    );
    const unknown = rows.find((row) => !known.has(row.table_name));
    if (unknown !== undefined) {
      throw new UnclassifiedTableError(unknown.table_name);
    }
    const present = new Set(rows.map((row) => row.table_name));
    const s = ident(SIGNALS_SCHEMA);
    const signals = ident(SIGNALS_ROLE);
    const reader = ident(POSTGRES_ROLES.reader);
    await client.query(`GRANT USAGE ON SCHEMA ${s} TO ${signals}, ${reader}`);
    await client.query(`GRANT SELECT ON ALL TABLES IN SCHEMA ${s} TO ${reader}`);
    for (const table of SIGNALS_WRITE_TABLES) {
      if (present.has(table)) {
        await client.query(`GRANT SELECT, INSERT ON ${s}.${ident(table)} TO ${signals}`);
      }
    }
    if (present.has(MIGRATIONS_TABLE)) {
      await client.query(`GRANT SELECT ON ${s}.${ident(MIGRATIONS_TABLE)} TO ${signals}`);
    }
    const api = ident(API_SCHEMA);
    await client.query(`GRANT USAGE ON SCHEMA ${api} TO ${signals}`);
    for (const table of SIGNALS_API_TABLES) {
      await client.query(`GRANT SELECT ON ${api}.${ident(table)} TO ${signals}`);
    }
  });
}

/** Las iteraciones del verificador SCRAM, las de PostgreSQL por defecto. */
export const SCRAM_ITERATIONS = 4096;

/**
 * El verificador SCRAM-SHA-256 de una contraseña, con el formato que guarda PostgreSQL
 * (`SCRAM-SHA-256$<iteraciones>:<sal>$<StoredKey>:<ServerKey>`, RFC 5802 y RFC 7677). Así la
 * contraseña nunca viaja ni queda en claro en el servidor: `ALTER ROLE` recibe el verificador. Solo
 * admite ASCII imprimible sin espacios, como las contraseñas que genera Render, para no depender de
 * SASLprep, que no cambia esos caracteres.
 */
export function scramSha256Verifier(
  password: string,
  salt: Buffer = randomBytes(16),
  iterations: number = SCRAM_ITERATIONS,
): string {
  if (!/^[\x21-\x7e]+$/u.test(password)) {
    throw new TypeError('La contraseña debe ser de caracteres ASCII imprimibles, sin espacios.');
  }
  if (salt.length < 16 || !Number.isSafeInteger(iterations) || iterations < 4096) {
    throw new TypeError('La sal debe tener al menos 16 bytes y las iteraciones ser 4096 o más.');
  }
  const salted = pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  const clientKey = createHmac('sha256', salted).update('Client Key').digest();
  const storedKey = createHash('sha256').update(clientKey).digest();
  const serverKey = createHmac('sha256', salted).update('Server Key').digest();
  return `SCRAM-SHA-256$${String(iterations)}:${salt.toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`;
}

/** La longitud mínima de la contraseña de un rol de ejecución. Las de Render tienen 44 caracteres. */
export const MIN_ROLE_PASSWORD_LENGTH = 16;

/**
 * Pone la contraseña de un rol de ejecución que inicia sesión, o la de `buoh_api`,
 * `buoh_api_lectura` (ADR-0019 §7), `buoh_publicacion` (ADR-0020 §5), `buoh_lotes` (ADR-0021 §3) o
 * `buoh_senales` (ADR-0026 §10), como `buoh_dueno`, que los administra (ADR-0018 §8). Envía el verificador SCRAM calculado aquí,
 * nunca la contraseña.
 */
export async function setRolePassword(
  client: Client,
  role: PasswordRole,
  password: string,
): Promise<void> {
  if (
    ![
      ...LOGIN_ROLES,
      API_ROLE,
      API_READER_ROLE,
      PUBLICATION_ROLE,
      BATCH_ROLE,
      SIGNALS_ROLE,
    ].includes(role)
  ) {
    throw new TypeError(`${role} no es un rol que inicia sesión.`);
  }
  if (password.length < MIN_ROLE_PASSWORD_LENGTH) {
    throw new TypeError(
      `La contraseña de un rol de ejecución debe tener al menos ${String(MIN_ROLE_PASSWORD_LENGTH)} caracteres.`,
    );
  }
  const verifier = scramSha256Verifier(password);
  await inTransaction(client, async () => {
    await client.query(`SET LOCAL ROLE ${ident(POSTGRES_ROLES.owner)}`);
    await client.query(`ALTER ROLE ${ident(role)} PASSWORD ${pg.escapeLiteral(verifier)}`);
  });
}
