import {
  SHADOW_ENGINE_VERSION,
  SIGNALS_ENGINE_EVENTS_MAX,
  SIGNALS_MAX,
  STRATEGY_ENGINE_LOG_MAX,
  shadowDecisionSchema,
  shadowEngineStatusSchema,
  shadowInputSchema,
  shadowPositionSchema,
  signalEventSchema,
  tradingSessionSchema,
  type ShadowChainRow,
  type ShadowEngineStatus,
  type ShadowRegistryEntry,
  type ShadowResults,
  type SignalEvent,
  type Signals,
  type SignalsEngine,
  type SignalsEngineEvents,
  type StrategyEngineLog,
  type StrategyShadowReport,
} from '@buoh/contracts';
import type { Pool } from 'pg';

import type { Queryable } from '../accounts/store.js';
import type { DriftRow } from '../research/drift.js';
import {
  SHADOW_REPORT_ROWS_PREDICATE,
  shadowCutoffMs,
  shadowDriftOf,
  shadowReportRowOf,
  shadowResultsOf,
  type ShadowReportRow,
  type StoredDrift,
} from './shadow-report.js';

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
  /**
   * Lo que mira la prueba diaria de la deriva de una versión hasta `cutoffUtc` (PR 7b de ADR-0026
   * §13), o `null` mientras su cadena no tenga una fila desde ese instante: los instantes de la
   * cadena no bajan y cada fila se escribe después de las anteriores, así que con una así ya están
   * todas las de antes, y sin ella el motor todavía no pasó el corte, o está parado.
   */
  driftSample(versionId: string, cutoffUtc: string): Promise<DriftSample | null>;
  /**
   * Lo que liquidó en `shadow` una versión de la cuenta y su deriva, o `null` si la cuenta no la
   * tiene en `shadow` (`GET /api/v1/estrategias/{id}/shadow`; PR 7c de ADR-0026 §13).
   */
  shadowReport(accountId: string, versionId: string): Promise<StrategyShadowReport | null>;
}

/** Lo que el motor registró de una versión antes de un corte, para su prueba diaria de la deriva. */
export interface DriftSample {
  /**
   * El instante de su activación, la primera fila de su cadena; el corte si el motor la activó en él
   * o después, y entonces la muestra está vacía.
   */
  readonly activationMs: number;
  /** Sus horarios, sus `detener` y `reanudar` y las faltas del motor, en el orden de su cadena. */
  readonly rows: readonly DriftRow[];
  /** Cada posición liquidada antes del corte, en el orden de su `liquidar`. */
  readonly trades: readonly { readonly settled_ms: number; readonly cents: number }[];
}

/**
 * Las filas de la cadena que mira la deriva, con el predicado de la consulta: la activación, las
 * faltas del motor, cada `detener` y `reanudar`, y cada horario de los lotes, que trae su registro.
 */
const DRIFT_ROWS_PREDICATE = `((row_jcs::jsonb ->> 'input') IN ('activation', 'engine_unavailable')
     OR (row_jcs::jsonb ->> 'decision') IN ('detener', 'reanudar')
     OR (record_jcs IS NOT NULL AND (row_jcs::jsonb #>> '{record,record_class}') = 'trading_session'))`;

