import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

import {
  canonicalJson,
  deriveStrategyVersionId,
  STRATEGY_LIFECYCLE_EVENTS_MAX,
  STRATEGY_VERSIONS_MAX,
  strategyVersionSchema,
  strategyVersionsSchema,
  type StrategyDefinition,
} from '@buoh/contracts';
import pg, { type Pool, type PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { AuthenticatedSession } from '../src/accounts/sessions.js';
import { loadPostgresConfig, type PostgresConfig } from '../src/postgres/config.js';
import { migrate } from '../src/postgres/migrate.js';
import { createPool, SERVICE_POOL_TIMEOUTS } from '../src/postgres/pool.js';
import { createStrategyRegistry } from '../src/strategies/registry.js';

/**
 * El registro de estrategias (ADR-0022 §9 y §10; PR 4 de su §13) contra el PostgreSQL local, sin
 * TLS, con un rol que solo tiene los privilegios de `buoh_api`: la migración `0007`, que las tablas
 * son append-only, las reglas que comprueba la base (la identidad, la versión semántica que sube, la
 * promoción, el primer estado y los cambios de estado con su autor) y las lecturas de cada cuenta
 * (F2-AUTH-001). Las versiones salen de los vectores de StrategyDefinition. Las contraseñas son
 * aleatorias y nunca se escriben.
 */
const DATABASE = 'buoh_integration_api_estrategias';
const API_USER = 'buoh_integration_api_estrategias_api';
const apiPassword = randomBytes(24).toString('hex');

/** El registro, para leer: estas pruebas no deciden, así que no le hacen falta el reloj ni los ids. */
const readingRegistry = (pool: Parameters<typeof createStrategyRegistry>[0]['pool']) =>
  createStrategyRegistry({
    pool,
    clock: () => 0,
    newId: () => {
      throw new TypeError('Esta prueba no decide.');
    },
    engineStatus: null,
  });

interface ValidCase {
  readonly name: string;
  readonly definition: StrategyDefinition;
  readonly version_id: string;
}

const VALID = JSON.parse(
  readFileSync(
    new URL('../../../test-vectors/strategy-definition/v1/valid.json', import.meta.url),
    'utf8',
  ),
) as readonly ValidCase[];

function vector(name: string): ValidCase {
  const found = VALID.find((item) => item.name === name);
  if (found === undefined) {
    throw new TypeError(`Falta el vector ${name}.`);
  }
  return found;
}

const FROZEN = vector('multup-r100-ticks');
const PROMOTED = vector('multup-r100-shadow');
const ACCOUNT_A = FROZEN.definition.responsible;
const ACCOUNT_B = '01934f3a-7b2c-7d4e-8f60-0a1b2c3d4e60';

let local: PostgresConfig;
let platform: Pool | undefined;
let admin: Pool | undefined;
let apiPool: Pool | undefined;
let eventCounter = 0;

function ready<T>(value: T | undefined): T {
  if (value === undefined) {
    throw new TypeError('beforeAll no terminó.');
  }
  return value;
}

const sessionOf = (accountId: string): AuthenticatedSession => ({
  sessionId: '01900000-0000-7000-8000-00000000b001',
  sessionSecret: 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8',
  accountId,
  lastActivityMs: 0,
});

/** Otra versión de la definición: otra familia, otra versión semántica o otra descripción. */
function variant(
  definition: StrategyDefinition,
  changes: Partial<Pick<StrategyDefinition, 'strategy_id' | 'semantic_version' | 'description'>>,
): StrategyDefinition {
  return { ...definition, ...changes };
}

/** La promoción a shadow de una versión congelada, como el vector `multup-r100-shadow`. */
function promotionOf(frozen: StrategyDefinition): StrategyDefinition {
  return {
    ...frozen,
    execution_mode: 'shadow',
    promoted_from: {
      version_id: deriveStrategyVersionId(frozen),
      evaluation_id: '01934f3a-7b2c-7d4e-9a11-112233445566',
    },
  };
}

interface VersionRow {
  readonly account?: string;
  readonly definition: StrategyDefinition;
  readonly registeredAt?: string;
  /** Lo que cambia respecto de lo que se deriva de la definición, para probar las comprobaciones. */
  readonly columns?: Partial<Record<'version_id' | 'strategy_id' | 'semantic_version', string>>;
  readonly jcs?: string;
}

async function insertVersion(client: PoolClient | Pool, row: VersionRow): Promise<string> {
  const jcs = row.jcs ?? canonicalJson(row.definition);
  const versionId = row.columns?.version_id ?? deriveStrategyVersionId(row.definition);
  await client.query(
    `INSERT INTO buoh_api.strategy_versions
       (account_id, version_id, strategy_id, semantic_version, execution_mode,
        promoted_from_version_id, definition_jcs, registered_at_utc)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      row.account ?? row.definition.responsible,
      versionId,
      row.columns?.strategy_id ?? row.definition.strategy_id,
      row.columns?.semantic_version ?? row.definition.semantic_version,
      row.definition.execution_mode,
      row.definition.promoted_from?.version_id ?? null,
      jcs,
      row.registeredAt ?? '2026-11-29T10:00:00.000Z',
    ],
  );
  return versionId;
}

async function insertEvent(
  client: PoolClient | Pool,
  event: {
    readonly account?: string;
    readonly versionId: string;
    readonly state: string;
    readonly actor: string;
    readonly at: string;
    readonly reason?: string;
    /** La cuenta de su entrada de auditoría, si no es la del evento. */
    readonly auditAccount?: string;
  },
): Promise<string> {
  eventCounter += 1;
  const suffix = eventCounter.toString(16).padStart(12, '0');
  const eventId = `01934f3a-7b2c-7d4e-8f60-${suffix}`;
  const auditEventId = `01934f3a-7b2c-7d4e-8f61-${suffix}`;
  const account = event.account ?? ACCOUNT_A;
  const auditAccount = event.auditAccount ?? account;
  // Su entrada de auditoría, con lo que comprueba la base (0001): el escritor de F2.8 y F2.9 pondrá
  // la acción, el motivo y los objetos de ADR-0019 §5.
  await client.query(
    `INSERT INTO buoh_api.audit_events
       (audit_event_id, account_id, occurred_at_utc, action, event_jcs)
     VALUES ($1, $2, $3, 'strategy_synthetic', $4)`,
    [
      auditEventId,
      auditAccount,
      event.at,
      canonicalJson({
        account_id: auditAccount,
        action: 'strategy_synthetic',
        audit_event_id: auditEventId,
        occurred_at_utc: event.at,
      }),
    ],
  );
  await client.query(
    `INSERT INTO buoh_api.strategy_lifecycle_events
       (event_id, account_id, version_id, state, actor, reason, recorded_at_utc, audit_event_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      eventId,
      account,
      event.versionId,
      event.state,
      event.actor,
      event.reason ?? 'synthetic_reason',
      event.at,
      auditEventId,
    ],
  );
  return eventId;
}

/** Una transacción del rol de la API; la confirma si `body` termina, y si no, la deshace. */
async function inTransaction<T>(body: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await ready(apiPool).connect();
  try {
    await client.query('BEGIN');
    const result = await body(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Registra una versión congelada con su primer estado, `draft`, como lo hará la congelación. */
function registerDraft(definition: StrategyDefinition, at = '2026-11-29T10:00:00.000Z') {
  return inTransaction(async (client) => {
    const versionId = await insertVersion(client, { definition, registeredAt: at });
    await insertEvent(client, {
      account: definition.responsible,
      versionId,
      state: 'draft',
      actor: 'research_engine',
      at,
    });
    return versionId;
  });
}

/** El código de error de PostgreSQL de una operación que tiene que fallar. */
async function failureCode(operation: Promise<unknown>): Promise<string> {
  try {
    await operation;
  } catch (error) {
    return String((error as { code?: unknown }).code);
  }
  throw new Error('La operación no falló.');
}

beforeAll(async () => {
  local = loadPostgresConfig({ ...process.env, BUOH_DEPLOYMENT_ENVIRONMENT: 'test' }).postgres;
  platform = new pg.Pool({ ...local, ssl: false, max: 1 });
  await platform.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
  await platform.query(`DROP ROLE IF EXISTS ${API_USER}`);
  await platform.query(`CREATE ROLE ${API_USER} LOGIN PASSWORD ${pg.escapeLiteral(apiPassword)}`);
  await platform.query(`CREATE DATABASE ${DATABASE}`);
  admin = new pg.Pool({ ...local, database: DATABASE, ssl: false, max: 2 });
  await migrate(admin);
  // Los privilegios de buoh_api (grantApiPrivileges): uso del esquema y de sus secuencias, y
  // SELECT e INSERT en sus tablas, salvo las migraciones, que solo lee.
  await admin.query(`GRANT USAGE ON SCHEMA buoh_api TO ${API_USER}`);
  await admin.query(`GRANT SELECT, INSERT ON ALL TABLES IN SCHEMA buoh_api TO ${API_USER}`);
  await admin.query(`REVOKE INSERT ON buoh_api.buoh_schema_migrations FROM ${API_USER}`);
  await admin.query(`GRANT USAGE ON ALL SEQUENCES IN SCHEMA buoh_api TO ${API_USER}`);
  for (const [accountId, username] of [
    [ACCOUNT_A, 'cuenta-a'],
    [ACCOUNT_B, 'cuenta-b'],
  ] as const) {
    await admin.query(
      `INSERT INTO buoh_api.accounts (account_id, username, created_at_utc)
       VALUES ($1, $2, '2026-11-29T09:00:00.000Z')`,
      [accountId, username],
    );
  }
  apiPool = createPool(
    { ...local, database: DATABASE, password: apiPassword, sslMode: 'disable', user: API_USER },
    SERVICE_POOL_TIMEOUTS,
  );
});

afterAll(async () => {
  await apiPool?.end();
  await admin?.end();
  if (platform !== undefined) {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const { rows } = await platform.query<{ sessions: number }>(
        `SELECT count(*)::int AS sessions FROM pg_stat_activity
          WHERE datname = $1 AND backend_type = 'client backend'`,
        [DATABASE],
      );
      if ((rows[0]?.sessions ?? 0) === 0 || Date.now() > deadline) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await platform.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await platform.query(`DROP ROLE IF EXISTS ${API_USER}`);
    await platform.end();
  }
});

describe('El registro de estrategias contra PostgreSQL (ADR-0022 §10)', () => {
  it('registra la congelada, su revisión y su promoción, y cada cuenta lee solo las suyas', async () => {
    const frozenId = await registerDraft(FROZEN.definition);
    expect(frozenId).toBe(FROZEN.version_id);
    await insertEvent(ready(apiPool), {
      versionId: frozenId,
      state: 'reviewed',
      actor: 'system',
      at: '2026-11-29T11:00:00.000Z',
      reason: 'technical_review_passed',
    });
    const promotedId = await inTransaction(async (client) => {
      const id = await insertVersion(client, {
        definition: PROMOTED.definition,
        registeredAt: '2026-11-29T12:00:00.000Z',
      });
      await insertEvent(client, {
        versionId: id,
        state: 'active',
        actor: 'account',
        at: '2026-11-29T12:00:00.000Z',
        reason: 'promoted',
      });
      return id;
    });
    expect(promotedId).toBe(PROMOTED.version_id);

    const registry = readingRegistry(ready(apiPool));
    const list = await registry.list(sessionOf(ACCOUNT_A));
    expect(strategyVersionsSchema.parse(list)).toEqual(list);
    expect(list.truncated).toBe(false);
    // Sin congelación, ninguna es de demostración, tampoco la de shadow (ADR-0025 §11).
    expect(
      list.versions.map((item) => [
        item.version_id,
        item.state.state,
        item.state.reason,
        item.demonstration,
      ]),
    ).toEqual([
      [PROMOTED.version_id, 'active', 'promoted', false],
      [FROZEN.version_id, 'reviewed', 'technical_review_passed', false],
    ]);
    expect(list.versions[1]?.definition).toEqual(FROZEN.definition);

    const detail = await registry.version(sessionOf(ACCOUNT_A), FROZEN.version_id);
    expect(detail === null ? null : strategyVersionSchema.parse(detail)).toEqual(detail);
    expect(detail?.registered_at_utc).toBe('2026-11-29T10:00:00.000Z');
    expect(detail?.lifecycle.map((item) => [item.state, item.actor])).toEqual([
      ['reviewed', 'system'],
      ['draft', 'research_engine'],
    ]);
    // Cada evento cita su entrada de auditoría, de la misma cuenta.
    const { rows: audits } = await ready(admin).query<{
      account_id: string;
      audit_event_id: string;
    }>(
      `SELECT a.account_id, a.audit_event_id FROM buoh_api.audit_events a
         JOIN buoh_api.strategy_lifecycle_events e ON e.audit_event_id = a.audit_event_id
        WHERE e.event_id = $1`,
      [detail?.lifecycle[0]?.event_id],
    );
    expect(audits).toEqual([
      { account_id: ACCOUNT_A, audit_event_id: detail?.lifecycle[0]?.audit_event_id },
    ]);
    expect(list.versions[0]?.state.audit_event_id).not.toBe(list.versions[0]?.state.event_id);
    expect(detail?.truncated).toBe(false);

    // F2-AUTH-001: otra cuenta no ve ninguna, ni por su identificador.
    expect(await registry.list(sessionOf(ACCOUNT_B))).toEqual({ versions: [], truncated: false });
    expect(await registry.version(sessionOf(ACCOUNT_B), FROZEN.version_id)).toBeNull();
    expect(await registry.version(sessionOf(ACCOUNT_A), `sha256:${'0'.repeat(64)}`)).toBeNull();
  });

  it('las tablas son append-only: buoh_api no cambia ni borra filas, y el dueño tampoco', async () => {
    for (const table of ['strategy_versions', 'strategy_lifecycle_events']) {
      const api = ready(apiPool);
      expect(
        await failureCode(api.query(`UPDATE buoh_api.${table} SET account_id = account_id`)),
      ).toBe('42501');
      expect(await failureCode(api.query(`DELETE FROM buoh_api.${table}`))).toBe('42501');
      for (const statement of [
        `UPDATE buoh_api.${table} SET account_id = account_id`,
        `DELETE FROM buoh_api.${table}`,
        `TRUNCATE buoh_api.${table} CASCADE`,
      ]) {
        expect(await failureCode(ready(admin).query(statement)), statement).toBe('23001');
      }
    }
  });

  it('la base comprueba la identidad de la versión y sus columnas con el documento', async () => {
    const definition = variant(FROZEN.definition, { strategy_id: 'busqueda-identidad-c0' });
    const attempt = (row: Omit<VersionRow, 'definition'>) =>
      inTransaction(async (client) => {
        const versionId = await insertVersion(client, { definition, ...row });
        await insertEvent(client, {
          versionId,
          state: 'draft',
          actor: 'research_engine',
          at: '2026-11-29T10:00:00.000Z',
        });
      });
    // Un identificador que no es el SHA-256 del JCS.
    expect(await failureCode(attempt({ columns: { version_id: FROZEN.version_id } }))).toBe(
      '23514',
    );
    // Columnas distintas del documento.
    expect(await failureCode(attempt({ columns: { strategy_id: 'otra-familia' } }))).toBe('23514');
    expect(await failureCode(attempt({ columns: { semantic_version: '2.0.0' } }))).toBe('23514');
    // Un documento sin promoted_from, con su identidad.
    const partial: Partial<StrategyDefinition> = { ...definition };
    delete partial.promoted_from;
    const jcs = canonicalJson(partial);
    expect(
      await failureCode(
        attempt({
          jcs,
          columns: {
            version_id: `sha256:${createHash('sha256').update(jcs).digest('hex')}`,
          },
        }),
      ),
    ).toBe('23514');
    // Una cuenta que no es la responsable.
    expect(await failureCode(attempt({ account: ACCOUNT_B }))).toBe('23514');
    // Una versión sin su primer estado, al confirmar la transacción.
    expect(
      await failureCode(inTransaction((client) => insertVersion(client, { definition }))),
    ).toBe('23514');
    // Nada quedó guardado.
    const { rows } = await ready(admin).query(
      `SELECT 1 FROM buoh_api.strategy_versions WHERE strategy_id = $1`,
      [definition.strategy_id],
    );
    expect(rows).toEqual([]);
    // Y con todo bien, entra.
    await registerDraft(definition);
  });

  it('una versión nueva de la familia sube su versión semántica (ADR-0022 §9)', async () => {
    const family = 'busqueda-familia-c3';
    await registerDraft(
      variant(FROZEN.definition, { strategy_id: family, semantic_version: '1.1.0' }),
    );
    for (const semantic of ['1.1.0', '1.0.9', '0.9.0']) {
      expect(
        await failureCode(
          registerDraft(
            variant(FROZEN.definition, {
              strategy_id: family,
              semantic_version: semantic,
              description: `Otra descripción, ${semantic}.`,
            }),
          ),
        ),
        semantic,
      ).toBe('23514');
    }
    // 1.1.1 y 1.10.0 suben: la comparación es por número, no por texto.
    await registerDraft(
      variant(FROZEN.definition, { strategy_id: family, semantic_version: '1.1.1' }),
    );
    await registerDraft(
      variant(FROZEN.definition, { strategy_id: family, semantic_version: '1.10.0' }),
    );
    expect(
      await failureCode(
        registerDraft(
          variant(FROZEN.definition, { strategy_id: family, semantic_version: '1.9.0' }),
        ),
      ),
    ).toBe('23514');
    // Otra cuenta tiene sus propias familias.
    const other = {
      ...variant(FROZEN.definition, { strategy_id: family }),
      responsible: ACCOUNT_B,
    };
    await registerDraft(other);
  });

  it('la promoción viene de una versión en reviewed, igual salvo su modo (ADR-0022 §10)', async () => {
    const frozen = variant(FROZEN.definition, { strategy_id: 'busqueda-promocion-c4' });
    const frozenId = await registerDraft(frozen);
    const promote = (definition: StrategyDefinition) =>
      inTransaction(async (client) => {
        const versionId = await insertVersion(client, {
          definition,
          registeredAt: '2026-11-29T12:00:00.000Z',
        });
        await insertEvent(client, {
          versionId,
          state: 'active',
          actor: 'account',
          at: '2026-11-29T12:00:00.000Z',
        });
        return versionId;
      });
    // Todavía en draft.
    expect(await failureCode(promote(promotionOf(frozen)))).toBe('23514');
    await insertEvent(ready(apiPool), {
      versionId: frozenId,
      state: 'reviewed',
      actor: 'system',
      at: '2026-11-29T11:00:00.000Z',
    });
    // Registrada antes de la revisión de la congelada.
    expect(
      await failureCode(
        inTransaction(async (client) => {
          const versionId = await insertVersion(client, {
            definition: promotionOf(frozen),
            registeredAt: '2026-11-29T10:30:00.000Z',
          });
          await insertEvent(client, {
            versionId,
            state: 'active',
            actor: 'account',
            at: '2026-11-29T12:00:00.000Z',
          });
        }),
      ),
    ).toBe('23514');
    // Con otra descripción u otra versión semántica.
    expect(
      await failureCode(promote({ ...promotionOf(frozen), description: 'Otra descripción.' })),
    ).toBe('23514');
    expect(await failureCode(promote({ ...promotionOf(frozen), semantic_version: '1.0.1' }))).toBe(
      '23514',
    );
    // Desde una versión que no existe.
    const missing = promotionOf(variant(frozen, { description: 'No registrada.' }));
    expect(await failureCode(promote(missing))).toBe('23503');
    // Desde una versión en shadow.
    const promotedId = await promote(promotionOf(frozen));
    const twice = {
      ...promotionOf(frozen),
      promoted_from: {
        version_id: promotedId,
        evaluation_id: '01934f3a-7b2c-7d4e-9a11-112233445567',
      },
    };
    expect(await failureCode(promote(twice))).toBe('23514');
  });

  it('los cambios de estado siguen ADR-0022 §10, con su autor, y retired es el último', async () => {
    const api = ready(apiPool);
    const frozen = variant(FROZEN.definition, { strategy_id: 'busqueda-ciclo-c5' });
    const frozenId = await registerDraft(frozen);
    const step = (versionId: string, state: string, actor: string, at: string) =>
      insertEvent(api, { versionId, state, actor, at });
    // De draft no se pasa a active ni a paused, y la revisión es del sistema.
    for (const [state, actor] of [
      ['active', 'account'],
      ['paused', 'account'],
      ['reviewed', 'research_engine'],
      ['reviewed', 'account'],
      ['draft', 'research_engine'],
      // La cuenta rechaza una versión en reviewed; una en draft solo la retira el sistema.
      ['retired', 'account'],
    ] as const) {
      expect(
        await failureCode(step(frozenId, state, actor, '2026-11-29T11:00:00.000Z')),
        `${state} ${actor}`,
      ).toBe('23514');
    }
    // Una hora anterior a la del evento anterior.
    expect(
      await failureCode(step(frozenId, 'reviewed', 'system', '2026-11-29T09:59:59.999Z')),
    ).toBe('23514');
    await step(frozenId, 'reviewed', 'system', '2026-11-29T11:00:00.000Z');
    const promotedId = await inTransaction(async (client) => {
      const id = await insertVersion(client, {
        definition: promotionOf(frozen),
        registeredAt: '2026-11-29T12:00:00.000Z',
      });
      // El primer estado de una versión en shadow es active, de la cuenta, y no antes del registro.
      expect(
        await failureCode(
          client.query('SAVEPOINT intento').then(() =>
            insertEvent(client, {
              versionId: id,
              state: 'active',
              actor: 'account',
              at: '2026-11-29T11:59:59.999Z',
            }),
          ),
        ),
      ).toBe('23514');
      await client.query('ROLLBACK TO SAVEPOINT intento');
      await insertEvent(client, {
        versionId: id,
        state: 'active',
        actor: 'account',
        at: '2026-11-29T12:00:00.000Z',
      });
      return id;
    });
    // La congelada en reviewed solo pasa a retired, por la cuenta.
    expect(await failureCode(step(frozenId, 'retired', 'system', '2026-11-29T13:00:00.000Z'))).toBe(
      '23514',
    );
    // La promovida: una pausa del sistema (la deriva), la reanudación solo de la cuenta.
    await step(promotedId, 'paused', 'system', '2026-11-29T13:00:00.000Z');
    expect(
      await failureCode(step(promotedId, 'active', 'system', '2026-11-29T14:00:00.000Z')),
    ).toBe('23514');
    await step(promotedId, 'active', 'account', '2026-11-29T14:00:00.000Z');
    // La cuenta reanuda una versión que detuvo el motor, que aquí sigue en active (ADR-0026 §4);
    // el sistema no.
    expect(
      await failureCode(step(promotedId, 'active', 'system', '2026-11-29T14:30:00.000Z')),
    ).toBe('23514');
    await step(promotedId, 'active', 'account', '2026-11-29T14:30:00.000Z');
    await step(promotedId, 'paused', 'account', '2026-11-29T15:00:00.000Z');
    expect(
      await failureCode(step(promotedId, 'reviewed', 'system', '2026-11-29T16:00:00.000Z')),
    ).toBe('23514');
    await step(promotedId, 'retired', 'account', '2026-11-29T16:00:00.000Z');
    for (const [state, actor] of [
      ['active', 'account'],
      ['paused', 'system'],
      ['retired', 'account'],
    ] as const) {
      expect(
        await failureCode(step(promotedId, state, actor, '2026-11-29T17:00:00.000Z')),
        `${state} ${actor}`,
      ).toBe('23514');
    }
    await step(frozenId, 'retired', 'account', '2026-11-29T17:00:00.000Z');
    expect(
      await failureCode(step(frozenId, 'retired', 'account', '2026-11-29T18:00:00.000Z')),
    ).toBe('23514');
    // Un estado, un autor o un motivo que no existen, y una versión de otra cuenta.
    for (const event of [
      { versionId: frozenId, state: 'shadow', actor: 'account', at: '2026-11-29T19:00:00.000Z' },
      { versionId: frozenId, state: 'retired', actor: 'operator', at: '2026-11-29T19:00:00.000Z' },
      {
        versionId: frozenId,
        state: 'retired',
        actor: 'account',
        at: '2026-11-29T19:00:00.000Z',
        reason: 'Con Mayúsculas',
      },
    ]) {
      expect(await failureCode(insertEvent(api, event)), JSON.stringify(event)).toBe('23514');
    }
    expect(
      await failureCode(
        insertEvent(api, {
          account: ACCOUNT_B,
          versionId: frozenId,
          state: 'retired',
          actor: 'account',
          at: '2026-11-29T19:00:00.000Z',
        }),
      ),
    ).toBe('23503');
    const detail = await readingRegistry(api).version(sessionOf(ACCOUNT_A), promotedId);
    expect(detail?.lifecycle.map((item) => `${item.state}:${item.actor}`)).toEqual([
      'retired:account',
      'paused:account',
      'active:account',
      'active:account',
      'paused:system',
      'active:account',
    ]);
    // Una entrada de auditoría de otra cuenta.
    const other = await inTransaction(async (client) => {
      const versionId = await insertVersion(client, {
        definition: variant(frozen, { semantic_version: '2.0.0' }),
      });
      await insertEvent(client, {
        versionId,
        state: 'draft',
        actor: 'research_engine',
        at: '2026-11-29T10:00:00.000Z',
      });
      return versionId;
    });
    expect(
      await failureCode(
        insertEvent(api, {
          versionId: other,
          state: 'retired',
          actor: 'system',
          at: '2026-11-29T11:00:00.000Z',
          auditAccount: ACCOUNT_B,
        }),
      ),
    ).toBe('23503');
    // Con REPEATABLE READ o SERIALIZABLE, la base no deja escribir.
    for (const level of ['REPEATABLE READ', 'SERIALIZABLE']) {
      const client = await api.connect();
      try {
        await client.query(`BEGIN ISOLATION LEVEL ${level}`);
        expect(
          await failureCode(
            insertEvent(client, {
              versionId: other,
              state: 'retired',
              actor: 'system',
              at: '2026-11-29T11:00:00.000Z',
            }),
          ),
          level,
        ).toBe('25000');
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    }
    await step(other, 'retired', 'system', '2026-11-29T11:00:00.000Z');
  });

  it('las lecturas se cortan en su tope, con truncated, y van de la más nueva a la más vieja', async () => {
    // Una cuenta nueva, para contar solo sus versiones.
    const account = '01934f3a-7b2c-7d4e-8f60-0a1b2c3d4e61';
    await ready(admin).query(
      `INSERT INTO buoh_api.accounts (account_id, username, created_at_utc)
       VALUES ($1, 'cuenta-c', '2026-11-29T09:00:00.000Z')`,
      [account],
    );
    const base = { ...FROZEN.definition, responsible: account };
    const ids: string[] = [];
    for (let index = 0; index <= STRATEGY_VERSIONS_MAX; index += 1) {
      ids.push(
        await inTransaction(async (client) => {
          const definition = variant(base, { semantic_version: `1.${String(index)}.0` });
          const versionId = await insertVersion(client, { definition });
          await insertEvent(client, {
            account,
            versionId,
            state: 'draft',
            actor: 'research_engine',
            at: '2026-11-29T10:00:00.000Z',
          });
          return versionId;
        }),
      );
    }
    const registry = readingRegistry(ready(apiPool));
    const list = await registry.list(sessionOf(account));
    expect(list.truncated).toBe(true);
    expect(list.versions.map((item) => item.version_id)).toEqual(ids.slice(1).reverse());
    expect(strategyVersionsSchema.safeParse(list).success).toBe(true);

    // Una versión en shadow con más eventos que el tope.
    const frozenId = ids[0] ?? '';
    await insertEvent(ready(apiPool), {
      account,
      versionId: frozenId,
      state: 'reviewed',
      actor: 'system',
      at: '2026-11-29T11:00:00.000Z',
    });
    const frozen = variant(base, { semantic_version: '1.0.0' });
    const promotedId = await inTransaction(async (client) => {
      const id = await insertVersion(client, {
        definition: promotionOf(frozen),
        registeredAt: '2026-11-29T12:00:00.000Z',
      });
      await insertEvent(client, {
        account,
        versionId: id,
        state: 'active',
        actor: 'account',
        at: '2026-11-29T12:00:00.000Z',
      });
      return id;
    });
    for (let index = 0; index < STRATEGY_LIFECYCLE_EVENTS_MAX; index += 1) {
      await insertEvent(ready(apiPool), {
        account,
        versionId: promotedId,
        state: index % 2 === 0 ? 'paused' : 'active',
        actor: 'account',
        at: `2026-11-30T${String(Math.floor(index / 60)).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}:00.000Z`,
      });
    }
    const detail = await registry.version(sessionOf(account), promotedId);
    expect(detail?.truncated).toBe(true);
    expect(detail?.lifecycle).toHaveLength(STRATEGY_LIFECYCLE_EVENTS_MAX);
    expect(detail?.lifecycle[0]?.recorded_at_utc).toBe('2026-11-30T03:19:00.000Z');
    expect(detail?.lifecycle.at(-1)?.state).toBe('paused');
    expect(detail === null ? false : strategyVersionSchema.safeParse(detail).success).toBe(true);
  });
});
