import {
  BACKTEST_RESULT_MAX_BYTES,
  backtestResultSchema,
  backtestSpecSchema,
  canonicalJson,
  isNoteHour,
  LABORATORY_BACKTESTS_PAGE_SIZE,
  laboratoryBacktestsPageCount,
  LABORATORY_REPORTS_MAX,
  LABORATORY_SEARCHES_MAX,
  RESEARCH_DOCUMENT_MAX_BYTES,
  researchEngineNoteSchema,
  researchEngineStatusSchema,
  researchWeeklyReportSchema,
  sha256Hex,
  strategyDefinitionSchema,
  type BacktestResult,
  type BacktestSpec,
  type DeploymentEnvironment,
  type LaboratoryBacktest,
  type LaboratoryBacktestEntry,
  type LaboratoryConfirmationBacktests,
  type LaboratorySearchBacktests,
  type LaboratorySearchConfirmation,
  type LaboratoryEngine,
  type LaboratoryReport,
  type LaboratoryReports,
  type LaboratorySearch,
  type LaboratorySearches,
  type LaboratorySearchFinalists,
  type ResearchConfirmationSpec,
  type ResearchConfirmationSummary,
  type ResearchEngineNote,
  type ResearchEngineStatus,
  type ResearchSearchSpec,
  type ResearchSearchSummary,
  type ResearchWeeklyReport,
  type StrategyDefinition,
} from '@buoh/contracts';
import {
  failureReason,
  ObjectReadError,
  type ListedObject,
} from '@buoh/market-data-worker/lectura';
import type { Pool } from 'pg';
import type { ZodType } from 'zod';

import type { AuthenticatedSession } from '../accounts/sessions.js';
import { ApiRequestError, NOT_READY_FAILURE, StorageUnavailableError } from '../errors.js';
import { errorName, type ApiLog } from '../log.js';
import { findResearchConfirmationSummary, findSearchConfirmation } from './confirmation-store.js';
import { laboratoryDatasetsOf } from './datasets.js';
import { readResearchDatasets } from './datasets-reader.js';
import { createLaboratoryFinalistsReader, LABORATORY_FINALIST_BACKTESTS_MAX } from './finalists.js';
import {
  findResearchSearch,
  findResearchSearchSummary,
  findResearchBacktest,
  hasResearchCredential,
  pageResearchSearchBacktests,
  listResearchSearches,
  listResearchSearchValidations,
  type ResearchBacktestRow,
} from './store.js';
import { researchListKey, type ResearchObjects } from './summaries.js';

/**
 * Las lecturas de la sección Laboratorio sobre el motor (ADR-0023 §10; PR 6a de su §14): el último
 * estado y los informes semanales, de `buoh-investigacion` con el token `api-investigacion`, y las
 * búsquedas y sus resúmenes, de las tablas de la investigación con el pool de la API. Cada función
 * recibe la cuenta de la sesión (ADR-0019 §4): las búsquedas son de su credencial del motor, y el
 * estado y los informes, del único motor del despliegue, solo los ve una cuenta que tuvo esa
 * credencial. Lo que escribe el VPS es un dato no confiable (ADR-0023 §5): cada objeto se lee con su
 * techo de 1 MiB y vale solo si su nombre es el SHA-256 de sus bytes, sus bytes son el JCS de su
 * documento y el documento cumple su contrato; si no, la respuesta lo dice con `null`, sin el objeto.
 *
 * Desde el PR 2 de ADR-0027 §9, lo más nuevo del motor es su nota de cada minuto, de
 * `estado/notas/<hora>/`, o el estado de cada hora si es más nuevo que una nota de más de 5 minutos,
 * con la última lectura guardada 20 segundos en memoria. Desde su PR 2b, también los datos que puede
 * usar el motor (ADR-0027 §1, punto 10), de `buoh_datasets` con el pool de `buoh_api_lectura`, con
 * la última lectura guardada 5 minutos.
 *
 * Desde el PR 6a de ADR-0024 §12, también las repeticiones de las finalistas de la cuenta, de
 * `research_backtests`, y, de una, su `BacktestSpec` y su `BacktestResult` de `permanente/`, que la
 * API ya comprobó al registrarla y vuelve a comprobar igual al leerlos.
 *
 * Desde el PR 5b de ADR-0027 §9, también las 5 finalistas de cada búsqueda con menor caída
 * (`finalists.ts`), con sus definiciones de `permanente/estrategias/`.
 */

