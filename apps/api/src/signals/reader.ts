import {
  SIGNALS_ENGINE_EVENTS_MAX,
  SIGNALS_MAX,
  STRATEGY_ENGINE_LOG_MAX,
  shadowDecisionSchema,
  shadowEngineStatusSchema,
  shadowInputSchema,
  signalEventSchema,
  type ShadowChainRow,
  type ShadowEngineStatus,
  type ShadowRegistryEntry,
  type SignalEvent,
  type Signals,
  type SignalsEngine,
  type SignalsEngineEvents,
  type StrategyEngineLog,
} from '@buoh/contracts';
import type { Pool } from 'pg';

import type { Queryable } from '../accounts/store.js';

/**
 * Las lecturas del motor de señales (ADR-0026 §4 y §6; PR 5 de su §13): su último estado, las
 * señales, el registro de una versión y sus eventos para la Auditoría, de las tablas append-only de
 * `buoh_senales`, con el pool de `buoh_api_lectura`, que es miembro de `buoh_lectura` y tiene `SELECT`
 * en ellas (ADR-0026 §10). Qué versiones son de la cuenta lo dice el registro de estrategias, con el
 * pool de la API: no hay lectura sin cuenta (ADR-0019 §4). Una fila guardada que no cumple su contrato
 * lanza, así que la ruta responde `internal`, nunca una lista a medias. Antes de que `buoh-operaciones`
 * cree el esquema, el motor todavía no escribió nada: las lecturas dan su estado vacío.
 */

/** El esquema del motor (`SIGNALS_SCHEMA` de `@buoh/market-data-worker`). */
const SIGNALS_SCHEMA = 'buoh_senales';

/** `undefined_table` y `invalid_schema_name`: el esquema o sus tablas todavía no existen. */
const NOT_CREATED = new Set(['42P01', '3F000']);

/** Lo que da una consulta, o `null` si el esquema del motor todavía no existe. */
async function unlessNotCreated<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code === 'string' && NOT_CREATED.has(code)) {
      return null;
    }
    throw error;
  }
}

/**
 * Las clases de fila de la Auditoría (`SIGNALS_ENGINE_EVENT_KINDS`), con el mismo predicado que el
 * índice parcial `chain_rows_engine_events` (migración `0002_indices_de_la_api.sql`), para que
 * PostgreSQL lo use.
 */
export const ENGINE_EVENTS_PREDICATE = `((row_jcs::jsonb ->> 'input') IN ('activation', 'engine_unavailable', 'integrity', 'retirement')
     OR (row_jcs::jsonb ->> 'decision') IN ('detener', 'reanudar'))`;

/** Las entradas que el registro no muestra: el paso del tiempo y los registros de los lotes. */
const LOG_PREDICATE = `COALESCE(row_jcs::jsonb ->> 'input', '') NOT IN ('time', 'batch_record')`;

/** Una fila de la cadena, comprobada con su contrato. */
export function parseChainRow(jcs: string): ShadowChainRow {
  const value: unknown = JSON.parse(jcs);
  if (typeof value === 'object' && value !== null && 'input' in value) {
    return shadowInputSchema.parse(value);
  }
  return shadowDecisionSchema.parse(value);
}

/**
 * Lo que muestra la web de una fila de la cadena (`ShadowRegistryEntry`), o `null` en el paso del
 * tiempo y en un registro de los lotes, que no salen.
 */
export function registryEntryOf(row: ShadowChainRow): ShadowRegistryEntry | null {
  const common = {
    strategy_version_id: row.strategy_version_id,
    chain_number: row.chain_number,
    row_sha256: row.row_sha256,
    instant_utc: row.instant_utc,
  };
  if ('input' in row) {
    switch (row.input) {
      case 'time':
      case 'batch_record':
        return null;
      case 'activation':
        return {
          ...common,
          kind: 'activation',
          lifecycle_event_id: row.lifecycle_event_id,
          indicators_from_utc: row.start.indicators_from_utc,
        };
      case 'pause':
        return {
          ...common,
          kind: 'pause',
          lifecycle_event_id: row.lifecycle_event_id,
          cause: row.cause,
        };
      case 'resume':
        return { ...common, kind: 'resume', lifecycle_event_id: row.lifecycle_event_id };
      case 'retirement':
        return { ...common, kind: 'retirement', lifecycle_event_id: row.lifecycle_event_id };
      case 'integrity':
        return { ...common, kind: 'integrity', cause: row.cause, failed_check: row.failed_check };
      case 'engine_unavailable':
        return {
          ...common,
          kind: 'engine_unavailable',
          unavailable_from_utc: row.unavailable_from_utc,
          unavailable_until_utc: row.unavailable_until_utc,
        };
    }
  }
  switch (row.decision) {
    case 'entrar':
      return {
        ...common,
        kind: 'entrar',
        purchase_utc: row.purchase_utc,
        signal_expires_utc: row.signal_expires_utc,
      };
    case 'salir':
      return { ...common, kind: 'salir', position_number: row.position_number };
    case 'liquidar':
      return {
        ...common,
        kind: 'liquidar',
        cause: row.cause,
        position_number: row.position_number,
        result_cents: row.result_cents,
      };
    case 'omitir':
      return {
        ...common,
        kind: 'omitir',
        cause: row.cause,
        omitted: row.omitted,
        count: row.count,
        last_instant_utc: row.last_instant_utc,
      };
    case 'detener':
      return { ...common, kind: 'detener', cause: row.cause };
    case 'reanudar':
      return { ...common, kind: 'reanudar', cause: row.cause };
  }
}