/** Una fila de la cadena como la mira la deriva, o `null` si no cuenta. */
export function driftRowOf(row: ShadowChainRow, recordJcs: string | null): DriftRow | null {
  const instant = Date.parse(row.instant_utc);
  if ('input' in row) {
    if (row.input === 'engine_unavailable') {
      return {
        kind: 'unavailable',
        from_ms: Date.parse(row.unavailable_from_utc),
        to_ms: Date.parse(row.unavailable_until_utc),
      };
    }
    if (row.input === 'batch_record' && row.record.record_class === 'trading_session') {
      if (recordJcs === null) {
        throw new TypeError('Un horario de la cadena no tiene su registro.');
      }
      const session = tradingSessionSchema.parse(JSON.parse(recordJcs) as unknown);
      return {
        kind: 'schedule',
        instant_ms: instant,
        date: session.trading_date,
        intervals: session.intervals.map(
          (interval) =>
            [Date.parse(interval.opens_at_utc), Date.parse(interval.closes_at_utc)] as [
              number,
              number,
            ],
        ),
      };
    }
    return null;
  }
  if (row.decision === 'detener') {
    return { kind: 'stop', instant_ms: instant };
  }
  if (row.decision === 'reanudar') {
    return { kind: 'resume', instant_ms: instant };
  }
  return null;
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

  const driftSample = async (versionId: string, cutoffUtc: string): Promise<DriftSample | null> =>
    unlessNotCreated(async () => {
      const { rows: last } = await deps.reader.query<{ instant: string }>(
        `SELECT row_jcs::jsonb ->> 'instant_utc' AS instant FROM ${SIGNALS_SCHEMA}.chain_rows
          WHERE strategy_version_id = $1 ORDER BY chain_number DESC LIMIT 1`,
        [versionId],
      );
      const lastInstant = last[0]?.instant;
      if (lastInstant === undefined || lastInstant < cutoffUtc) {
        return null;
      }
      // La fila 0 de la cadena es su activación (`packages/contracts/src/shadow.ts`). Si el motor la
      // activó en el corte o después, como tras una aprobación en los últimos segundos del día, no
      // decidió nada antes: la muestra está vacía.
      const { rows: first } = await deps.reader.query<{ input: string | null; instant: string }>(
        `SELECT row_jcs::jsonb ->> 'input' AS input, row_jcs::jsonb ->> 'instant_utc' AS instant
           FROM ${SIGNALS_SCHEMA}.chain_rows WHERE strategy_version_id = $1 AND chain_number = 0`,
        [versionId],
      );
      const start = first[0];
      if (start?.input !== 'activation') {
        throw new TypeError('La cadena de la versión no empieza en su activación.');
      }
      if (start.instant >= cutoffUtc) {
        return { activationMs: Date.parse(cutoffUtc), rows: [], trades: [] };
      }
      const { rows: chain } = await deps.reader.query<{
        row_jcs: string;
        record_jcs: string | null;
      }>(
        `SELECT row_jcs, record_jcs FROM ${SIGNALS_SCHEMA}.chain_rows
          WHERE strategy_version_id = $1 AND (row_jcs::jsonb ->> 'instant_utc') < $2
            AND ${DRIFT_ROWS_PREDICATE}
          ORDER BY chain_number`,
        [versionId, cutoffUtc],
      );
      let activationMs: number | null = null;
      const rows: DriftRow[] = [];
      for (const item of chain) {
        const row = parseChainRow(item.row_jcs);
        if ('input' in row && row.input === 'activation') {
          activationMs ??= Date.parse(row.instant_utc);
          continue;
        }
        const drift = driftRowOf(row, item.record_jcs);
        if (drift !== null) {
          rows.push(drift);
        }
      }
      if (activationMs === null) {
        throw new TypeError('La cadena de la versión no tiene su activación antes del corte.');
      }
      const { rows: positions } = await deps.reader.query<{
        position_jcs: string;
        settled_at: string;
      }>(
        `SELECT p.position_jcs, c.row_jcs::jsonb ->> 'instant_utc' AS settled_at
           FROM ${SIGNALS_SCHEMA}.positions p
           JOIN ${SIGNALS_SCHEMA}.chain_rows c
             ON c.strategy_version_id = p.strategy_version_id AND c.chain_number = p.chain_number
          WHERE p.strategy_version_id = $1 AND (c.row_jcs::jsonb ->> 'instant_utc') < $2
          ORDER BY p.chain_number`,
        [versionId, cutoffUtc],
      );
      return {
        activationMs,
        rows,
        trades: positions.map((item) => ({
          settled_ms: Date.parse(item.settled_at),
          cents: shadowPositionSchema.parse(JSON.parse(item.position_jcs) as unknown).result_cents,
        })),
      };
    });

  /**
   * La cadena de una versión para su informe (PR 7c de ADR-0026 §13): el instante de su última fila
   * y lo que liquidó desde su activación hasta las 00:00 UTC del día de esa fila, el corte de la
   * deriva. Los instantes de la cadena no bajan y cada fila se escribe después de las anteriores, así
   * que hasta el corte ya están todas, también las de las posiciones, que van con su `liquidar`; la
   * lectura no pasa de esa fila, aunque el motor escriba otras mientras tanto.
   */
  const shadowChain = async (
    versionId: string,
  ): Promise<{ readonly lastRowUtc: string | null; readonly results: ShadowResults | null }> => {
    const read = await unlessNotCreated(async () => {
      const { rows: last } = await deps.reader.query<{ chain_number: string; instant: string }>(
        `SELECT chain_number, row_jcs::jsonb ->> 'instant_utc' AS instant
           FROM ${SIGNALS_SCHEMA}.chain_rows
          WHERE strategy_version_id = $1 ORDER BY chain_number DESC LIMIT 1`,
        [versionId],
      );
      const lastRow = last[0];
      if (lastRow === undefined) {
        return { lastRowUtc: null, results: null };
      }
      // La fila 0 de la cadena es su activación (`packages/contracts/src/shadow.ts`), con la
      // ejecución de su arranque.
      const { rows: first } = await deps.reader.query<{ row_jcs: string }>(
        `SELECT row_jcs FROM ${SIGNALS_SCHEMA}.chain_rows
          WHERE strategy_version_id = $1 AND chain_number = 0`,
        [versionId],
      );
      const start = first[0] === undefined ? null : parseChainRow(first[0].row_jcs);
      if (start === null || !('input' in start) || start.input !== 'activation') {
        throw new TypeError('La cadena de la versión no empieza en su activación.');
      }
      const fromMs = Date.parse(start.instant_utc);
      const toMs = shadowCutoffMs(Date.parse(lastRow.instant));
      if (!(toMs > fromMs)) {
        return { lastRowUtc: lastRow.instant, results: null };
      }
      const cutoff = new Date(toMs).toISOString();
      const { rows: chain } = await deps.reader.query<{
        row_jcs: string;
        record_jcs: string | null;
      }>(
        `SELECT row_jcs, record_jcs FROM ${SIGNALS_SCHEMA}.chain_rows
          WHERE strategy_version_id = $1 AND chain_number <= $2
            AND (row_jcs::jsonb ->> 'instant_utc') < $3
            AND ${SHADOW_REPORT_ROWS_PREDICATE}
          ORDER BY chain_number`,
        [versionId, lastRow.chain_number, cutoff],
      );
      const rows: ShadowReportRow[] = [];
      for (const item of chain) {
        const row = shadowReportRowOf(parseChainRow(item.row_jcs), item.record_jcs);
        if (row !== null) {
          rows.push(row);
        }
      }
      const { rows: positions } = await deps.reader.query<{
        position_jcs: string;
        settled_at: string;
      }>(
        `SELECT p.position_jcs, c.row_jcs::jsonb ->> 'instant_utc' AS settled_at
           FROM ${SIGNALS_SCHEMA}.positions p
           JOIN ${SIGNALS_SCHEMA}.chain_rows c
             ON c.strategy_version_id = p.strategy_version_id AND c.chain_number = p.chain_number
          WHERE p.strategy_version_id = $1 AND p.chain_number <= $2
            AND (c.row_jcs::jsonb ->> 'instant_utc') < $3
          ORDER BY p.chain_number`,
        [versionId, lastRow.chain_number, cutoff],
      );
      return {
        lastRowUtc: lastRow.instant,
        results: shadowResultsOf({
          fromMs,
          toMs,
          execution: start.start.execution,
          rows,
          positions: positions.map((item) => ({
            position: shadowPositionSchema.parse(JSON.parse(item.position_jcs) as unknown),
            settledMs: Date.parse(item.settled_at),
          })),
        }),
      };
    });
    return read ?? { lastRowUtc: null, results: null };
  };

  /** Lo que guardó la cola de la deriva de una versión (`0013_deriva.sql`), con el pool de la API. */
  const storedDrift = async (accountId: string, versionId: string): Promise<StoredDrift> => {
    const { rows: bases } = await deps.pool.query<NonNullable<StoredDrift['basis']>>(
      `SELECT outcome, code, basis_jcs, computed_at_utc FROM buoh_api.strategy_drift_bases
        WHERE account_id = $1 AND version_id = $2`,
      [accountId, versionId],
    );
    // La última prueba y los conteos van en una sola consulta, que ve una sola foto de la base: con
    // dos, la cola podría guardar una prueba entre ellas, y la respuesta no cumpliría su esquema.
    type Latest = NonNullable<StoredDrift['latest']>;
    const { rows } = await deps.pool.query<{
      tests: number;
      pauses: number;
      test_date: string | null;
      outcome: Latest['outcome'] | null;
      reason: Latest['reason'];
      code: Latest['code'];
      statistics_jcs: string | null;
      completed_at_utc: string | null;
    }>(
      `SELECT c.tests, c.pauses, l.test_date, l.outcome, l.reason, l.code, l.statistics_jcs,
              l.completed_at_utc
         FROM (SELECT (SELECT count(*)::int FROM buoh_api.strategy_drift_tests
                        WHERE account_id = $1 AND version_id = $2) AS tests,
                      (SELECT count(*)::int FROM buoh_api.strategy_lifecycle_events
                        WHERE account_id = $1 AND version_id = $2
                          AND state = 'paused' AND actor = 'system' AND reason = 'drift') AS pauses) c
         LEFT JOIN LATERAL (SELECT test_date, outcome, reason, code, statistics_jcs, completed_at_utc
                              FROM buoh_api.strategy_drift_tests
                             WHERE account_id = $1 AND version_id = $2
                             ORDER BY test_date DESC LIMIT 1) l ON true`,
      [accountId, versionId],
    );
    const row = rows[0];
    // Sus columnas no son NULL en la tabla: sin ellas, no hay ninguna prueba.
    const latest: Latest | null =
      row?.test_date == null || row.outcome === null || row.completed_at_utc === null
        ? null
        : {
            test_date: row.test_date,
            outcome: row.outcome,
            reason: row.reason,
            code: row.code,
            statistics_jcs: row.statistics_jcs,
            completed_at_utc: row.completed_at_utc,
          };
    return {
      basis: bases[0] ?? null,
      latest,
      tests: row?.tests ?? 0,
      driftPauses: row?.pauses ?? 0,
    };
  };

  return {
    latestStatus,
    driftSample,
    shadowReport: async (accountId, versionId) => {
      const { rows: owned } = await deps.pool.query<{ execution_mode: string }>(
        `SELECT execution_mode FROM buoh_api.strategy_versions
          WHERE account_id = $1 AND version_id = $2`,
        [accountId, versionId],
      );
      if (owned[0]?.execution_mode !== 'shadow') {
        return null;
      }
      const drift = shadowDriftOf(await storedDrift(accountId, versionId));
      const chain = await shadowChain(versionId);
      return {
        version_id: versionId,
        read_at_utc: readAt(),
        engine_version: SHADOW_ENGINE_VERSION,
        last_row_utc: chain.lastRowUtc,
        results: chain.results,
        drift,
      };
    },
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
