import { BlockList, isIP } from 'node:net';

import {
  canonicalJson,
  deriveResearchDatasetSetId,
  deriveResearchSearchId,
  researchDatasetSetSchema,
  researchDocumentSha256,
  researchSearchSchema,
  researchSearchSummarySchema,
  researchSummaryMismatches,
  type DeploymentEnvironment,
  type ResearchBacktest,
  type ResearchBacktestRegistration,
  type ResearchDatasets,
  type ResearchFamilyStats,
  type ResearchSearch,
  type ResearchSearchRegistration,
  type ResearchSearchSpec,
  type ResearchSearchSummary,
  type ResearchSearchSummaryRegistration,
} from '@buoh/contracts';
import { z } from 'zod';
import type { Pool } from 'pg';

import { auditEvent, auditObjects, type AuditFields } from '../accounts/audit-helpers.js';
import { AccountCommandError } from '../accounts/errors.js';
import type { RateLimiter } from '../accounts/limits.js';
import { findAccount } from '../accounts/store.js';
import { insertAuditEvent } from '../audit.js';
import type { ApiKeys } from '../config.js';
import { ApiRequestError, NOT_READY_FAILURE } from '../errors.js';
import { withTransaction } from '../postgres/transaction.js';
import { checkResearchBacktest, ResearchBacktestRejectedError } from './backtests.js';
import { researchDatasetsOf, selectResearchDatasets } from './datasets.js';
import { readResearchDatasets } from './datasets-reader.js';
import { readFamily } from './family.js';
import type {
  ResearchRejectionBuffer,
  ResearchRejectionReason,
  ResearchRejectionSubject,
  ResearchRejectionWindow,
} from './rejections.js';
import {
  activeResearchCredential,
  countResearchBacktestsSince,
  countResearchSearchesSince,
  findResearchBacktest,
  findResearchCredentialByDigest,
  findResearchSearch,
  findResearchSearchSummary,
  insertResearchBacktest,
  insertResearchCredential,
  insertResearchCredentialRevocation,
  insertResearchDatasetSet,
  insertResearchSearch,
  insertResearchSearchSummary,
  lockAccountResearch,
  type ResearchBacktestRow,
  type ResearchSearchRow,
  type ResearchSummaryRow,
} from './store.js';
import {
  checkSummaryLists,
  ResearchSummaryRejectedError,
  type ResearchObjects,
} from './summaries.js';
import { bearerToken, newResearchToken, researchTokenDigest } from './token.js';

/** Como mucho 60 peticiones por minuto de cada credencial (ADR-0023 §5). */
export const RESEARCH_REQUEST_LIMIT = 60;
export const RESEARCH_REQUEST_WINDOW_MS = 60_000;
/** Como mucho 20 búsquedas registradas por día UTC de cada cuenta (ADR-0023 §5). */
export const RESEARCH_SEARCHES_PER_DAY = 20;
/** Como mucho 500 repeticiones registradas por día UTC de cada cuenta (ADR-0024 §10). */
export const RESEARCH_BACKTESTS_PER_DAY = 500;
/** Cuántas credenciales recuerda el límite por minuto: en uso propio hay una. */
const MAX_COUNTED_CREDENTIALS = 1_000;

const iso = (ms: number): string => new Date(ms).toISOString();

/** Lo que la orden `cuenta motor` pide a la investigación (ADR-0023 §5). */
export interface ResearchCommandService {
  /**
   * `cuenta motor crear <usuario>`: crea la credencial del motor de la cuenta, anula la anterior si
   * la tiene, y deja su entrada `research_credential_created`. Devuelve el token, que no se guarda,
   * si anuló otra y el identificador de la cuenta, que el VPS lleva en su configuración (PR 5d2 de
   * ADR-0023 §14). Lanza `AccountCommandError` si la cuenta no existe o no está dada de alta.
   */
  createCredential(input: { readonly username: string }): Promise<{
    readonly token: string;
    readonly replaced: boolean;
    readonly accountId: string;
  }>;
  /**
   * `cuenta motor revocar <usuario>`: anula la credencial vigente de la cuenta y deja su entrada
   * `research_credential_revoked`. Devuelve `false` si no tenía ninguna, sin entrada. Lanza
   * `AccountCommandError` si la cuenta no existe.
   */
  revokeCredential(input: { readonly username: string }): Promise<boolean>;
}