/** Los estados del motor, aparte del resto de `estado/` (PR 6a de ADR-0023 §14). */
export const LABORATORY_STATUS_PREFIX = 'estado/estados/';
/** Los informes semanales, aparte del resto de `permanente/` (PR 6a de ADR-0023 §14). */
export const LABORATORY_REPORT_PREFIX = 'permanente/informes/';
/**
 * El tope de objetos que se listan de cada prefijo. Los estados vencen a los 8 días, unos 200 con
 * uno cada hora, y los informes son uno por semana: solo un motor que escribe de más llega a él.
 */
export const LABORATORY_LIST_MAX_OBJECTS = 5000;

/** Las definiciones de las finalistas, por el SHA-256 de su JCS (PR 5a de ADR-0027 §9). */
export const LABORATORY_STRATEGY_PREFIX = 'permanente/estrategias/';

/** Las notas de cada minuto, en una carpeta por hora UTC (ADR-0027 §3). */
export const LABORATORY_NOTE_PREFIX = 'estado/notas/';
/**
 * La edad de la nota más nueva, en la hora de la API, a partir de la cual se mira también el estado
 * de cada hora, y lo que una carpeta puede adelantarse a esa hora (ADR-0027 §6): unas cinco notas.
 */
export const LABORATORY_NOTE_FRESH_MS = 5 * 60_000;
/** Lo que se guarda en memoria la última lectura del motor (ADR-0027 §6). */
export const LABORATORY_ENGINE_CACHE_MS = 20_000;
/**
 * Lo que se guarda en memoria la última lectura de los datos del motor (PR 2b de ADR-0027 §9),
 * también la que falla. `buoh-operaciones` corre cada 5 minutos (ADR-0018 §11) y verifica una
 * publicación por ejecución (ADR-0020 §8), así que leer más a menudo no da más, y la consulta lee
 * todos los datasets publicados de las secuencias del motor en una base pequeña
 * (`datasets-reader.ts`): así hace como mucho una cada 5 minutos, también con la base caída.
 */
export const LABORATORY_DATASETS_CACHE_MS = 5 * 60_000;

/**
 * Lo que el Laboratorio lee de `buoh-investigacion`: lo del resumen, el listado de un prefijo y el
 * de sus carpetas.
 */
export interface LaboratoryObjects extends ResearchObjects {
  /** Rechaza con `ObjectReadError` (`too_large`) si hay más de `maxObjects`. */
  list(prefix: string, maxObjects: number): Promise<readonly ListedObject[]>;
  /**
   * Las carpetas directas de `prefix`, con su `/` final. Rechaza con `ObjectReadError`
   * (`too_large`) si hay más de `maxFolders`.
   */
  listFolders(prefix: string, maxFolders: number): Promise<readonly string[]>;
}

export interface ResearchLaboratory {
  /** Lo más nuevo del motor: su nota o su estado (`GET /api/v1/laboratorio/motor`). */
  engine(session: AuthenticatedSession): Promise<LaboratoryEngine>;
  /** Las búsquedas de la cuenta (`GET /api/v1/laboratorio/busquedas`). */
  searches(session: AuthenticatedSession): Promise<LaboratorySearches>;
  /** Una búsqueda de la cuenta, o `null` (`GET /api/v1/laboratorio/busquedas/{id}`). */
  search(session: AuthenticatedSession, searchId: string): Promise<LaboratorySearch | null>;
  /** Los informes semanales (`GET /api/v1/laboratorio/informes`). */
  reports(session: AuthenticatedSession): Promise<LaboratoryReports>;
  /** Un informe por su nombre, o `null` (`GET /api/v1/laboratorio/informes/{id}`). */
  report(session: AuthenticatedSession, sha256: string): Promise<LaboratoryReport | null>;
  /**
   * Una página de las repeticiones de una búsqueda de la cuenta, o `null` si no la tiene
   * (`GET /api/v1/laboratorio/busquedas/{id}/repeticiones`).
   */
  searchBacktests(
    session: AuthenticatedSession,
    searchId: string,
    page: number,
  ): Promise<LaboratorySearchBacktests | null>;
  /**
   * La confirmación en ticks de una búsqueda de la cuenta, o `null` si no tiene la búsqueda
   * (`GET /api/v1/laboratorio/busquedas/{id}/confirmacion`; PR 3d2 de ADR-0033 §9).
   */
  searchConfirmation(
    session: AuthenticatedSession,
    searchId: string,
  ): Promise<LaboratorySearchConfirmation | null>;
  /**
   * Una página de las repeticiones de la confirmación en ticks de una búsqueda de la cuenta, o
   * `null` si no tiene la búsqueda (`GET /api/v1/laboratorio/busquedas/{id}/confirmacion/repeticiones`).
   */
  confirmationBacktests(
    session: AuthenticatedSession,
    searchId: string,
    page: number,
  ): Promise<LaboratoryConfirmationBacktests | null>;
  /** Una repetición de la cuenta, o `null` (`GET /api/v1/laboratorio/backtests/{id}`). */
  backtest(session: AuthenticatedSession, backtestId: string): Promise<LaboratoryBacktest | null>;
  /**
   * Las 5 finalistas con menor caída de una búsqueda de la cuenta con resumen, o `null` si no la
   * tiene o no tiene su resumen (`GET /api/v1/laboratorio/busquedas/{id}/finalistas`).
   */
  finalists(
    session: AuthenticatedSession,
    searchId: string,
  ): Promise<LaboratorySearchFinalists | null>;
}