interface OrderKey {
  readonly instant: string;
  readonly version: string;
  readonly chain: number;
}

/**
 * El orden de las señales y de los eventos: del más nuevo al más viejo por su instante, a igual
 * instante por la versión y, en una versión, por su número en la cadena, de mayor a menor.
 */
export function newestFirst(left: OrderKey, right: OrderKey): number {
  if (left.instant !== right.instant) {
    return left.instant < right.instant ? 1 : -1;
  }
  if (left.version !== right.version) {
    return left.version < right.version ? -1 : 1;
  }
  return right.chain - left.chain;
}

/**
 * Las más nuevas de varias listas, cada una ya de la más nueva a la más vieja de su versión y con
 * una de más de las que caben: las `max` primeras en el orden de `newestFirst`, y si quedó otra
 * fuera.
 */
export function mergeNewest<T>(
  items: readonly T[],
  key: (item: T) => OrderKey,
  max: number,
): { readonly items: readonly T[]; readonly truncated: boolean } {
  const sorted = items.toSorted((left, right) => newestFirst(key(left), key(right)));
  return { items: sorted.slice(0, max), truncated: sorted.length > max };
}

/**
 * El estado del motor con solo las versiones de la cuenta. El retraso del minuto suma las decisiones
 * de todas las versiones: si el motor sigue también las de otra cuenta, va en `null`, para que una
 * cuenta no vea cuántas decisiones tomaron las versiones de otra. Las secuencias son las de la
 * captura en vivo que lee el motor, que no son de ninguna cuenta.
 */
export function statusForAccount(
  status: ShadowEngineStatus,
  versions: ReadonlySet<string>,
): ShadowEngineStatus {
  const own = status.versions.filter((version) => versions.has(version.strategy_version_id));
  return {
    ...status,
    delay_ms: own.length === status.versions.length ? status.delay_ms : null,
    versions: own,
  };
}

export interface SignalsReader {
  /** El último estado del motor con las versiones de la cuenta (`GET /api/v1/senales/motor`). */
  engine(accountId: string): Promise<SignalsEngine>;
  /** Las señales de las versiones de la cuenta (`GET /api/v1/senales`). */
  signals(accountId: string): Promise<Signals>;
  /** Los eventos del motor de las versiones de la cuenta (`GET /api/v1/senales/eventos`). */
  events(accountId: string): Promise<SignalsEngineEvents>;
  /**
   * El registro del motor de una versión de la cuenta, o `null` si la cuenta no la tiene
   * (`GET /api/v1/estrategias/{id}/registro`).
   */
  log(accountId: string, versionId: string): Promise<StrategyEngineLog | null>;
  /** El último estado del motor, con todas sus versiones, o `null` sin ninguno. */
  latestStatus(): Promise<ShadowEngineStatus | null>;
  /**
   * Cuándo escribió el motor, con su reloj, el último incidente de integridad de una versión (su
   * fila `integrity` con `integrity_incident`), o `null` si no tiene ninguno: al reanudar, un estado
   * del servicio de un minuto anterior no lo vio (`actions.ts`).
   */
  latestIntegrityIncidentAt(versionId: string): Promise<string | null>;
}

export interface SignalsReaderDeps {
  /** El pool de la API, para el registro de estrategias. */
  readonly pool: Queryable;
  /** El pool de `buoh_api_lectura`, para `buoh_senales`. */
  readonly reader: Pick<Pool, 'query'>;
  readonly clock: () => number;
}

/** Las versiones en `shadow` de la cuenta: las únicas que sigue el motor. */
async function shadowVersionIds(pool: Queryable, accountId: string): Promise<string[]> {
  const { rows } = await pool.query<{ version_id: string }>(
    `SELECT version_id FROM buoh_api.strategy_versions
      WHERE account_id = $1 AND execution_mode = 'shadow'
      ORDER BY version_id`,
    [accountId],
  );
  return rows.map((row) => row.version_id);
}