/** La credencial con la que llega una petición del motor, y su cuenta (ADR-0019 §4). */
export interface ResearchPrincipal {
  readonly accountId: string;
  readonly credentialId: string;
}

/** Lo que piden las rutas `/api/v1/investigacion/` (ADR-0023 §5). */
export interface ResearchService {
  /**
   * La credencial de `Authorization: Bearer`, desde `address`. Con un token que no existe, o sin
   * token, cuenta un fallo por dirección (ADR-0019 §1); con la dirección en su límite, `rate_limited`;
   * con un token que no existe, anulado o desde una dirección que no es la del VPS, `unauthenticated`,
   * sin decir por qué; y con más de 60 peticiones en su minuto, `rate_limited`. Cada rechazo cuenta en
   * su ventana de `research_requests_rejected`. Lanza `ApiRequestError`.
   */
  authenticate(input: {
    readonly authorization: string | undefined;
    readonly address: string;
  }): Promise<ResearchPrincipal>;
  /** Los tramos de los datasets que puede usar el motor; `not_ready` sin la credencial de lectura. */
  datasets(): Promise<ResearchDatasets>;
  /**
   * Registra una búsqueda de la cuenta (ADR-0023 §6), o devuelve la ya registrada con la misma
   * especificación, sin otra entrada. Lanza `ResearchSearchRejectedError`, `ApiRequestError` con
   * `limit_reached` tras 20 en el día UTC, o `not_ready` sin la credencial de lectura.
   */
  register(input: {
    readonly principal: ResearchPrincipal;
    readonly spec: ResearchSearchSpec;
    readonly requestId: string;
  }): Promise<{ readonly created: boolean; readonly registration: ResearchSearchRegistration }>;
  /** Una búsqueda registrada de la cuenta, con su especificación, o `null` si no la tiene. */
  search(input: {
    readonly principal: ResearchPrincipal;
    readonly searchId: string;
  }): Promise<ResearchSearch | null>;
  /**
   * Registra el resumen de una búsqueda de la cuenta (ADR-0023 §6), con su entrada
   * `research_search_summarized`, después de comprobar que es el de su búsqueda y sus listas en
   * `buoh-investigacion` (`checkSummaryLists`); o devuelve el ya registrado, si es el mismo, sin
   * otra entrada. `null` si la cuenta no tiene la búsqueda. Lanza `ResearchSummaryRejectedError`
   * (`already_summarized` si tiene otro), `ApiRequestError` con `not_ready` sin el token
   * `api-investigacion`, o `StorageUnavailableError` si R2 no responde.
   */
  summarize(input: {
    readonly principal: ResearchPrincipal;
    readonly searchId: string;
    readonly summary: ResearchSearchSummary;
    readonly requestId: string;
  }): Promise<{
    readonly created: boolean;
    readonly registration: ResearchSearchSummaryRegistration;
  } | null>;
  /**
   * Registra la repetición de una finalista de una búsqueda de la cuenta (ADR-0024 §10), con su
   * entrada `research_backtest_registered`, después de comprobarla con su `BacktestSpec` y su
   * resultado en `permanente/` (`checkResearchBacktest`); o devuelve la ya registrada, si es igual,
   * sin otra entrada. `null` si la cuenta no tiene la búsqueda. Lanza
   * `ResearchBacktestRejectedError` (`already_registered` si está registrada de otra forma,
   * `search_not_summarized` sin el resumen), `ApiRequestError` con `limit_reached` tras 500 en el
   * día UTC o `not_ready` sin el token `api-investigacion`, o `StorageUnavailableError` si R2 no
   * responde.
   */
  registerBacktest(input: {
    readonly principal: ResearchPrincipal;
    readonly backtest: ResearchBacktest;
    readonly requestId: string;
  }): Promise<{
    readonly created: boolean;
    readonly registration: ResearchBacktestRegistration;
  } | null>;
  /**
   * La familia de una búsqueda de la cuenta (ADR-0025 §3), o `null` si la cuenta no la tiene. Lee
   * solo PostgreSQL.
   */
  family(input: {
    readonly principal: ResearchPrincipal;
    readonly searchId: string;
  }): Promise<ResearchFamilyStats | null>;
  /** Escribe las ventanas de rechazos pendientes, al parar la API. */
  flushPendingRejections(): Promise<void>;
}