const SHA256_NAME = /^[0-9a-f]{64}$/u;

/** Sin quitar un BOM: los bytes tienen que ser el JCS, y un BOM delante no lo es. */
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** Una lectura de R2 que no es un objeto ausente o demasiado grande: R2 no respondió. */
function unavailable(error: unknown): StorageUnavailableError {
  return new StorageUnavailableError(failureReason(error), { cause: error });
}

/**
 * Los objetos de `prefix` nombrados por un SHA-256, del más nuevo al más viejo por la hora en que
 * los guardó R2 y, con la misma hora, por su nombre, como los busca el motor (`journal.py`), o
 * `null` si el prefijo tiene más objetos que su tope.
 */
async function listNamed(
  objects: LaboratoryObjects,
  prefix: string,
): Promise<readonly (ListedObject & { readonly name: string })[] | null> {
  let listed: readonly ListedObject[];
  try {
    listed = await objects.list(prefix, LABORATORY_LIST_MAX_OBJECTS);
  } catch (error) {
    if (error instanceof ObjectReadError && error.reason === 'too_large') {
      return null;
    }
    throw unavailable(error);
  }
  return listed
    .map((item) => ({ ...item, name: item.key.slice(prefix.length) }))
    .filter((item) => item.key.startsWith(prefix) && SHA256_NAME.test(item.name))
    .sort((a, b) =>
      a.modifiedMs !== b.modifiedMs ? b.modifiedMs - a.modifiedMs : a.name < b.name ? -1 : 1,
    );
}

/**
 * Las horas de las carpetas de `estado/notas/`, de la más nueva a la más vieja, sin las que no son
 * una hora que existe; `future` dice si dejó fuera alguna que empieza después de `latestMs`. `null`
 * si hay más carpetas que el tope.
 */
async function listNoteHours(
  objects: LaboratoryObjects,
  latestMs: number,
): Promise<{ readonly hours: readonly string[]; readonly future: boolean } | null> {
  let folders: readonly string[];
  try {
    folders = await objects.listFolders(LABORATORY_NOTE_PREFIX, LABORATORY_LIST_MAX_OBJECTS);
  } catch (error) {
    if (error instanceof ObjectReadError && error.reason === 'too_large') {
      return null;
    }
    throw unavailable(error);
  }
  const hours = folders
    .filter((folder) => folder.startsWith(LABORATORY_NOTE_PREFIX) && folder.endsWith('/'))
    .map((folder) => folder.slice(LABORATORY_NOTE_PREFIX.length, -1))
    .filter(isNoteHour);
  const current = hours.filter((hour) => Date.parse(`${hour}:00:00.000Z`) <= latestMs);
  return {
    hours: current.sort((a, b) => (a < b ? 1 : a > b ? -1 : 0)),
    future: current.length < hours.length,
  };
}

/**
 * El documento de `key`, que se llama `sha256`, si cumple `schema`: su SHA-256 es su nombre y sus
 * bytes son su JCS. `undefined` si no existe; `null` si no vale, también si pasa de `maxBytes`, 1 MiB
 * sin decir otro.
 */