export function createSignalsReader(deps: SignalsReaderDeps): SignalsReader {
  const readAt = (): string => new Date(deps.clock()).toISOString();

  const latestStatus = async (): Promise<ShadowEngineStatus | null> => {
    const rows = await unlessNotCreated(async () => {
      const result = await deps.reader.query<{ status_jcs: string }>(
        `SELECT status_jcs FROM ${SIGNALS_SCHEMA}.engine_status ORDER BY write_order DESC LIMIT 1`,
      );
      return result.rows;
    });
    const row = rows?.[0];
    return row === undefined
      ? null
      : shadowEngineStatusSchema.parse(JSON.parse(row.status_jcs) as unknown);
  };

  /** Las filas de cada versión, de la más nueva a la más vieja, como mucho `limit` por versión. */
  const chainRowsOf = async (
    ids: readonly string[],
    predicate: string,
    limit: number,
  ): Promise<string[]> => {
    if (ids.length === 0) {
      return [];
    }
    const rows = await unlessNotCreated(async () => {
      const result = await deps.reader.query<{ row_jcs: string }>(
        `SELECT c.row_jcs FROM unnest($1::text[]) AS v (id)
           CROSS JOIN LATERAL (
             SELECT row_jcs FROM ${SIGNALS_SCHEMA}.chain_rows
              WHERE strategy_version_id = v.id AND ${predicate}
              ORDER BY chain_number DESC LIMIT $2
           ) c`,
        [ids, limit],
      );
      return result.rows;
    });
    return (rows ?? []).map((row) => row.row_jcs);
  };

  const entryOf = (jcs: string): ShadowRegistryEntry => {
    const entry = registryEntryOf(parseChainRow(jcs));
    if (entry === null) {
      throw new TypeError('La consulta dio una fila que el registro no muestra.');
    }
    return entry;
  };
  const entryKey = (entry: ShadowRegistryEntry): OrderKey => ({
    instant: entry.instant_utc,
    version: entry.strategy_version_id,
    chain: entry.chain_number,
  });

  return {
    latestStatus,
    latestIntegrityIncidentAt: async (versionId) => {
      const rows = await unlessNotCreated(async () => {
        const result = await deps.reader.query<{ written_at_utc: string }>(
          `SELECT written_at_utc FROM ${SIGNALS_SCHEMA}.chain_rows
            WHERE strategy_version_id = $1 AND ${ENGINE_EVENTS_PREDICATE}
              AND (row_jcs::jsonb ->> 'input') = 'integrity'
              AND (row_jcs::jsonb ->> 'cause') = 'integrity_incident'
            ORDER BY chain_number DESC LIMIT 1`,
          [versionId],
        );
        return result.rows;
      });
      return rows?.[0]?.written_at_utc ?? null;
    },
    engine: async (accountId) => {
      const ids = new Set(await shadowVersionIds(deps.pool, accountId));
      const status = await latestStatus();
      return {
        read_at_utc: readAt(),
        status: status === null ? null : statusForAccount(status, ids),
      };
    },
    signals: async (accountId) => {
      const ids = await shadowVersionIds(deps.pool, accountId);
      const rows =
        ids.length === 0
          ? []
          : ((await unlessNotCreated(async () => {
              const result = await deps.reader.query<{ signal_jcs: string }>(
                `SELECT s.signal_jcs FROM unnest($1::text[]) AS v (id)
                   CROSS JOIN LATERAL (
                     SELECT signal_jcs FROM ${SIGNALS_SCHEMA}.signal_events
                      WHERE strategy_version_id = v.id
                      ORDER BY chain_number DESC LIMIT $2
                   ) s`,
                [ids, SIGNALS_MAX + 1],
              );
              return result.rows;
            })) ?? []);
      const signals: SignalEvent[] = rows.map((row) =>
        signalEventSchema.parse(JSON.parse(row.signal_jcs) as unknown),
      );
      const merged = mergeNewest(
        signals,
        (signal) => ({
          instant: signal.instant_utc,
          version: signal.strategy.version_id,
          chain: signal.decision.chain_number,
        }),
        SIGNALS_MAX,
      );
      return { read_at_utc: readAt(), signals: [...merged.items], truncated: merged.truncated };
    },
    events: async (accountId) => {
      const ids = await shadowVersionIds(deps.pool, accountId);
      const rows = await chainRowsOf(ids, ENGINE_EVENTS_PREDICATE, SIGNALS_ENGINE_EVENTS_MAX + 1);
      const merged = mergeNewest(rows.map(entryOf), entryKey, SIGNALS_ENGINE_EVENTS_MAX);
      return { events: [...merged.items], truncated: merged.truncated };
    },
    log: async (accountId, versionId) => {
      const { rows: owned } = await deps.pool.query<{ version_id: string }>(
        `SELECT version_id FROM buoh_api.strategy_versions
          WHERE account_id = $1 AND version_id = $2`,
        [accountId, versionId],
      );
      if (owned.length === 0) {
        return null;
      }
      const rows = (await chainRowsOf([versionId], LOG_PREDICATE, STRATEGY_ENGINE_LOG_MAX + 1)).map(
        entryOf,
      );
      return {
        version_id: versionId,
        read_at_utc: readAt(),
        rows: rows.slice(0, STRATEGY_ENGINE_LOG_MAX),
        truncated: rows.length > STRATEGY_ENGINE_LOG_MAX,
      };
    },
  };
}