export interface ResearchServiceDeps {
  /** El pool de la API, con `buoh_api`. */
  readonly pool: Pool;
  /** El pool de lectura de `buoh_datasets` (`buoh_api_lectura`), o `null` sin su credencial. */
  readonly reader: Pick<Pool, 'query'> | null;
  readonly environment: DeploymentEnvironment;
  readonly keys: Pick<ApiKeys, 'tokenKey'>;
  /** `BUOH_API_MOTOR_IPS`, o `null` sin la variable (`ApiConfig.researchAddresses`). */
  readonly addresses: readonly string[] | null;
  readonly clock: () => number;
  readonly randomBytes: (size: number) => Uint8Array;
  readonly newId: () => string;
  readonly limiter: RateLimiter;
  readonly rejections: ResearchRejectionBuffer;
  /**
   * `buoh-investigacion`, con el token `api-investigacion` (ADR-0023 §7), o `null` sin él: entonces
   * el resumen responde `not_ready`.
   */
  readonly objects: ResearchObjects | null;
  /**
   * Se llama después de registrar un resumen nuevo: la cola de la API calcula entonces sus
   * estadísticos (ADR-0025 §3 y §10).
   */
  readonly onSummarized?: () => void;
}

/** Los manifiestos que guarda una búsqueda, como los devuelve la API. */
const storedManifestsSchema = z.array(
  z.strictObject({
    dataset_id: z.string(),
    sequence: z.string(),
    log_number: z.number(),
    first_segment: z.number(),
    last_segment: z.number(),
    manifest_key: z.string(),
    manifest_document_sha256: z.string(),
    manifest_object_bytes_sha256: z.string(),
  }),
);

/** Un documento guardado de una búsqueda que no pasa su contrato. No repite su contenido. */
export class ResearchSearchIntegrityError extends TypeError {
  constructor() {
    super('Una búsqueda guardada no pasa sus comprobaciones.');
    this.name = 'ResearchSearchIntegrityError';
  }
}

function parseStored(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new ResearchSearchIntegrityError();
  }
}

/** La búsqueda guardada, validada con sus contratos: su JCS tiene que ser el guardado. */
function searchOf(row: ResearchSearchRow): ResearchSearch {
  const parsed = researchSearchSchema.safeParse({
    search_id: row.searchId,
    registered_at_utc: row.registeredAtUtc,
    dataset_set_id: row.datasetSetId,
    dataset_set: parseStored(row.setJcs),
    datasets: storedManifestsSchema.parse(parseStored(row.manifestsJcs)),
    spec: parseStored(row.specJcs),
  });
  if (
    !parsed.success ||
    canonicalJson(parsed.data.spec) !== row.specJcs ||
    canonicalJson(parsed.data.dataset_set) !== row.setJcs
  ) {
    throw new ResearchSearchIntegrityError();
  }
  return parsed.data;
}

function registrationOf(search: ResearchSearch): ResearchSearchRegistration {
  return {
    search_id: search.search_id,
    registered_at_utc: search.registered_at_utc,
    dataset_set_id: search.dataset_set_id,
    dataset_set: search.dataset_set,
    datasets: search.datasets,
  };
}