async function readDocument<T>(
  objects: LaboratoryObjects,
  key: string,
  sha256: string,
  schema: ZodType<T>,
  maxBytes: number = RESEARCH_DOCUMENT_MAX_BYTES,
): Promise<T | null | undefined> {
  let bytes: Uint8Array;
  try {
    bytes = await objects.get(key, maxBytes);
  } catch (error) {
    if (error instanceof ObjectReadError) {
      return error.reason === 'not_found' ? undefined : null;
    }
    throw unavailable(error);
  }
  if (sha256Hex(bytes) !== sha256) {
    return null;
  }
  let text: string;
  let parsed: unknown;
  try {
    text = UTF8.decode(bytes);
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const document = schema.safeParse(parsed);
  // Su nombre es el SHA-256 de su JCS: los bytes tienen que ser ese JCS, no otra escritura.
  if (
    !document.success ||
    canonicalJson(document.data as Parameters<typeof canonicalJson>[0]) !== text
  ) {
    return null;
  }
  return document.data;
}

function utcOf(ms: number): string {
  return new Date(ms).toISOString();
}

/** Una repetición como la da el Laboratorio: su fila, sin el hash lógico del resultado. */
function backtestEntryOf(row: ResearchBacktestRow): LaboratoryBacktestEntry {
  return {
    backtest_id: row.backtestId,
    search_id: row.searchId,
    confirmation_id: row.confirmationId,
    strategy_version_id: row.strategyVersionId,
    window: row.window,
    variant: row.variant,
    status: row.status,
    // La tabla admite cualquier código con su forma; el contrato de la ruta, solo los de
    // `BacktestResult`, que es de donde lo toma el registro.
    error_code: row.errorCode as LaboratoryBacktestEntry['error_code'],
    parity: row.parity,
    result_sha256: row.resultSha256,
    registered_at_utc: row.registeredAtUtc,
  };
}

/**
 * Lo más nuevo del motor en la hora `nowMs` de la API (ADR-0027 §6): lista las carpetas de las
 * horas de las notas y la más nueva, sin las que empiezan después de `nowMs` más 5 minutos, y en
 * ella toma la nota más nueva por la hora de R2. Si no hay notas, o la más nueva tiene más de 5
 * minutos, lista también los estados de cada hora y se queda con el más nuevo de los dos, también por
 * la hora de R2, y con la nota si es la misma. Lee solo ese objeto: como mucho tres listados y una
 * lectura. El objeto elegido decide: si no vale, la web lo dice, sin buscar uno anterior que sí valga.
 */
async function readEngine(
  store: LaboratoryObjects,
  nowMs: number,
): Promise<Omit<LaboratoryEngine, 'datasets'>> {
  const readAt = utcOf(nowMs);
  const tooMany = (future: boolean): Omit<LaboratoryEngine, 'datasets'> => ({
    read_at_utc: readAt,
    latest: null,
    too_many_objects: true,
    future_notes: future,
  });
  const noteHours = await listNoteHours(store, nowMs + LABORATORY_NOTE_FRESH_MS);
  if (noteHours === null) {
    return tooMany(false);
  }
  const future = noteHours.future;
  let note: (ListedObject & { readonly name: string; readonly hour: string }) | null = null;
  const hour = noteHours.hours[0];
  if (hour !== undefined) {
    const listed = await listNamed(store, `${LABORATORY_NOTE_PREFIX}${hour}/`);
    if (listed === null) {
      return tooMany(future);
    }
    note = listed[0] === undefined ? null : { ...listed[0], hour };
  }
  let status: (ListedObject & { readonly name: string }) | null = null;
  if (note === null || nowMs - note.modifiedMs > LABORATORY_NOTE_FRESH_MS) {
    const listed = await listNamed(store, LABORATORY_STATUS_PREFIX);
    if (listed === null) {
      return tooMany(future);
    }
    status = listed[0] ?? null;
  }
  if (status !== null && (note === null || status.modifiedMs > note.modifiedMs)) {
    const document = await readDocument<ResearchEngineStatus>(
      store,
      status.key,
      status.name,
      researchEngineStatusSchema,
    );
    return {
      read_at_utc: readAt,
      latest: {
        source: 'status',
        object_sha256: status.name,
        stored_at_utc: utcOf(status.modifiedMs),
        // Un objeto que desaparece entre el listado y la lectura (vence) tampoco vale.
        status: document ?? null,
      },
      too_many_objects: false,
      future_notes: future,
    };
  }
  if (note !== null) {
    const document = await readDocument<ResearchEngineNote>(
      store,
      note.key,
      note.name,
      researchEngineNoteSchema,
    );
    return {
      read_at_utc: readAt,
      latest: {
        source: 'note',
        hour: note.hour,
        object_sha256: note.name,
        stored_at_utc: utcOf(note.modifiedMs),
        note: document ?? null,
      },
      too_many_objects: false,
      future_notes: future,
    };
  }
  return { read_at_utc: readAt, latest: null, too_many_objects: false, future_notes: future };
}

/** Lo que se guarda en memoria de una lectura: su hora y su promesa, también sin terminar. */
interface Cached<T> {
  readonly atMs: number;
  readonly value: Promise<T>;
}

/**
 * Una lectura guardada `ttlMs` en memoria desde la hora en que empezó, compartida también mientras
 * no termina. Una lectura que rechaza no se guarda, y un reloj que vuelve atrás no usa la guardada.
 */
function cachedRead<T>(ttlMs: number) {
  let cached: Cached<T> | null = null;
  return (now: number, read: (now: number) => Promise<T>): Promise<T> => {
    if (cached !== null && now >= cached.atMs && now - cached.atMs < ttlMs) {
      return cached.value;
    }
    const entry: Cached<T> = { atMs: now, value: read(now) };
    cached = entry;
    const forget = () => {
      if (cached === entry) {
        cached = null;
      }
    };
    entry.value.catch(forget);
    return entry.value;
  };
}

export function createResearchLaboratory(deps: {
  readonly pool: Pick<Pool, 'query'>;
  /**
   * El pool de `buoh_api_lectura`, que lee `buoh_datasets` (ADR-0019 §8): sin su credencial,
   * `datasets` es `null`.
   */
  readonly reader: Pick<Pool, 'query'> | null;
  /** El entorno de la API, del que son los datasets publicados que lee. */
  readonly environment: DeploymentEnvironment;
  /** Sin el token `api-investigacion`, el estado y los informes responden `not_ready`. */
  readonly objects: LaboratoryObjects | null;
  /** Milisegundos de pared: la hora de la lectura del estado. */
  readonly clock: () => number;
  /**
   * El registro de la API, donde queda, con el nombre de su error, la lectura de los datos que falla
   * (`api_laboratory_datasets_failed`; PR 3b de ADR-0027 §9).
   */
  readonly log: ApiLog;
}): ResearchLaboratory {
  const objects = (): LaboratoryObjects => {
    if (deps.objects === null) {
      throw new ApiRequestError(NOT_READY_FAILURE);
    }
    return deps.objects;
  };
  /** Si la cuenta ve el motor del despliegue: la que tuvo su credencial. */
  const seesEngine = (session: AuthenticatedSession) =>
    hasResearchCredential(deps.pool, session.accountId);
  /** Las finalistas, con lo que guarda en memoria de cada objeto (PR 5b de ADR-0027 §9). */
  const finalistsReader = createLaboratoryFinalistsReader();
  /** La última lectura del motor, con la hora en que empezó (ADR-0027 §6). */
  const cachedEngine = cachedRead<Omit<LaboratoryEngine, 'datasets'>>(LABORATORY_ENGINE_CACHE_MS);
  /**
   * La última lectura de los datos del motor (PR 2b de ADR-0027 §9). Una que falla da `null`, que
   * se guarda como las demás, sin tumbar la respuesta, para que la nota se siga viendo con la base
   * lenta, y deja una línea en el registro con el nombre de su error (PR 3b), una por lectura.
   */
  const cachedDatasets = cachedRead<LaboratoryEngine['datasets']>(LABORATORY_DATASETS_CACHE_MS);
  const readDatasets = async (now: number): Promise<LaboratoryEngine['datasets']> => {
    if (deps.reader === null) {
      return null;
    }
    try {
      const datasets = await readResearchDatasets(deps.reader, deps.environment);
      return { read_at_utc: utcOf(now), ...laboratoryDatasetsOf(datasets) };
    } catch (error) {
      deps.log({ event: 'api_laboratory_datasets_failed', error: errorName(error) });
      return null;
    }
  };

  return {
    async engine(session) {
      const store = objects();
      if (!(await seesEngine(session))) {
        return {
          read_at_utc: utcOf(deps.clock()),
          latest: null,
          too_many_objects: false,
          future_notes: false,
          datasets: null,
        };
      }
      // Las lecturas de R2 y de la base no dependen de la cuenta: dos pestañas, o dos cuentas, en
      // 20 s (5 minutos los datos) comparten una, también la que todavía no terminó. Una de R2 que
      // falla no se guarda; una de los datos que falla da `null`, que sí. La hora se lee después de
      // la consulta, para que dos peticiones que la terminan en otro orden compartan igual la
      // lectura.
      const now = deps.clock();
      const [engine, datasets] = await Promise.all([
        cachedEngine(now, (at) => readEngine(store, at)),
        cachedDatasets(now, readDatasets),
      ]);
      return { ...engine, datasets };
    },

    async searches(session) {
      const rows = await listResearchSearches(
        deps.pool,
        session.accountId,
        LABORATORY_SEARCHES_MAX + 1,
      );
      return {
        searches: rows.slice(0, LABORATORY_SEARCHES_MAX).map((row) => {
          const spec = JSON.parse(row.specJcs) as ResearchSearchSpec;
          const summary =
            row.summaryJcs === null ? null : (JSON.parse(row.summaryJcs) as ResearchSearchSummary);
          return {
            search_id: row.searchId,
            registered_at_utc: row.registeredAtUtc,
            market: spec.market,
            windows: spec.windows,
            summary:
              summary === null || row.summaryId === null || row.summarizedAtUtc === null
                ? null
                : {
                    summary_id: row.summaryId,
                    summarized_at_utc: row.summarizedAtUtc,
                    outcome: summary.outcome,
                    finalists: summary.finalists.length,
                  },
          };
        }),
        truncated: rows.length > LABORATORY_SEARCHES_MAX,
      };
    },

    async search(session, searchId) {
      const row = await findResearchSearch(deps.pool, session.accountId, searchId);
      if (row === null) {
        return null;
      }
      const summary = await findResearchSearchSummary(deps.pool, session.accountId, searchId);
      return {
        search_id: row.searchId,
        registered_at_utc: row.registeredAtUtc,
        spec: JSON.parse(row.specJcs) as ResearchSearchSpec,
        summary:
          summary === null
            ? null
            : {
                summary_id: summary.summaryId,
                summarized_at_utc: summary.summarizedAtUtc,
                summary: JSON.parse(summary.summaryJcs) as ResearchSearchSummary,
              },
      };
    },

    async reports(session) {
      const store = objects();
      if (!(await seesEngine(session))) {
        return { reports: [], truncated: false, too_many_objects: false };
      }
      const listed = await listNamed(store, LABORATORY_REPORT_PREFIX);
      if (listed === null) {
        return { reports: [], truncated: false, too_many_objects: true };
      }
      return {
        reports: listed.slice(0, LABORATORY_REPORTS_MAX).map((item) => ({
          object_sha256: item.name,
          stored_at_utc: utcOf(item.modifiedMs),
        })),
        truncated: listed.length > LABORATORY_REPORTS_MAX,
        too_many_objects: false,
      };
    },

    async report(session, sha256) {
      const store = objects();
      if (!(await seesEngine(session))) {
        return null;
      }
      const report = await readDocument<ResearchWeeklyReport>(
        store,
        LABORATORY_REPORT_PREFIX + sha256,
        sha256,
        researchWeeklyReportSchema,
      );
      return report === undefined ? null : { object_sha256: sha256, report };
    },

    async searchBacktests(session, searchId, page) {
      const { found, count, rows } = await pageResearchSearchBacktests(
        deps.pool,
        session.accountId,
        searchId,
        LABORATORY_BACKTESTS_PAGE_SIZE,
        (page - 1) * LABORATORY_BACKTESTS_PAGE_SIZE,
      );
      if (!found) {
        return null;
      }
      return {
        search_id: searchId,
        page,
        page_count: laboratoryBacktestsPageCount(count),
        backtest_count: count,
        backtests: rows.map(backtestEntryOf),
      };
    },

    async searchConfirmation(session, searchId) {
      if ((await findResearchSearch(deps.pool, session.accountId, searchId)) === null) {
        return null;
      }
      const confirmation = await findSearchConfirmation(deps.pool, session.accountId, searchId);
      if (confirmation === null) {
        return { search_id: searchId, confirmation: null };
      }
      const summary = await findResearchConfirmationSummary(
        deps.pool,
        session.accountId,
        confirmation.confirmationId,
      );
      // Los dos documentos los validó la API al registrarlos (ADR-0033 §3 y §4); el contrato de la
      // ruta los vuelve a validar al responder.
      return {
        search_id: searchId,
        confirmation: {
          confirmation_id: confirmation.confirmationId,
          registered_at_utc: confirmation.registeredAtUtc,
          spec: JSON.parse(confirmation.specJcs) as ResearchConfirmationSpec,
          summary:
            summary === null
              ? null
              : {
                  summary_id: summary.summaryId,
                  summarized_at_utc: summary.summarizedAtUtc,
                  statistics: summary.statistics,
                  summary: JSON.parse(summary.summaryJcs) as ResearchConfirmationSummary,
                },
        },
      };
    },

    async confirmationBacktests(session, searchId, page) {
      const { found, count, rows } = await pageResearchSearchBacktests(
        deps.pool,
        session.accountId,
        searchId,
        LABORATORY_BACKTESTS_PAGE_SIZE,
        (page - 1) * LABORATORY_BACKTESTS_PAGE_SIZE,
        true,
      );
      if (!found) {
        return null;
      }
      // Una repetición cita la confirmación de su búsqueda, que tiene una como mucho y no se borra:
      // si hay repeticiones, la confirmación existe.
      const confirmation = await findSearchConfirmation(deps.pool, session.accountId, searchId);
      return {
        search_id: searchId,
        confirmation_id: confirmation?.confirmationId ?? null,
        page,
        page_count: laboratoryBacktestsPageCount(count),
        backtest_count: count,
        backtests: rows.map(backtestEntryOf),
      };
    },

    async backtest(session, backtestId) {
      const store = objects();
      const row = await findResearchBacktest(deps.pool, session.accountId, backtestId);
      if (row === null) {
        return null;
      }
      // El BacktestSpec se llama como la identidad del backtest, sin `sha256:` (PR 5a de ADR-0024
      // §12), y el resultado, como su SHA-256. Los dos están en `permanente/`, que no se reescribe ni
      // se borra (ADR-0023 §7): uno que falta tampoco vale.
      const specSha256 = row.backtestId.slice('sha256:'.length);
      const spec = await readDocument<BacktestSpec>(
        store,
        researchListKey('permanente', specSha256),
        specSha256,
        backtestSpecSchema,
      );
      const result = await readDocument<BacktestResult>(
        store,
        researchListKey('permanente', row.resultSha256),
        row.resultSha256,
        backtestResultSchema,
        BACKTEST_RESULT_MAX_BYTES,
      );
      return { backtest: backtestEntryOf(row), spec: spec ?? null, result: result ?? null };
    },

    async finalists(session, searchId) {
      const store = objects();
      const summary = await findResearchSearchSummary(deps.pool, session.accountId, searchId);
      if (summary === null) {
        return null;
      }
      const rows = await listResearchSearchValidations(
        deps.pool,
        session.accountId,
        searchId,
        LABORATORY_FINALIST_BACKTESTS_MAX,
      );
      // El resumen ya lo validó la API al registrarlo (ADR-0023 §6), como lo entrega la búsqueda.
      const { finalists } = JSON.parse(summary.summaryJcs) as Pick<
        ResearchSearchSummary,
        'finalists'
      >;
      return finalistsReader.read(searchId, { finalists }, rows.map(backtestEntryOf), {
        // Como en el detalle de una repetición: el BacktestSpec, por la identidad del backtest, y el
        // resultado, por su SHA-256, en `permanente/`.
        result: (entry) =>
          readDocument<BacktestResult>(
            store,
            researchListKey('permanente', entry.result_sha256),
            entry.result_sha256,
            backtestResultSchema,
            BACKTEST_RESULT_MAX_BYTES,
          ),
        spec: (entry) => {
          const sha256 = entry.backtest_id.slice('sha256:'.length);
          return readDocument<BacktestSpec>(
            store,
            researchListKey('permanente', sha256),
            sha256,
            backtestSpecSchema,
          );
        },
        definition: (strategyVersionId) => {
          const sha256 = strategyVersionId.slice('sha256:'.length);
          return readDocument<StrategyDefinition>(
            store,
            LABORATORY_STRATEGY_PREFIX + sha256,
            sha256,
            strategyDefinitionSchema,
          );
        },
      });
    },
  };
}
