import {
  canonicalJson,
  LABORATORY_REPORTS_MAX,
  LABORATORY_SEARCHES_MAX,
  RESEARCH_DOCUMENT_MAX_BYTES,
  researchEngineStatusSchema,
  researchWeeklyReportSchema,
  sha256Hex,
  type LaboratoryEngine,
  type LaboratoryReport,
  type LaboratoryReports,
  type LaboratorySearch,
  type LaboratorySearches,
  type ResearchEngineStatus,
  type ResearchSearchSpec,
  type ResearchSearchSummary,
  type ResearchWeeklyReport,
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
import {
  findResearchSearch,
  findResearchSearchSummary,
  hasResearchCredential,
  listResearchSearches,
} from './store.js';
import type { ResearchObjects } from './summaries.js';

/**
 * Las lecturas de la sección Laboratorio sobre el motor (ADR-0023 §10; PR 6a de su §14): el último
 * estado y los informes semanales, de `buoh-investigacion` con el token `api-investigacion`, y las
 * búsquedas y sus resúmenes, de las tablas de la investigación con el pool de la API. Cada función
 * recibe la cuenta de la sesión (ADR-0019 §4): las búsquedas son de su credencial del motor, y el
 * estado y los informes, del único motor del despliegue, solo los ve una cuenta que tuvo esa
 * credencial. Lo que escribe el VPS es un dato no confiable (ADR-0023 §5): cada objeto se lee con su
 * techo de 1 MiB y vale solo si su nombre es el SHA-256 de sus bytes, sus bytes son el JCS de su
 * documento y el documento cumple su contrato; si no, la respuesta lo dice con `null`, sin el objeto.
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

/** Lo que el Laboratorio lee de `buoh-investigacion`: lo del resumen, y el listado de un prefijo. */
export interface LaboratoryObjects extends ResearchObjects {
  /** Rechaza con `ObjectReadError` (`too_large`) si hay más de `maxObjects`. */
  list(prefix: string, maxObjects: number): Promise<readonly ListedObject[]>;
}

export interface ResearchLaboratory {
  /** El último estado del motor (`GET /api/v1/laboratorio/motor`). */
  engine(session: AuthenticatedSession): Promise<LaboratoryEngine>;
  /** Las búsquedas de la cuenta (`GET /api/v1/laboratorio/busquedas`). */
  searches(session: AuthenticatedSession): Promise<LaboratorySearches>;
  /** Una búsqueda de la cuenta, o `null` (`GET /api/v1/laboratorio/busquedas/{id}`). */
  search(session: AuthenticatedSession, searchId: string): Promise<LaboratorySearch | null>;
  /** Los informes semanales (`GET /api/v1/laboratorio/informes`). */
  reports(session: AuthenticatedSession): Promise<LaboratoryReports>;
  /** Un informe por su nombre, o `null` (`GET /api/v1/laboratorio/informes/{id}`). */
  report(session: AuthenticatedSession, sha256: string): Promise<LaboratoryReport | null>;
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
 * El documento de `key`, que se llama `sha256`, si cumple `schema`: su SHA-256 es su nombre y sus
 * bytes son su JCS. `undefined` si no existe; `null` si no vale, también si pasa de 1 MiB.
 */
async function readDocument<T>(
  objects: LaboratoryObjects,
  key: string,
  sha256: string,
  schema: ZodType<T>,
): Promise<T | null | undefined> {
  let bytes: Uint8Array;
  try {
    bytes = await objects.get(key, RESEARCH_DOCUMENT_MAX_BYTES);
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

export function createResearchLaboratory(deps: {
  readonly pool: Pick<Pool, 'query'>;
  /** Sin el token `api-investigacion`, el estado y los informes responden `not_ready`. */
  readonly objects: LaboratoryObjects | null;
  /** Milisegundos de pared: la hora de la lectura del estado. */
  readonly clock: () => number;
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

  return {
    async engine(session) {
      const store = objects();
      const readAt = utcOf(deps.clock());
      if (!(await seesEngine(session))) {
        return { read_at_utc: readAt, latest: null, too_many_objects: false };
      }
      const listed = await listNamed(store, LABORATORY_STATUS_PREFIX);
      if (listed === null) {
        return { read_at_utc: readAt, latest: null, too_many_objects: true };
      }
      const newest = listed[0];
      if (newest === undefined) {
        return { read_at_utc: readAt, latest: null, too_many_objects: false };
      }
      // El más nuevo decide: si no vale, la web lo dice, sin buscar uno anterior que sí valga.
      const status = await readDocument<ResearchEngineStatus>(
        store,
        newest.key,
        newest.name,
        researchEngineStatusSchema,
      );
      return {
        read_at_utc: readAt,
        latest: {
          object_sha256: newest.name,
          stored_at_utc: utcOf(newest.modifiedMs),
          // Un objeto que desaparece entre el listado y la lectura (vence) tampoco vale.
          status: status ?? null,
        },
        too_many_objects: false,
      };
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
  };
}