/**
 * El resumen ya registrado de la búsqueda: el mismo devuelve su registro, y otro es
 * `already_summarized`, porque cada búsqueda tiene uno solo.
 */
function sameSummary(
  row: ResearchSummaryRow,
  searchId: string,
  summaryJcs: string,
): ResearchSearchSummaryRegistration {
  if (row.summaryJcs !== summaryJcs) {
    throw new ResearchSummaryRejectedError('already_summarized');
  }
  return {
    search_id: searchId,
    summary_id: row.summaryId,
    summarized_at_utc: row.summarizedAtUtc,
  };
}

/** El resumen guardado de una búsqueda, validado con su contrato: su JCS tiene que ser el guardado. */
function summaryOf(row: ResearchSummaryRow): ResearchSearchSummary {
  const parsed = researchSearchSummarySchema.safeParse(parseStored(row.summaryJcs));
  if (!parsed.success || canonicalJson(parsed.data) !== row.summaryJcs) {
    throw new ResearchSearchIntegrityError();
  }
  return parsed.data;
}

function backtestRegistrationOf(row: ResearchBacktestRow): ResearchBacktestRegistration {
  return {
    search_id: row.searchId,
    backtest_id: row.backtestId,
    result_sha256: row.resultSha256,
    window: row.window,
    variant: row.variant,
    status: row.status,
    parity: row.parity,
    registered_at_utc: row.registeredAtUtc,
  };
}

/**
 * La repetición ya registrada: la misma búsqueda, el mismo resultado y la misma paridad devuelven
 * su registro, y lo demás es `already_registered`, porque cada backtest se registra una sola vez.
 */
function sameBacktest(
  row: ResearchBacktestRow,
  backtest: ResearchBacktest,
): ResearchBacktestRegistration {
  if (
    row.searchId !== backtest.search_id ||
    row.resultSha256 !== backtest.result_sha256 ||
    row.parity !== backtest.parity
  ) {
    throw new ResearchBacktestRejectedError('already_registered');
  }
  return backtestRegistrationOf(row);
}

const dayStartOf = (now: number): string => `${iso(now).slice(0, 10)}T00:00:00.000Z`;

const UNAUTHENTICATED = { status: 401, code: 'unauthenticated' } as const;

/** Crea el servicio de la orden `cuenta motor`. */
export function createResearchCommandService(
  deps: Pick<ResearchServiceDeps, 'pool' | 'keys' | 'clock' | 'randomBytes' | 'newId'>,
): ResearchCommandService {
  const event = (fields: AuditFields, nowUtc: string) => ({
    ...auditEvent(deps.newId, fields, nowUtc),
    schema_version: '1.1.0' as const,
  });

  return {
    async createCredential({ username }) {
      return withTransaction(deps.pool, async (client) => {
        const account = await findAccount(client, username);
        if (account === null) {
          throw new AccountCommandError('account_not_found');
        }
        if (!account.enrolled) {
          throw new AccountCommandError('account_not_enrolled');
        }
        await lockAccountResearch(client, account.accountId);
        const nowUtc = iso(deps.clock());
        const previous = await activeResearchCredential(client, account.accountId);
        if (previous !== null) {
          await insertResearchCredentialRevocation(client, {
            credentialId: previous,
            reason: 'replaced',
            revokedAtUtc: nowUtc,
          });
        }
        const token = newResearchToken(deps.randomBytes);
        const tokenHmac = researchTokenDigest(deps.keys.tokenKey, token);
        if (tokenHmac === null) {
          throw new TypeError('Un token nuevo del motor tiene que ser un token.');
        }
        const credentialId = deps.newId();
        await insertResearchCredential(client, {
          credentialId,
          accountId: account.accountId,
          tokenHmac,
          createdAtUtc: nowUtc,
        });
        await insertAuditEvent(
          client,
          event(
            {
              account_id: account.accountId,
              actor: 'operator',
              action: 'research_credential_created',
              reason: previous === null ? 'created' : 'replaced',
              objects: auditObjects(
                { kind: 'account', id: account.accountId },
                { kind: 'research_credential', id: credentialId },
                ...(previous === null
                  ? []
                  : [{ kind: 'research_credential' as const, id: previous }]),
              ),
              request_id: null,
            },
            nowUtc,
          ),
        );
        return { token, replaced: previous !== null, accountId: account.accountId };
      });
    },

    async revokeCredential({ username }) {
      return withTransaction(deps.pool, async (client) => {
        const account = await findAccount(client, username);
        if (account === null) {
          throw new AccountCommandError('account_not_found');
        }
        await lockAccountResearch(client, account.accountId);
        const credentialId = await activeResearchCredential(client, account.accountId);
        if (credentialId === null) {
          return false;
        }
        const nowUtc = iso(deps.clock());
        await insertResearchCredentialRevocation(client, {
          credentialId,
          reason: 'revoked',
          revokedAtUtc: nowUtc,
        });
        await insertAuditEvent(
          client,
          event(
            {
              account_id: account.accountId,
              actor: 'operator',
              action: 'research_credential_revoked',
              reason: 'revoked',
              objects: auditObjects(
                { kind: 'account', id: account.accountId },
                { kind: 'research_credential', id: credentialId },
              ),
              request_id: null,
            },
            nowUtc,
          ),
        );
        return true;
      });
    },
  };
}

/** Crea el servicio de las rutas del motor. */
export function createResearchService(deps: ResearchServiceDeps): ResearchService {
  const allowed = new BlockList();
  for (const address of deps.addresses ?? []) {
    allowed.addAddress(address, isIP(address) === 6 ? 'ipv6' : 'ipv4');
  }
  /** Sin `BUOH_API_MOTOR_IPS`, el token no vale en `production` y vale desde cualquiera fuera. */
  const addressAllowed = (address: string): boolean => {
    if (deps.addresses === null) {
      return deps.environment !== 'production';
    }
    const family = isIP(address);
    return family !== 0 && allowed.check(address, family === 6 ? 'ipv6' : 'ipv4');
  };

  const minutes = new Map<string, { count: number; startMs: number }>();
  /** Cuenta una petición de la credencial; los segundos que faltan si pasa de 60, o 0. */
  const requestWait = (credentialId: string, now: number): number => {
    const entry = minutes.get(credentialId);
    if (entry === undefined || now - entry.startMs >= RESEARCH_REQUEST_WINDOW_MS) {
      minutes.delete(credentialId);
      minutes.set(credentialId, { count: 1, startMs: now });
      if (minutes.size > MAX_COUNTED_CREDENTIALS) {
        const oldest = minutes.keys().next().value;
        if (oldest !== undefined) {
          minutes.delete(oldest);
        }
      }
      return 0;
    }
    if (entry.count >= RESEARCH_REQUEST_LIMIT) {
      const remaining = RESEARCH_REQUEST_WINDOW_MS - (now - entry.startMs);
      return Math.min(3600, Math.max(1, Math.ceil(remaining / 1000)));
    }
    entry.count += 1;
    return 0;
  };

  /** Escribe una entrada `research_requests_rejected`. Best-effort: no cambia la respuesta. */
  const writeWindow = async (window: ResearchRejectionWindow, now: number): Promise<void> => {
    try {
      await insertAuditEvent(deps.pool, {
        schema_version: '1.1.0',
        audit_event_id: deps.newId(),
        occurred_at_utc: iso(now),
        account_id: window.subject?.accountId ?? null,
        actor: 'anonymous',
        action: 'research_requests_rejected',
        reason: window.reason,
        objects:
          window.subject === null
            ? []
            : auditObjects(
                { kind: 'account', id: window.subject.accountId },
                { kind: 'research_credential', id: window.subject.credentialId },
              ),
        request_id: null,
        failure_count: window.count,
        window_started_at_utc: iso(window.windowStartMs),
      });
    } catch {
      // Como en `login_failures`: si PostgreSQL no responde, la petición ya se rechaza por otro motivo.
    }
  };

  /** Escribe las ventanas cuyos 5 minutos ya pasaron. */
  const flushExpired = async (now: number): Promise<void> => {
    for (const window of deps.rejections.expired(now)) {
      await writeWindow(window, now);
    }
  };

  const reject = async (
    reason: ResearchRejectionReason,
    subject: ResearchRejectionSubject | null,
    now: number,
  ): Promise<void> => {
    await flushExpired(now);
    const closed = deps.rejections.add(reason, subject, now);
    if (closed !== null) {
      await writeWindow(closed, now);
    }
  };

  const requireReader = (): Pick<Pool, 'query'> => {
    if (deps.reader === null) {
      throw new ApiRequestError(NOT_READY_FAILURE);
    }
    return deps.reader;
  };

  const event = (fields: AuditFields, nowUtc: string) => ({
    ...auditEvent(deps.newId, fields, nowUtc),
    schema_version: '1.1.0' as const,
  });

  return {
    async authenticate({ authorization, address }) {
      const now = deps.clock();
      const token = bearerToken(authorization);
      const digest = token === null ? null : researchTokenDigest(deps.keys.tokenKey, token);
      const row = digest === null ? null : await findResearchCredentialByDigest(deps.pool, digest);
      const subject =
        row === null ? null : { accountId: row.accountId, credentialId: row.credentialId };
      const addressWait = deps.limiter.addressFailureWait(address, now);
      if (addressWait > 0) {
        await reject(subject === null ? 'unknown_credential' : 'rate_limited', subject, now);
        throw new ApiRequestError({
          status: 429,
          code: 'rate_limited',
          retryAfterSeconds: addressWait,
        });
      }
      if (row === null || subject === null) {
        deps.limiter.recordAddressFailure(address, now);
        await reject('unknown_credential', null, now);
        throw new ApiRequestError(UNAUTHENTICATED);
      }
      if (row.revoked) {
        await reject('revoked_credential', subject, now);
        throw new ApiRequestError(UNAUTHENTICATED);
      }
      if (!addressAllowed(address)) {
        await reject('address_not_allowed', subject, now);
        throw new ApiRequestError(UNAUTHENTICATED);
      }
      const wait = requestWait(row.credentialId, now);
      if (wait > 0) {
        await reject('rate_limited', subject, now);
        throw new ApiRequestError({ status: 429, code: 'rate_limited', retryAfterSeconds: wait });
      }
      await flushExpired(now);
      return subject;
    },

    async datasets() {
      return researchDatasetsOf(await readResearchDatasets(requireReader(), deps.environment));
    },

    async register({ principal, spec, requestId }) {
      const reader = requireReader();
      const searchId = deriveResearchSearchId(spec);
      const existing = await findResearchSearch(deps.pool, principal.accountId, searchId);
      if (existing !== null) {
        return { created: false, registration: registrationOf(searchOf(existing)) };
      }
      const limitReached = async (now: number): Promise<never> => {
        await reject('limit_reached', principal, now);
        throw new ApiRequestError({ status: 429, code: 'limit_reached' });
      };
      const dayStart = (now: number) => `${iso(now).slice(0, 10)}T00:00:00.000Z`;
      const before = deps.clock();
      if (
        (await countResearchSearchesSince(deps.pool, principal.accountId, dayStart(before))) >=
        RESEARCH_SEARCHES_PER_DAY
      ) {
        await limitReached(before);
      }
      const selection = selectResearchDatasets(
        spec,
        await readResearchDatasets(reader, deps.environment),
      );
      const set = researchDatasetSetSchema.parse(selection.set);
      const datasetSetId = deriveResearchDatasetSetId(set);
      const result = await withTransaction<{
        readonly created: boolean;
        readonly row: ResearchSearchRow | null;
        readonly now?: number;
      }>(deps.pool, async (client) => {
        await lockAccountResearch(client, principal.accountId);
        const raced = await findResearchSearch(client, principal.accountId, searchId);
        if (raced !== null) {
          return { created: false, row: raced };
        }
        const now = deps.clock();
        const nowUtc = iso(now);
        if (
          (await countResearchSearchesSince(client, principal.accountId, dayStart(now))) >=
          RESEARCH_SEARCHES_PER_DAY
        ) {
          return { created: false, row: null, now };
        }
        const setJcs = canonicalJson(set);
        const specJcs = canonicalJson(spec);
        const manifestsJcs = canonicalJson(selection.manifests);
        await insertResearchDatasetSet(client, { datasetSetId, setJcs });
        await insertResearchSearch(client, {
          accountId: principal.accountId,
          searchId,
          credentialId: principal.credentialId,
          specJcs,
          datasetSetId,
          manifestsJcs,
          registeredAtUtc: nowUtc,
        });
        await insertAuditEvent(
          client,
          event(
            {
              account_id: principal.accountId,
              actor: 'research_engine',
              action: 'research_search_registered',
              reason: 'registered',
              objects: auditObjects(
                { kind: 'account', id: principal.accountId },
                { kind: 'research_dataset_set', id: datasetSetId },
                { kind: 'research_search', id: searchId },
              ),
              request_id: requestId,
            },
            nowUtc,
          ),
        );
        return {
          created: true,
          row: {
            searchId,
            specJcs,
            datasetSetId,
            setJcs,
            manifestsJcs,
            registeredAtUtc: nowUtc,
          },
        };
      });
      if (result.row === null) {
        return limitReached(result.now ?? deps.clock());
      }
      return { created: result.created, registration: registrationOf(searchOf(result.row)) };
    },

    async search({ principal, searchId }) {
      const row = await findResearchSearch(deps.pool, principal.accountId, searchId);
      return row === null ? null : searchOf(row);
    },

    async summarize({ principal, searchId, summary, requestId }) {
      const row = await findResearchSearch(deps.pool, principal.accountId, searchId);
      if (row === null) {
        return null;
      }
      const summaryJcs = canonicalJson(summary);
      const summaryId = `sha256:${researchDocumentSha256(summary)}`;
      const existing = await findResearchSearchSummary(deps.pool, principal.accountId, searchId);
      if (existing !== null) {
        return { created: false, registration: sameSummary(existing, searchId, summaryJcs) };
      }
      if (researchSummaryMismatches(searchOf(row).spec, summary).length > 0) {
        throw new ResearchSummaryRejectedError('summary_mismatch');
      }
      if (deps.objects === null) {
        throw new ApiRequestError(NOT_READY_FAILURE);
      }
      await checkSummaryLists(summary, deps.objects);
      const result = await withTransaction(deps.pool, async (client) => {
        await lockAccountResearch(client, principal.accountId);
        const raced = await findResearchSearchSummary(client, principal.accountId, searchId);
        if (raced !== null) {
          return { created: false, registration: sameSummary(raced, searchId, summaryJcs) };
        }
        const nowUtc = iso(deps.clock());
        await insertResearchSearchSummary(client, {
          accountId: principal.accountId,
          searchId,
          credentialId: principal.credentialId,
          summaryId,
          summaryJcs,
          summarizedAtUtc: nowUtc,
        });
        await insertAuditEvent(
          client,
          event(
            {
              account_id: principal.accountId,
              actor: 'research_engine',
              action: 'research_search_summarized',
              reason: summary.outcome,
              objects: auditObjects(
                { kind: 'account', id: principal.accountId },
                { kind: 'research_search', id: searchId },
                { kind: 'research_search_summary', id: summaryId },
              ),
              request_id: requestId,
            },
            nowUtc,
          ),
        );
        return {
          created: true,
          registration: { search_id: searchId, summary_id: summaryId, summarized_at_utc: nowUtc },
        };
      });
      if (result.created) {
        deps.onSummarized?.();
      }
      return result;
    },

    async registerBacktest({ principal, backtest, requestId }) {
      const searchRow = await findResearchSearch(
        deps.pool,
        principal.accountId,
        backtest.search_id,
      );
      if (searchRow === null) {
        return null;
      }
      const existing = await findResearchBacktest(
        deps.pool,
        principal.accountId,
        backtest.backtest_id,
      );
      if (existing !== null) {
        return { created: false, registration: sameBacktest(existing, backtest) };
      }
      const summaryRow = await findResearchSearchSummary(
        deps.pool,
        principal.accountId,
        backtest.search_id,
      );
      if (summaryRow === null) {
        throw new ResearchBacktestRejectedError('search_not_summarized');
      }
      const limitReached = async (now: number): Promise<never> => {
        await reject('limit_reached', principal, now);
        throw new ApiRequestError({ status: 429, code: 'limit_reached' });
      };
      const before = deps.clock();
      if (
        (await countResearchBacktestsSince(deps.pool, principal.accountId, dayStartOf(before))) >=
        RESEARCH_BACKTESTS_PER_DAY
      ) {
        await limitReached(before);
      }
      if (deps.objects === null) {
        throw new ApiRequestError(NOT_READY_FAILURE);
      }
      const checked = await checkResearchBacktest(
        backtest,
        searchOf(searchRow),
        summaryOf(summaryRow),
        deps.objects,
      );
      const result = await withTransaction<{
        readonly created: boolean;
        readonly registration: ResearchBacktestRegistration | null;
        readonly now?: number;
      }>(deps.pool, async (client) => {
        await lockAccountResearch(client, principal.accountId);
        const raced = await findResearchBacktest(client, principal.accountId, backtest.backtest_id);
        if (raced !== null) {
          return { created: false, registration: sameBacktest(raced, backtest) };
        }
        const now = deps.clock();
        if (
          (await countResearchBacktestsSince(client, principal.accountId, dayStartOf(now))) >=
          RESEARCH_BACKTESTS_PER_DAY
        ) {
          return { created: false, registration: null, now };
        }
        const nowUtc = iso(now);
        const row: ResearchBacktestRow = {
          backtestId: backtest.backtest_id,
          searchId: backtest.search_id,
          strategyVersionId: checked.strategyVersionId,
          window: checked.window,
          variant: checked.variant,
          resultSha256: backtest.result_sha256,
          resultLogicalSha256: checked.resultLogicalSha256,
          status: checked.status,
          errorCode: checked.errorCode,
          parity: backtest.parity,
          registeredAtUtc: nowUtc,
        };
        await insertResearchBacktest(client, {
          ...row,
          accountId: principal.accountId,
          credentialId: principal.credentialId,
        });
        await insertAuditEvent(client, {
          ...event(
            {
              account_id: principal.accountId,
              actor: 'research_engine',
              action: 'research_backtest_registered',
              reason: checked.status,
              objects: auditObjects(
                { kind: 'account', id: principal.accountId },
                { kind: 'research_backtest', id: backtest.backtest_id },
                { kind: 'research_backtest_result', id: `sha256:${backtest.result_sha256}` },
                { kind: 'research_search', id: backtest.search_id },
                { kind: 'strategy_version', id: checked.strategyVersionId },
              ),
              request_id: requestId,
            },
            nowUtc,
          ),
          schema_version: '1.2.0',
        });
        return { created: true, registration: backtestRegistrationOf(row) };
      });
      if (result.registration === null) {
        return limitReached(result.now ?? deps.clock());
      }
      return { created: result.created, registration: result.registration };
    },

    async family({ principal, searchId }) {
      return readFamily(deps.pool, principal.accountId, searchId);
    },

    async flushPendingRejections() {
      const now = deps.clock();
      for (const window of deps.rejections.drainAll()) {
        await writeWindow(window, now);
      }
    },
  };
}
