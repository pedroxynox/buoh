import { readFileSync } from 'node:fs';

import {
  apiErrorSchema,
  BACKTEST_RESULT_MAX_BYTES,
  backtestResultSchema,
  canonicalJson,
  deriveBacktestId,
  LABORATORY_BACKTESTS_PAGE_SIZE,
  LABORATORY_REPORTS_MAX,
  LABORATORY_SEARCHES_MAX,
  laboratoryBacktestSchema,
  laboratoryConfirmationBacktestsSchema,
  laboratorySearchBacktestsSchema,
  laboratorySearchConfirmationSchema,
  laboratoryEngineSchema,
  laboratoryReportSchema,
  laboratoryReportsSchema,
  laboratorySearchFinalistsSchema,
  laboratorySearchSchema,
  laboratorySearchesSchema,
  RESEARCH_DOCUMENT_MAX_BYTES,
  researchDocumentSha256,
  sha256Hex,
  type BacktestResult,
  type BacktestSpec,
  type ResearchSearchSpec,
  type ResearchSearchSummary,
  type StrategyDefinition,
} from '@buoh/contracts';
import { ObjectReadError, type ListedObject } from '@buoh/market-data-worker/lectura';
import type { LightMyRequestResponse } from 'fastify';
import { describe, expect, it } from 'vitest';

import type { AuthenticatedSession, SessionService } from '../src/accounts/sessions.js';
import { SESSION_COOKIE_NAME } from '../src/auth/session-token.js';
import type { ApiLogLine } from '../src/log.js';
import {
  createResearchLaboratory,
  LABORATORY_DATASETS_CACHE_MS,
  LABORATORY_ENGINE_CACHE_MS,
  LABORATORY_LIST_MAX_OBJECTS,
  LABORATORY_NOTE_FRESH_MS,
  LABORATORY_NOTE_PREFIX,
  LABORATORY_REPORT_PREFIX,
  LABORATORY_STATUS_PREFIX,
  type LaboratoryObjects,
  type ResearchLaboratory,
} from '../src/research/laboratory.js';
import { createLaboratoryFinalistsReader } from '../src/research/finalists.js';
import { confirmationFixture } from './confirmation-fixture.js';
import { apiRoutes } from '../src/routes.js';
import {
  EXPECTED_JSON_HEADERS,
  routeDeps,
  testApp,
  testRequestId,
  useDeterminismGuards,
} from './support.js';

// La sección Laboratorio sobre el motor (ADR-0023 §10; PR 6a de su §14): sus cinco rutas de sesión
// con el Laboratorio de verdad sobre un almacenamiento y un pool falsos. El estado y los informes
// se leen de `buoh-investigacion` como datos no confiables (ADR-0023 §5): el más nuevo por la hora
// de R2, cada objeto con su techo, su nombre como el SHA-256 de su JCS y su contrato. Los ejemplos
// son los de packages/contracts, con sus SHA-256 calculados fuera, con Python. Las consultas contra
// PostgreSQL están en integration/research.test.ts.
useDeterminismGuards();

const FIXTURE = JSON.parse(
  readFileSync(
    new URL('../../../packages/contracts/test/fixtures/research-contracts.json', import.meta.url),
    'utf8',
  ),
) as {
  spec: ResearchSearchSpec;
  status: Record<string, unknown>;
  note: Record<string, unknown>;
  report: Record<string, unknown>;
  report_1_1: Record<string, unknown>;
  summary: ResearchSearchSummary;
  search_id: string;
};
/** Los SHA-256 de los JCS del estado y del informe del ejemplo, calculados con Python. */
const STATUS_SHA256 = 'ba2ee57f5d64eb40f8d4a0bb68c032e79059d35b69e0c8af14cff20ca1160c8e';
/** El de la nota del ejemplo (ADR-0027 §2), también calculado con Python. */
const NOTE_SHA256 = '075bd5ec5161b409d0712651fe1699b3dec8da3130ba4da0b6db2c55e2417064';
const REPORT_SHA256 = '5b4a8a47970859ce1714e9abcd6dbfd1726cb2ac7533e0336d9c371b45c03c91';
const SUMMARY_ID = 'sha256:afd5a43d4e6adee5ac4592861ac84edfa7ae7dafc256ae3fe158ff4a058279f1';

/** El BacktestSpec y los dos resultados del ejemplo de packages/contracts (PR 6a de ADR-0024 §12). */
const BACKTEST = JSON.parse(
  readFileSync(
    new URL('../../../packages/contracts/test/fixtures/backtest-contracts.json', import.meta.url),
    'utf8',
  ),
) as { spec: BacktestSpec; result: BacktestResult; failed: BacktestResult };
/** Sus SHA-256, calculados con Python: la identidad del BacktestSpec y los nombres de los resultados. */
const SPEC_SHA256 = '19bf111b6df1e98eccd4746ee46e23d67a66af01b14edf38f221642e518c1b55';
const RESULT_SHA256 = '08c6c8184500aca90a204dec2edb0f005a7b126902cffca27e438b50848efb9e';
const FAILED_SHA256 = '72a0aa93d42404801afed3f9faff77691ebce8a67f40cc58ef0e7a8e9cd5552e';

const SID = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
const CSRF = 'a'.repeat(64);
const ACCOUNT = '01900000-0000-7000-8000-00000000a001';
const SESSION: AuthenticatedSession = {
  sessionId: '01900000-0000-7000-8000-00000000b001',
  sessionSecret: SID,
  accountId: ACCOUNT,
  lastActivityMs: 0,
};
const COOKIE = { cookie: `${SESSION_COOKIE_NAME}=${SID}` };
const NOW = Date.parse('2026-12-05T15:00:00.000Z');
/** Sin el pool de `buoh_api_lectura`: sin los datos del motor (PR 2b de ADR-0027 §9). */
const NO_READER = { reader: null, environment: 'test', log: () => undefined } as const;
/** Un registro que guarda sus líneas. */
function memoryLog() {
  const lines: ApiLogLine[] = [];
  return { lines, log: (line: ApiLogLine) => lines.push(line) };
}
const encode = (text: string) => new TextEncoder().encode(text);

/** Las sesiones falsas: solo vale la cookie `SID` y el token `CSRF`; anotan cada llamada. */
function fakeSessions(calls: string[]): SessionService {
  return {
    login: () => Promise.reject(new Error('sin inicio de sesión en esta prueba')),
    authenticate: (secret) => {
      calls.push('authenticate');
      return Promise.resolve(secret === SID ? SESSION : null);
    },
    renewActivity: () => {
      calls.push('renewActivity');
      return Promise.resolve();
    },
    logout: () => Promise.resolve(0),
    closeOthers: () => Promise.resolve(0),
    listAudit: () => Promise.resolve([]),
    csrfToken: () => CSRF,
    validateCsrf: (_secret, token) => token === CSRF,
    flushPendingFailures: () => Promise.resolve(),
  };
}

/** Un bucket en memoria: cada objeto con sus bytes y su hora de R2; anota cada lectura. */
function memoryBucket() {
  const objects = new Map<string, { bytes: Uint8Array; modifiedMs: number }>();
  const reads: string[] = [];
  let failure: Error | null = null;
  const store: LaboratoryObjects = {
    get: (key, maxBytes) => {
      reads.push(`get ${key} ${String(maxBytes)}`);
      if (failure !== null) {
        return Promise.reject(failure);
      }
      const found = objects.get(key);
      if (found === undefined) {
        return Promise.reject(new ObjectReadError('not_found', key));
      }
      return found.bytes.byteLength > maxBytes
        ? Promise.reject(new ObjectReadError('too_large', key))
        : Promise.resolve(found.bytes);
    },
    head: () => Promise.reject(new Error('el Laboratorio no lee cabeceras')),
    list: (prefix, maxObjects) => {
      reads.push(`list ${prefix} ${String(maxObjects)}`);
      if (failure !== null) {
        return Promise.reject(failure);
      }
      const listed: ListedObject[] = [...objects.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([key, value]) => ({
          key,
          bytes: value.bytes.byteLength,
          modifiedMs: value.modifiedMs,
        }));
      return listed.length > maxObjects
        ? Promise.reject(new ObjectReadError('too_large', prefix))
        : Promise.resolve(listed);
    },
    listFolders: (prefix, maxFolders) => {
      reads.push(`folders ${prefix} ${String(maxFolders)}`);
      if (failure !== null) {
        return Promise.reject(failure);
      }
      const folders = [
        ...new Set(
          [...objects.keys()]
            .filter((key) => key.startsWith(prefix) && key.slice(prefix.length).includes('/'))
            .map((key) => `${prefix}${key.slice(prefix.length).split('/')[0] ?? ''}/`),
        ),
      ].sort();
      return folders.length > maxFolders
        ? Promise.reject(new ObjectReadError('too_large', prefix))
        : Promise.resolve(folders);
    },
  };
  return {
    objects,
    reads,
    store,
    put: (key: string, bytes: Uint8Array, modifiedMs: number) => {
      objects.set(key, { bytes, modifiedMs });
    },
    fail: (error: Error) => {
      failure = error;
    },
  };
}

interface BacktestRow {
  backtest_id: string;
  search_id: string;
  confirmation_id: string | null;
  strategy_version_id: string;
  window_role: 'train' | 'validation';
  variant: string | null;
  result_sha256: string;
  result_logical_sha256: string;
  status: 'completed' | 'failed';
  error_code: string | null;
  parity: 'match' | 'mismatch' | 'not_compared';
  registered_at_utc: string;
}

interface ConfirmationRow {
  confirmation_id: string;
  search_id: string;
  spec_jcs: string;
  registered_at_utc: string;
  summary: {
    summary_id: string;
    summary_jcs: string;
    statistics: 'consistent' | 'inconsistent';
    summarized_at_utc: string;
  } | null;
}

interface SearchRow {
  search_id: string;
  spec_jcs: string;
  registered_at_utc: string;
  summary_id: string | null;
  summary_jcs: string | null;
  summarized_at_utc: string | null;
}

/**
 * Un pool falso con las tablas de la investigación de cada cuenta: si tuvo la credencial y sus
 * búsquedas. Responde cada consulta por su texto y anota la cuenta que pide.
 */
function fakePool(data: {
  readonly credential?: boolean;
  readonly searches?: readonly SearchRow[];
  readonly backtests?: readonly BacktestRow[];
  readonly confirmations?: readonly ConfirmationRow[];
  readonly failure?: Error;
}) {
  const queries: string[] = [];
  const pool = {
    query: (text: string, values: readonly unknown[]) => {
      if (data.failure !== undefined) {
        return Promise.reject(data.failure);
      }
      const account = values[0];
      const own = account === ACCOUNT;
      if (text.includes('EXISTS (SELECT 1 FROM buoh_api.research_credentials')) {
        queries.push(`credential ${String(account)}`);
        return Promise.resolve({ rows: [{ found: own && data.credential !== false }] });
      }
      const searches = own ? (data.searches ?? []) : [];
      if (text.includes('LEFT JOIN LATERAL')) {
        queries.push(
          `${values[4] === true ? 'repeticiones de la confirmación' : 'repeticiones'} ${String(account)} ${String(values[1])} ${String(values[2])} ${String(values[3])}`,
        );
        const rows = (own ? (data.backtests ?? []) : [])
          .filter(
            (row) => row.search_id === values[1] && (row.confirmation_id !== null) === values[4],
          )
          .sort((a, b) =>
            a.registered_at_utc !== b.registered_at_utc
              ? a.registered_at_utc < b.registered_at_utc
                ? 1
                : -1
              : a.backtest_id < b.backtest_id
                ? 1
                : -1,
          );
        const found = searches.some((row) => row.search_id === values[1]);
        const page = rows.slice(Number(values[3]), Number(values[3]) + Number(values[2]));
        // Como el LEFT JOIN: sin filas en la página, una con los totales y lo demás a null.
        return Promise.resolve({
          rows:
            page.length === 0
              ? [{ found, count: rows.length, backtest_id: null }]
              : page.map((row) => ({ found, count: rows.length, ...row })),
        });
      }
      const confirmations = own ? (data.confirmations ?? []) : [];
      if (text.includes('FROM buoh_api.research_confirmations c')) {
        queries.push(`confirmation ${String(account)} ${String(values[1])}`);
        const found = confirmations.find((row) => row.search_id === values[1]);
        return Promise.resolve({
          rows:
            found === undefined
              ? []
              : [
                  {
                    confirmation_id: found.confirmation_id,
                    search_id: found.search_id,
                    spec_jcs: found.spec_jcs,
                    dataset_set_id: `sha256:${'d'.repeat(64)}`,
                    set_jcs: '{}',
                    manifests_jcs: '[]',
                    registered_at_utc: found.registered_at_utc,
                  },
                ],
        });
      }
      if (text.includes('FROM buoh_api.research_confirmation_summaries')) {
        queries.push(`confirmation summary ${String(account)} ${String(values[1])}`);
        const found = confirmations.find((row) => row.confirmation_id === values[1]);
        return Promise.resolve({ rows: found?.summary == null ? [] : [found.summary] });
      }
      if (text.includes('LEFT JOIN buoh_api.research_search_summaries')) {
        queries.push(`list ${String(account)} ${String(values[1])}`);
        return Promise.resolve({ rows: searches.slice(0, Number(values[1])) });
      }
      if (text.includes('JOIN buoh_api.research_dataset_sets')) {
        queries.push(`search ${String(account)} ${String(values[1])}`);
        const found = searches.find((row) => row.search_id === values[1]);
        return Promise.resolve({
          rows:
            found === undefined
              ? []
              : [
                  {
                    ...found,
                    dataset_set_id: `sha256:${'d'.repeat(64)}`,
                    set_jcs: '{}',
                    manifests_jcs: '[]',
                  },
                ],
        });
      }
      if (text.includes('FROM buoh_api.research_search_summaries')) {
        queries.push(`summary ${String(account)} ${String(values[1])}`);
        const found = searches.find((row) => row.search_id === values[1]);
        return Promise.resolve({
          rows:
            found?.summary_jcs == null
              ? []
              : [
                  {
                    summary_id: found.summary_id,
                    summary_jcs: found.summary_jcs,
                    summarized_at_utc: found.summarized_at_utc,
                  },
                ],
        });
      }
      const backtests = own ? (data.backtests ?? []) : [];
      if (text.includes("window_role = 'validation' AND variant IS NULL")) {
        queries.push(`validations ${String(account)} ${String(values[1])} ${String(values[2])}`);
        return Promise.resolve({
          rows: backtests
            .filter(
              (row) =>
                row.search_id === values[1] &&
                row.window_role === 'validation' &&
                row.variant === null,
            )
            .sort((a, b) =>
              a.registered_at_utc !== b.registered_at_utc
                ? a.registered_at_utc < b.registered_at_utc
                  ? 1
                  : -1
                : a.backtest_id < b.backtest_id
                  ? 1
                  : -1,
            )
            .slice(0, Number(values[2])),
        });
      }
      if (text.includes('FROM buoh_api.research_backtests') && text.includes('ORDER BY')) {
        queries.push(`backtests ${String(account)} ${String(values[1])}`);
        return Promise.resolve({ rows: backtests.slice(0, Number(values[1])) });
      }
      if (text.includes('FROM buoh_api.research_backtests')) {
        queries.push(`backtest ${String(account)} ${String(values[1])}`);
        return Promise.resolve({ rows: backtests.filter((row) => row.backtest_id === values[1]) });
      }
      return Promise.reject(new Error(`consulta inesperada: ${text}`));
    },
  };
  return { pool: pool as never, queries };
}

const SEARCH: SearchRow = {
  search_id: FIXTURE.search_id,
  spec_jcs: canonicalJson(FIXTURE.spec),
  registered_at_utc: '2026-11-23T00:00:00.000Z',
  summary_id: SUMMARY_ID,
  summary_jcs: canonicalJson(FIXTURE.summary),
  summarized_at_utc: '2026-11-25T00:00:00.000Z',
};

/** La repetición del ejemplo: la validación sin variante, con su paridad. */
const BACKTEST_ROW: BacktestRow = {
  backtest_id: `sha256:${SPEC_SHA256}`,
  search_id: FIXTURE.search_id,
  confirmation_id: null,
  strategy_version_id: BACKTEST.spec.strategy_version_id,
  window_role: 'validation',
  variant: null,
  result_sha256: RESULT_SHA256,
  result_logical_sha256: 'e'.repeat(64),
  status: 'completed',
  error_code: null,
  parity: 'match',
  registered_at_utc: '2026-12-05T10:00:00.000Z',
};
/** Una fallida, de otro backtest, cuyo BacktestSpec no está en el ejemplo. */
const FAILED_ROW: BacktestRow = {
  ...BACKTEST_ROW,
  backtest_id: BACKTEST.failed.backtest_id,
  result_sha256: FAILED_SHA256,
  status: 'failed',
  error_code: 'interrupted',
  parity: 'not_compared',
  registered_at_utc: '2026-12-05T09:00:00.000Z',
};

/** El BacktestSpec y los resultados del ejemplo en `permanente/`, con su JCS. */
function putBacktests(bucket: ReturnType<typeof memoryBucket>): void {
  bucket.put(`permanente/${SPEC_SHA256}`, encode(canonicalJson(BACKTEST.spec)), NOW);
  bucket.put(`permanente/${RESULT_SHA256}`, encode(canonicalJson(BACKTEST.result)), NOW);
  bucket.put(`permanente/${FAILED_SHA256}`, encode(canonicalJson(BACKTEST.failed)), NOW);
}

function appWith(
  options: {
    readonly bucket?: ReturnType<typeof memoryBucket> | null;
    readonly pool?: ReturnType<typeof fakePool>;
    readonly laboratory?: ResearchLaboratory | null;
    readonly ready?: boolean;
  } = {},
) {
  const calls: string[] = [];
  const bucket = options.bucket === undefined ? memoryBucket() : options.bucket;
  const pool =
    options.pool ?? fakePool({ credential: true, searches: [SEARCH], backtests: [BACKTEST_ROW] });
  const laboratory =
    options.laboratory === undefined
      ? createResearchLaboratory({
          ...NO_READER,
          pool: pool.pool,
          objects: bucket === null ? null : bucket.store,
          clock: () => NOW,
        })
      : (options.laboratory ?? undefined);
  const built = testApp(
    apiRoutes(
      routeDeps({
        readiness: { isReady: () => options.ready ?? true },
        sessions: fakeSessions(calls),
        ...(laboratory === undefined ? {} : { laboratory }),
      }),
    ),
  );
  return { ...built, calls, bucket, pool };
}

function expectError(response: LightMyRequestResponse, status: number, code: string): void {
  expect(response.statusCode).toBe(status);
  expect(apiErrorSchema.parse(response.json()).error.code).toBe(code);
  for (const [name, value] of Object.entries(EXPECTED_JSON_HEADERS)) {
    expect(response.headers[name], name).toBe(value);
  }
}

const statusBytes = (status: unknown) => encode(canonicalJson(status as never));
const MOTOR = '/api/v1/laboratorio/motor';
const BUSQUEDAS = '/api/v1/laboratorio/busquedas';
const INFORMES = '/api/v1/laboratorio/informes';
const BACKTESTS = '/api/v1/laboratorio/backtests';
const BACKTEST_URL = `${BACKTESTS}/${BACKTEST_ROW.backtest_id}`;
const REPETICIONES = (page: number | string, searchId = FIXTURE.search_id) =>
  `${BUSQUEDAS}/${searchId}/repeticiones?page=${String(page)}`;
const FINALISTS_URL = `${BUSQUEDAS}/${FIXTURE.search_id}/finalistas`;

describe('las rutas del Laboratorio: sesión, CSRF y espera (ADR-0019 §2 y §4)', () => {
  const urls = [
    MOTOR,
    BUSQUEDAS,
    `${BUSQUEDAS}/${FIXTURE.search_id}`,
    FINALISTS_URL,
    INFORMES,
    `${INFORMES}/${REPORT_SHA256}`,
    REPETICIONES(1),
    BACKTEST_URL,
  ];

  it('sin sesión responden unauthenticated sin leer nada', async () => {
    for (const url of urls) {
      const { app, calls, bucket, pool } = appWith();
      expectError(await app.inject({ method: 'GET', url }), 401, 'unauthenticated');
      expect(calls).toEqual(['authenticate']);
      expect(bucket?.reads).toEqual([]);
      expect(pool.queries).toEqual([]);
    }
  });

  it('renuevan la inactividad solo con el token CSRF, y la línea del registro lleva la cuenta', async () => {
    const { bucket } = appWith();
    bucket?.put(LABORATORY_REPORT_PREFIX + REPORT_SHA256, statusBytes(FIXTURE.report), NOW);
    if (bucket) putBacktests(bucket);
    for (const url of urls) {
      const plain = appWith({ bucket });
      const response = await plain.app.inject({ method: 'GET', url, headers: COOKIE });
      expect(response.statusCode, url).toBe(200);
      expect(plain.calls).toEqual(['authenticate']);
      expect(plain.lines.at(-1)).toMatchObject({
        event: 'api_request',
        status: 200,
        request_id: testRequestId(1),
        account_id: ACCOUNT,
      });
      const owner = appWith({ bucket });
      await owner.app.inject({ method: 'GET', url, headers: { ...COOKIE, 'x-csrf-token': CSRF } });
      expect(owner.calls).toEqual(['authenticate', 'renewActivity']);
    }
  });

  it('sin las migraciones o sin el Laboratorio responden not_ready, y sin el token de R2 solo el estado, las finalistas, los informes y una repetición', async () => {
    for (const url of urls) {
      const waiting = appWith({ ready: false });
      expectError(
        await waiting.app.inject({ method: 'GET', url, headers: COOKIE }),
        503,
        'not_ready',
      );
      expect(waiting.calls).toEqual([]);
      const without = appWith({ laboratory: null });
      expectError(
        await without.app.inject({ method: 'GET', url, headers: COOKIE }),
        503,
        'not_ready',
      );
    }
    for (const url of urls) {
      const noToken = appWith({ bucket: null });
      const response = await noToken.app.inject({ method: 'GET', url, headers: COOKIE });
      if ((url.startsWith(BUSQUEDAS) && url !== FINALISTS_URL) || url === BACKTESTS) {
        expect(response.statusCode, url).toBe(200);
      } else {
        expectError(response, 503, 'not_ready');
      }
    }
    // Sin el token, una repetición y las finalistas responden not_ready antes de leer PostgreSQL,
    // también de una que la cuenta no tiene.
    for (const url of [
      BACKTEST_URL,
      `${BACKTESTS}/sha256:${'8'.repeat(64)}`,
      FINALISTS_URL,
      `${BUSQUEDAS}/sha256:${'8'.repeat(64)}/finalistas`,
    ]) {
      const noToken = appWith({ bucket: null });
      expectError(
        await noToken.app.inject({ method: 'GET', url, headers: COOKIE }),
        503,
        'not_ready',
      );
      expect(noToken.pool.queries, url).toEqual([]);
    }
  });

  it('no admiten parámetros de consulta, y un identificador mal formado es invalid_request sin leer nada', async () => {
    for (const url of [
      `${MOTOR}?x=1`,
      `${BUSQUEDAS}?limit=5`,
      `${INFORMES}?x=1`,
      `${BUSQUEDAS}/${FIXTURE.search_id.slice(7)}`,
      `${BUSQUEDAS}/sha256:${'A'.repeat(64)}`,
      `${BUSQUEDAS}/${FIXTURE.search_id.slice(7)}/finalistas`,
      `${FINALISTS_URL}?x=1`,
      `${INFORMES}/sha256:${REPORT_SHA256}`,
      `${INFORMES}/${REPORT_SHA256.toUpperCase()}`,
      `${INFORMES}/${REPORT_SHA256}0`,
      `${BACKTESTS}/${SPEC_SHA256}`,
      `${BACKTEST_URL}?x=1`,
      `${BACKTESTS}/sha256:${SPEC_SHA256.toUpperCase()}`,
    ]) {
      const { app, bucket, pool } = appWith();
      expectError(
        await app.inject({ method: 'GET', url, headers: COOKIE }),
        400,
        'invalid_request',
      );
      expect(bucket?.reads).toEqual([]);
      expect(pool.queries).toEqual([]);
    }
  });

  it('si PostgreSQL no responde, postgres_unavailable sin el mensaje; si R2 no responde, storage_unavailable', async () => {
    const failure = Object.assign(new Error('connect ECONNREFUSED dpg-sintetico:5432'), {
      code: 'ECONNREFUSED',
    });
    for (const url of urls) {
      const { app, lines } = appWith({ pool: fakePool({ failure }) });
      expectError(
        await app.inject({ method: 'GET', url, headers: COOKIE }),
        503,
        'postgres_unavailable',
      );
      expect(JSON.stringify(lines)).not.toContain('dpg-sintetico');
    }
    for (const url of [MOTOR, INFORMES, `${INFORMES}/${REPORT_SHA256}`, BACKTEST_URL]) {
      const bucket = memoryBucket();
      bucket.fail(Object.assign(new Error('r2-sintetico no responde'), { name: 'TimeoutError' }));
      const { app, lines } = appWith({ bucket });
      expectError(
        await app.inject({ method: 'GET', url, headers: COOKIE }),
        503,
        'storage_unavailable',
      );
      expect(JSON.stringify(lines)).not.toContain('r2-sintetico');
    }
  });
});

describe('GET /api/v1/laboratorio/motor: lo más nuevo del motor (ADR-0027 §6)', () => {
  async function engine(bucket: ReturnType<typeof memoryBucket>, credential = true) {
    const { app } = appWith({ bucket, pool: fakePool({ credential }) });
    const response = await app.inject({ method: 'GET', url: MOTOR, headers: COOKIE });
    expect(response.statusCode).toBe(200);
    return laboratoryEngineSchema.parse(response.json());
  }
  const FOLDERS = `folders ${LABORATORY_NOTE_PREFIX} ${String(LABORATORY_LIST_MAX_OBJECTS)}`;
  const STATUSES = `list ${LABORATORY_STATUS_PREFIX} ${String(LABORATORY_LIST_MAX_OBJECTS)}`;
  const noteKey = (hour: string, name: string) => `${LABORATORY_NOTE_PREFIX}${hour}/${name}`;
  const hourList = (hour: string) =>
    `list ${LABORATORY_NOTE_PREFIX}${hour}/ ${String(LABORATORY_LIST_MAX_OBJECTS)}`;
  const getOf = (key: string) => `get ${key} ${String(RESEARCH_DOCUMENT_MAX_BYTES)}`;
  const otherNote = (written: string) => {
    const bytes = statusBytes({ ...FIXTURE.note, written_at_utc: written });
    return { bytes, name: sha256Hex(bytes) };
  };

  describe('la nota de cada minuto', () => {
    it('la más nueva de la última hora, por la hora de R2: dos listados y una lectura', async () => {
      const bucket = memoryBucket();
      const older = otherNote('2026-11-24T12:00:30.000Z');
      // La carpeta anterior no cuenta, aunque R2 guardara algo suyo más tarde.
      bucket.put(noteKey('2026-12-05T13', older.name), older.bytes, NOW);
      bucket.put(noteKey('2026-12-05T14', older.name), older.bytes, NOW - 120_000);
      bucket.put(noteKey('2026-12-05T14', NOTE_SHA256), statusBytes(FIXTURE.note), NOW - 60_000);
      // Lo que no se llama por un SHA-256, o va más hondo, no cuenta; ni una carpeta que no es una hora.
      bucket.put(noteKey('2026-12-05T14', 'leeme.txt'), encode('{}'), NOW);
      bucket.put(noteKey('2026-12-05T14', `sub/${'f'.repeat(64)}`), encode('{}'), NOW);
      bucket.put(noteKey('2026-12-05T99', 'e'.repeat(64)), encode('{}'), NOW);
      bucket.put(noteKey('ultima', 'e'.repeat(64)), encode('{}'), NOW);
      bucket.put(`${LABORATORY_NOTE_PREFIX}${'e'.repeat(64)}`, encode('{}'), NOW);
      // Un estado de cada hora más nuevo no se mira con una nota de menos de 5 minutos.
      bucket.put(LABORATORY_STATUS_PREFIX + STATUS_SHA256, statusBytes(FIXTURE.status), NOW);
      expect(await engine(bucket)).toEqual({
        read_at_utc: '2026-12-05T15:00:00.000Z',
        latest: {
          source: 'note',
          hour: '2026-12-05T14',
          object_sha256: NOTE_SHA256,
          stored_at_utc: '2026-12-05T14:59:00.000Z',
          note: FIXTURE.note,
        },
        too_many_objects: false,
        future_notes: false,
        datasets: null,
      });
      expect(bucket.reads).toEqual([
        FOLDERS,
        hourList('2026-12-05T14'),
        getOf(noteKey('2026-12-05T14', NOTE_SHA256)),
      ]);
    });

    it('una carpeta que empieza más de 5 minutos después de la hora de la API no cuenta y se señala', async () => {
      const bucket = memoryBucket();
      bucket.put(noteKey('2026-12-05T14', NOTE_SHA256), statusBytes(FIXTURE.note), NOW - 60_000);
      bucket.put(noteKey('2026-12-05T16', 'e'.repeat(64)), encode('{}'), NOW);
      bucket.put(noteKey('2027-01-01T00', 'e'.repeat(64)), encode('{}'), NOW);
      const result = await engine(bucket);
      expect(result).toMatchObject({ future_notes: true, too_many_objects: false });
      expect(result.latest).toMatchObject({ source: 'note', hour: '2026-12-05T14' });
      expect(bucket.reads).not.toContain(hourList('2026-12-05T16'));

      // Con 5 minutos justos todavía cuenta; un milisegundo antes, ya no.
      const edge = memoryBucket();
      const at = (ms: number) =>
        createResearchLaboratory({
          ...NO_READER,
          pool: fakePool({ credential: true }).pool,
          objects: edge.store,
          clock: () => ms,
        }).engine(SESSION);
      edge.put(noteKey('2026-12-05T15', NOTE_SHA256), statusBytes(FIXTURE.note), NOW - 300_000);
      const start = NOW - LABORATORY_NOTE_FRESH_MS;
      expect(await at(start)).toMatchObject({
        latest: { source: 'note', hour: '2026-12-05T15' },
        future_notes: false,
      });
      expect(await at(start - 1)).toMatchObject({ latest: null, future_notes: true });
    });

    it('si la nota más nueva no vale, note es null, sin buscar otra anterior', async () => {
      const good = statusBytes(FIXTURE.note);
      const badNote = { ...FIXTURE.note, disk: { used_bytes: 2, total_bytes: 1 } };
      const notJcs = encode(JSON.stringify(FIXTURE.note, null, 1));
      const cases: [string, Uint8Array][] = [
        ['a'.repeat(64), good],
        [sha256Hex(notJcs), notJcs],
        [sha256Hex(statusBytes(badNote)), statusBytes(badNote)],
        // Un estado de cada hora en la carpeta de las notas tampoco es una nota.
        [STATUS_SHA256, statusBytes(FIXTURE.status)],
      ];
      for (const [name, bytes] of cases) {
        const bucket = memoryBucket();
        bucket.put(noteKey('2026-12-05T14', NOTE_SHA256), good, NOW - 120_000);
        bucket.put(noteKey('2026-12-05T14', name), bytes, NOW - 60_000);
        expect((await engine(bucket)).latest, name).toEqual({
          source: 'note',
          hour: '2026-12-05T14',
          object_sha256: name,
          stored_at_utc: '2026-12-05T14:59:00.000Z',
          note: null,
        });
        expect(bucket.reads.filter((read) => read.startsWith('get'))).toHaveLength(1);
      }
    });

    it('con una nota de más de 5 minutos, el estado de cada hora si es más nuevo, y si no, la nota', async () => {
      const status = statusBytes(FIXTURE.status);
      const note = statusBytes(FIXTURE.note);
      const stale = NOW - LABORATORY_NOTE_FRESH_MS - 1;
      // El estado es más nuevo: se lee solo él, con tres listados.
      const newer = memoryBucket();
      newer.put(noteKey('2026-12-05T14', NOTE_SHA256), note, stale);
      newer.put(LABORATORY_STATUS_PREFIX + STATUS_SHA256, status, stale + 1);
      expect((await engine(newer)).latest).toEqual({
        source: 'status',
        object_sha256: STATUS_SHA256,
        stored_at_utc: new Date(stale + 1).toISOString(),
        status: FIXTURE.status,
      });
      expect(newer.reads).toEqual([
        FOLDERS,
        hourList('2026-12-05T14'),
        STATUSES,
        getOf(LABORATORY_STATUS_PREFIX + STATUS_SHA256),
      ]);
      // Con la misma hora de R2 o más vieja, la nota.
      for (const statusAt of [stale, stale - 3_600_000]) {
        const older = memoryBucket();
        older.put(noteKey('2026-12-05T14', NOTE_SHA256), note, stale);
        older.put(LABORATORY_STATUS_PREFIX + STATUS_SHA256, status, statusAt);
        expect((await engine(older)).latest).toMatchObject({
          source: 'note',
          object_sha256: NOTE_SHA256,
        });
        expect(older.reads).toEqual([
          FOLDERS,
          hourList('2026-12-05T14'),
          STATUSES,
          getOf(noteKey('2026-12-05T14', NOTE_SHA256)),
        ]);
      }
      // Con 5 minutos justos, la nota todavía es reciente y no se listan los estados.
      const fresh = memoryBucket();
      fresh.put(noteKey('2026-12-05T14', NOTE_SHA256), note, NOW - LABORATORY_NOTE_FRESH_MS);
      fresh.put(LABORATORY_STATUS_PREFIX + STATUS_SHA256, status, NOW);
      expect((await engine(fresh)).latest).toMatchObject({ source: 'note' });
      expect(fresh.reads).not.toContain(STATUSES);
    });

    it('con demasiadas carpetas, o demasiadas notas en la última hora, latest es null sin leer', async () => {
      const folders = memoryBucket();
      for (let index = 0; index <= LABORATORY_LIST_MAX_OBJECTS; index += 1) {
        const hour = new Date(NOW - index * 3_600_000).toISOString().slice(0, 13);
        folders.put(noteKey(hour, 'e'.repeat(64)), encode('{}'), NOW);
      }
      expect(await engine(folders)).toMatchObject({ latest: null, too_many_objects: true });
      expect(folders.reads).toEqual([FOLDERS]);

      const notes = memoryBucket();
      for (let index = 0; index <= LABORATORY_LIST_MAX_OBJECTS; index += 1) {
        notes.put(
          noteKey('2026-12-05T14', index.toString(16).padStart(64, '0')),
          encode('{}'),
          NOW,
        );
      }
      expect(await engine(notes)).toMatchObject({ latest: null, too_many_objects: true });
      expect(notes.reads.filter((read) => read.startsWith('get'))).toEqual([]);
    });

    it('guarda la última lectura 20 segundos, también la que no terminó, y no guarda un fallo', async () => {
      const bucket = memoryBucket();
      bucket.put(noteKey('2026-12-05T14', NOTE_SHA256), statusBytes(FIXTURE.note), NOW);
      let now = NOW;
      const laboratory = createResearchLaboratory({
        ...NO_READER,
        pool: fakePool({ credential: true }).pool,
        objects: bucket.store,
        clock: () => now,
      });
      const [first, second] = await Promise.all([
        laboratory.engine(SESSION),
        laboratory.engine(SESSION),
      ]);
      expect(second).toEqual(first);
      expect(bucket.reads).toHaveLength(3);
      now = NOW + LABORATORY_ENGINE_CACHE_MS - 1;
      expect(await laboratory.engine(SESSION)).toEqual(first);
      expect(bucket.reads).toHaveLength(3);
      now = NOW + LABORATORY_ENGINE_CACHE_MS;
      const third = await laboratory.engine(SESSION);
      expect(third.read_at_utc).toBe(new Date(now).toISOString());
      expect(bucket.reads).toHaveLength(6);
      // Un reloj que vuelve atrás no usa la guardada.
      now -= 1;
      await laboratory.engine(SESSION);
      expect(bucket.reads).toHaveLength(9);

      // La hora se lee después de la consulta de la cuenta: dos peticiones que la terminan en otro
      // orden comparten una lectura.
      const answers: (() => void)[] = [];
      const slowPool = {
        query: () =>
          new Promise((resolve) => {
            answers.push(() => {
              resolve({ rows: [{ found: true }] });
            });
          }),
      };
      let tick = NOW;
      const ordered = memoryBucket();
      ordered.put(noteKey('2026-12-05T14', NOTE_SHA256), statusBytes(FIXTURE.note), NOW);
      const crossed = createResearchLaboratory({
        ...NO_READER,
        pool: slowPool as never,
        objects: ordered.store,
        clock: () => (tick += 1),
      });
      const early = crossed.engine(SESSION);
      const late = crossed.engine(SESSION);
      answers[1]?.();
      const lateResult = await late;
      answers[0]?.();
      expect(await early).toEqual(lateResult);
      expect(ordered.reads).toHaveLength(3);

      // La guardada no se la lleva una cuenta sin la credencial: la regla de cuenta va antes.
      const stranger = { ...SESSION, accountId: '01900000-0000-7000-8000-00000000a002' };
      expect(await laboratory.engine(stranger)).toEqual({
        read_at_utc: new Date(now).toISOString(),
        latest: null,
        too_many_objects: false,
        future_notes: false,
        datasets: null,
      });
      expect(bucket.reads).toHaveLength(9);

      const failing = memoryBucket();
      failing.fail(Object.assign(new Error('sin respuesta'), { name: 'TimeoutError' }));
      const flaky = createResearchLaboratory({
        ...NO_READER,
        pool: fakePool({ credential: true }).pool,
        objects: failing.store,
        clock: () => NOW,
      });
      await expect(flaky.engine(SESSION)).rejects.toThrow();
      await expect(flaky.engine(SESSION)).rejects.toThrow();
      expect(failing.reads).toEqual([FOLDERS, FOLDERS]);
    });
  });

  describe('el estado de cada hora, sin notas', () => {
    it('el más nuevo por la hora de R2, con su nombre y su estado, lee solo ese objeto', async () => {
      const bucket = memoryBucket();
      const older = { ...FIXTURE.status, written_at_utc: '2026-11-24T11:00:00.000Z' };
      const olderBytes = statusBytes(older);
      bucket.put(LABORATORY_STATUS_PREFIX + sha256Hex(olderBytes), olderBytes, NOW - 7_200_000);
      bucket.put(
        LABORATORY_STATUS_PREFIX + STATUS_SHA256,
        statusBytes(FIXTURE.status),
        NOW - 3_600_000,
      );
      // Lo demás de `estado/` y lo que no se llama por un SHA-256 no cuenta.
      bucket.put(`estado/${'e'.repeat(64)}`, encode('{}'), NOW);
      bucket.put(`${LABORATORY_STATUS_PREFIX}leeme.txt`, encode('{}'), NOW);
      bucket.put(`${LABORATORY_STATUS_PREFIX}sub/${'f'.repeat(64)}`, encode('{}'), NOW);
      expect(await engine(bucket)).toEqual({
        read_at_utc: '2026-12-05T15:00:00.000Z',
        latest: {
          source: 'status',
          object_sha256: STATUS_SHA256,
          stored_at_utc: '2026-12-05T14:00:00.000Z',
          status: FIXTURE.status,
        },
        too_many_objects: false,
        future_notes: false,
        datasets: null,
      });
      expect(bucket.reads).toEqual([
        FOLDERS,
        STATUSES,
        getOf(`${LABORATORY_STATUS_PREFIX}${STATUS_SHA256}`),
      ]);
    });

    it('con la misma hora de R2 decide el nombre menor, como el motor', async () => {
      const bucket = memoryBucket();
      const later = { ...FIXTURE.status, written_at_utc: '2026-11-24T12:30:00.000Z' };
      const laterBytes = statusBytes(later);
      const names = [STATUS_SHA256, sha256Hex(laterBytes)].sort();
      bucket.put(LABORATORY_STATUS_PREFIX + STATUS_SHA256, statusBytes(FIXTURE.status), NOW);
      bucket.put(LABORATORY_STATUS_PREFIX + sha256Hex(laterBytes), laterBytes, NOW);
      expect((await engine(bucket)).latest?.object_sha256).toBe(names[0]);
    });

    it('si el más nuevo no vale, status es null, sin buscar otro anterior', async () => {
      const good = statusBytes(FIXTURE.status);
      const badStatus = { ...FIXTURE.status, disk: { used_bytes: 2, total_bytes: 1 } };
      const notJcs = encode(JSON.stringify(FIXTURE.status, null, 1));
      const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...good]);
      const cases: [string, Uint8Array][] = [
        // Su nombre no es el SHA-256 de sus bytes.
        ['a'.repeat(64), good],
        // Bytes que no son JSON, ni UTF-8.
        [sha256Hex(encode('no es json')), encode('no es json')],
        [sha256Hex(new Uint8Array([0xff])), new Uint8Array([0xff])],
        // JSON que no es el JCS del estado, ni con un BOM delante.
        [sha256Hex(notJcs), notJcs],
        [sha256Hex(withBom), withBom],
        // Un estado que no cumple su contrato, o que es otro documento, como una nota.
        [sha256Hex(statusBytes(badStatus)), statusBytes(badStatus)],
        [REPORT_SHA256, statusBytes(FIXTURE.report)],
        [NOTE_SHA256, statusBytes(FIXTURE.note)],
      ];
      for (const [name, bytes] of cases) {
        const bucket = memoryBucket();
        bucket.put(LABORATORY_STATUS_PREFIX + STATUS_SHA256, good, NOW - 3_600_000);
        bucket.put(LABORATORY_STATUS_PREFIX + name, bytes, NOW);
        const result = await engine(bucket);
        expect(result.latest, name).toEqual({
          source: 'status',
          object_sha256: name,
          stored_at_utc: '2026-12-05T15:00:00.000Z',
          status: null,
        });
        expect(bucket.reads.filter((read) => read.startsWith('get'))).toHaveLength(1);
      }
      // Uno de más de 1 MiB no se lee entero.
      const bucket = memoryBucket();
      const big = new Uint8Array(RESEARCH_DOCUMENT_MAX_BYTES + 1);
      bucket.put(LABORATORY_STATUS_PREFIX + 'b'.repeat(64), big, NOW);
      expect((await engine(bucket)).latest).toMatchObject({ source: 'status', status: null });
    });

    it('sin estados, con demasiados objetos o para una cuenta sin la credencial, latest es null', async () => {
      expect(await engine(memoryBucket())).toEqual({
        read_at_utc: '2026-12-05T15:00:00.000Z',
        latest: null,
        too_many_objects: false,
        future_notes: false,
        datasets: null,
      });
      const full = memoryBucket();
      for (let index = 0; index <= LABORATORY_LIST_MAX_OBJECTS; index += 1) {
        full.put(
          LABORATORY_STATUS_PREFIX + index.toString(16).padStart(64, '0'),
          encode('{}'),
          NOW,
        );
      }
      expect(await engine(full)).toMatchObject({ latest: null, too_many_objects: true });
      expect(full.reads.filter((read) => read.startsWith('get'))).toEqual([]);

      const stranger = memoryBucket();
      stranger.put(LABORATORY_STATUS_PREFIX + STATUS_SHA256, statusBytes(FIXTURE.status), NOW);
      stranger.put(noteKey('2026-12-05T14', NOTE_SHA256), statusBytes(FIXTURE.note), NOW);
      expect(await engine(stranger, false)).toEqual({
        read_at_utc: '2026-12-05T15:00:00.000Z',
        latest: null,
        too_many_objects: false,
        future_notes: false,
        datasets: null,
      });
      expect(stranger.reads).toEqual([]);
    });

    it('un objeto que desaparece entre el listado y la lectura cuenta como uno que no vale', async () => {
      for (const key of [
        LABORATORY_STATUS_PREFIX + STATUS_SHA256,
        noteKey('2026-12-05T14', NOTE_SHA256),
      ]) {
        const bucket = memoryBucket();
        bucket.put(key, encode('{}'), NOW);
        const store: LaboratoryObjects = {
          ...bucket.store,
          get: (missing) => Promise.reject(new ObjectReadError('not_found', missing)),
        };
        const laboratory = createResearchLaboratory({
          ...NO_READER,
          pool: fakePool({ credential: true }).pool,
          objects: store,
          clock: () => NOW,
        });
        const { latest } = await laboratory.engine(SESSION);
        expect(latest === null ? undefined : 'note' in latest ? latest.note : latest.status).toBe(
          null,
        );
      }
    });
  });
});

describe('GET /api/v1/laboratorio/motor: los datos que puede usar el motor (PR 2b de ADR-0027 §9)', () => {
  /** Una fila de `readResearchDatasets`, con la última verificación de cada modo. */
  let next = 0;
  function datasetRow(
    sequence: string,
    log: number,
    segments: readonly [number, number],
    span: {
      readonly ticks?: readonly [string, string];
      readonly candles?: readonly [string, string];
    },
    verification: 'both' | 'verify-only' | 'none' = 'both',
  ) {
    next += 1;
    return {
      dataset_id: `dataset-${String(next)}`,
      sequence,
      log_number: log,
      first_segment: segments[0],
      last_segment: segments[1],
      published_at_utc: '2026-12-01T00:00:00.000Z',
      manifest_object_uri: `s3://buoh-captura/datasets/${String(next)}/manifiesto.json`,
      manifest_document_sha256: 'a'.repeat(64),
      manifest_object_bytes_sha256: 'b'.repeat(64),
      event_from: span.ticks?.[0] ?? null,
      event_to: span.ticks?.[1] ?? null,
      candle_from: span.candles?.[0] ?? null,
      candle_to: span.candles?.[1] ?? null,
      verify_only: verification === 'none' ? null : 'passed',
      recompute: verification === 'both' ? 'passed' : null,
    };
  }
  /** Un pool de `buoh_api_lectura` falso: da `rows`, o rechaza con `rows`, y anota sus parámetros. */
  function fakeReader(rows: readonly unknown[] | Error) {
    const queries: (readonly unknown[])[] = [];
    const reader = {
      query: (_text: string, values: readonly unknown[]) => {
        queries.push(values);
        return rows instanceof Error ? Promise.reject(rows) : Promise.resolve({ rows });
      },
    };
    return { reader: reader as never, queries };
  }
  const EMPTY = { dataset_count: 0, from_utc: null, to_utc: null, intervals: [] };
  const interval = (
    first_log: number,
    last_log: number,
    dataset_count: number,
    from_utc: string | null,
    to_utc: string | null,
  ) => ({ first_log, last_log, dataset_count, from_utc, to_utc });

  it('cada secuencia del motor, por su nombre y también sin datasets: lo publicado y hasta dónde está verificada', async () => {
    const day = (date: string) => `${date}T00:00:00.000Z`;
    const { reader, queries } = fakeReader([
      // El tercero solo pasó un modo: corta el tramo y deja fuera el resto de su log; el log
      // siguiente, desde su segmento 0, empieza otro.
      datasetRow('lotes_historia_r_100', 1, [0, 9], {
        ticks: [day('2025-11-01'), day('2025-11-02')],
      }),
      datasetRow('lotes_historia_r_100', 1, [10, 19], {
        ticks: [day('2025-11-02'), day('2025-11-03')],
      }),
      datasetRow(
        'lotes_historia_r_100',
        1,
        [20, 29],
        { ticks: [day('2025-11-03'), day('2025-11-04')] },
        'verify-only',
      ),
      datasetRow('lotes_historia_r_100', 2, [0, 5], {
        ticks: [day('2025-11-04'), day('2025-11-05')],
      }),
      // Un log que falta también corta; el instante de una vela es su fin, su apertura y un minuto.
      datasetRow('lotes_historia_velas', 1, [0, 0], {
        candles: [day('2025-11-26'), '2025-11-26T23:59:00.000Z'],
      }),
      datasetRow('lotes_historia_velas', 3, [0, 0], {
        candles: [day('2025-11-28'), '2025-11-28T23:59:00.000Z'],
      }),
      // Sin ninguna verificación, el primero: deja fuera su log entero.
      datasetRow('R_100', 1, [0, 3], { ticks: [day('2026-11-01'), day('2026-11-02')] }, 'none'),
      datasetRow('R_100', 1, [4, 7], { ticks: [day('2026-11-02'), day('2026-11-03')] }),
      // Un tramo verificado que empieza en el log siguiente.
      datasetRow('frxXAUUSD', 1, [0, 0], { ticks: [day('2026-11-25'), day('2026-11-26')] }, 'none'),
      datasetRow('frxXAUUSD', 2, [0, 0], { ticks: [day('2026-11-26'), day('2026-11-27')] }),
      // Los registros, sin instantes.
      datasetRow('lotes_horarios', 1, [0, 0], {}),
    ]);
    const laboratory = createResearchLaboratory({
      pool: fakePool({ credential: true }).pool,
      reader,
      environment: 'production',
      objects: memoryBucket().store,
      clock: () => NOW,
      log: () => undefined,
    });
    const { app } = appWith({ laboratory });
    const response = await app.inject({ method: 'GET', url: MOTOR, headers: COOKIE });
    expect(response.statusCode).toBe(200);
    expect(laboratoryEngineSchema.parse(response.json()).datasets).toEqual({
      read_at_utc: '2026-12-05T15:00:00.000Z',
      sequences: [
        {
          sequence: 'R_100',
          data: 'ticks',
          dataset_count: 2,
          from_utc: day('2026-11-01'),
          to_utc: day('2026-11-03'),
          intervals: [],
        },
        {
          sequence: 'frxXAUUSD',
          data: 'ticks',
          dataset_count: 2,
          from_utc: day('2026-11-25'),
          to_utc: day('2026-11-27'),
          intervals: [interval(2, 2, 1, day('2026-11-26'), day('2026-11-27'))],
        },
        { sequence: 'lotes_cotizaciones', data: 'records', ...EMPTY },
        { sequence: 'lotes_historia_frxxauusd', data: 'ticks', ...EMPTY },
        { sequence: 'lotes_historia_horarios', data: 'records', ...EMPTY },
        { sequence: 'lotes_historia_horarios_b', data: 'records', ...EMPTY },
        {
          sequence: 'lotes_historia_r_100',
          data: 'ticks',
          dataset_count: 4,
          from_utc: day('2025-11-01'),
          to_utc: day('2025-11-05'),
          intervals: [
            interval(1, 1, 2, day('2025-11-01'), day('2025-11-03')),
            interval(2, 2, 1, day('2025-11-04'), day('2025-11-05')),
          ],
        },
        {
          sequence: 'lotes_historia_velas',
          data: 'candles',
          dataset_count: 2,
          from_utc: '2025-11-26T00:01:00.000Z',
          to_utc: day('2025-11-29'),
          intervals: [
            interval(1, 1, 1, '2025-11-26T00:01:00.000Z', day('2025-11-27')),
            interval(3, 3, 1, '2025-11-28T00:01:00.000Z', day('2025-11-29')),
          ],
        },
        {
          sequence: 'lotes_horarios',
          data: 'records',
          dataset_count: 1,
          from_utc: null,
          to_utc: null,
          intervals: [interval(1, 1, 1, null, null)],
        },
        { sequence: 'lotes_velas', data: 'candles', ...EMPTY },
      ],
    });
    // Del entorno de la API.
    expect(queries).toHaveLength(1);
    expect(queries[0]?.[1]).toBe('production');
  });

  it('guarda los datos 5 minutos, aparte de la nota, también un fallo, que da null sin tumbar la respuesta', async () => {
    const bucket = memoryBucket();
    bucket.put(
      `${LABORATORY_NOTE_PREFIX}2026-12-05T14/${NOTE_SHA256}`,
      statusBytes(FIXTURE.note),
      NOW,
    );
    const { reader, queries } = fakeReader([
      datasetRow('lotes_historia_r_100', 1, [0, 0], {
        ticks: ['2025-11-01T00:00:00.000Z', '2025-11-02T00:00:00.000Z'],
      }),
    ]);
    let now = NOW;
    const laboratory = createResearchLaboratory({
      pool: fakePool({ credential: true }).pool,
      reader,
      environment: 'test',
      objects: bucket.store,
      clock: () => now,
      log: () => undefined,
    });
    const [first] = await Promise.all([laboratory.engine(SESSION), laboratory.engine(SESSION)]);
    expect(queries).toHaveLength(1);
    expect(first.datasets?.read_at_utc).toBe('2026-12-05T15:00:00.000Z');
    // La nota se vuelve a leer a los 20 s; los datos, no.
    now = NOW + LABORATORY_ENGINE_CACHE_MS;
    const later = await laboratory.engine(SESSION);
    expect(later.read_at_utc).toBe(new Date(now).toISOString());
    expect(later.datasets).toEqual(first.datasets);
    now = NOW + LABORATORY_DATASETS_CACHE_MS - 1;
    await laboratory.engine(SESSION);
    expect(queries).toHaveLength(1);
    now = NOW + LABORATORY_DATASETS_CACHE_MS;
    expect((await laboratory.engine(SESSION)).datasets?.read_at_utc).toBe(
      new Date(now).toISOString(),
    );
    expect(queries).toHaveLength(2);

    // Con la base caída, como mucho una consulta cada 5 minutos, y una línea en el registro por
    // cada una que falla, con el código del error y nunca su mensaje (PR 3b de ADR-0027 §9).
    const timeout = Object.assign(new Error('canceling statement due to statement timeout'), {
      code: '57014',
    });
    const failing = fakeReader(timeout);
    const { lines, log } = memoryLog();
    let then = NOW;
    const flaky = createResearchLaboratory({
      pool: fakePool({ credential: true }).pool,
      reader: failing.reader,
      environment: 'test',
      objects: bucket.store,
      clock: () => then,
      log,
    });
    const answer = await flaky.engine(SESSION);
    expect(answer.datasets).toBeNull();
    expect(answer.latest).toMatchObject({ source: 'note', object_sha256: NOTE_SHA256 });
    expect(lines).toEqual([{ event: 'api_laboratory_datasets_failed', error: '57014' }]);
    then = NOW + LABORATORY_DATASETS_CACHE_MS - 1;
    expect((await flaky.engine(SESSION)).datasets).toBeNull();
    expect(failing.queries).toHaveLength(1);
    expect(lines).toHaveLength(1);
    then = NOW + LABORATORY_DATASETS_CACHE_MS;
    await flaky.engine(SESSION);
    expect(failing.queries).toHaveLength(2);
    expect(lines).toHaveLength(2);
    expect(JSON.stringify(lines)).not.toContain('statement timeout');
  });

  it('sin el pool de lectura, o para una cuenta sin la credencial, datasets es null sin consultar la base', async () => {
    const { reader, queries } = fakeReader([]);
    const { lines, log } = memoryLog();
    const stranger = createResearchLaboratory({
      pool: fakePool({ credential: false }).pool,
      reader,
      environment: 'test',
      objects: memoryBucket().store,
      clock: () => NOW,
      log,
    });
    expect((await stranger.engine(SESSION)).datasets).toBeNull();
    expect(queries).toEqual([]);
    const withoutReader = createResearchLaboratory({
      ...NO_READER,
      pool: fakePool({ credential: true }).pool,
      objects: memoryBucket().store,
      clock: () => NOW,
      log,
    });
    expect((await withoutReader.engine(SESSION)).datasets).toBeNull();
    // No es un fallo de la lectura: no deja línea en el registro.
    expect(lines).toEqual([]);
  });
});

describe('GET /api/v1/laboratorio/informes y /informes/{id}: los informes semanales', () => {
  it('la lista da los nombres del más nuevo al más viejo, sin leerlos, con su tope', async () => {
    const bucket = memoryBucket();
    bucket.put(LABORATORY_REPORT_PREFIX + 'a'.repeat(64), encode('{}'), NOW - 2 * 604_800_000);
    bucket.put(LABORATORY_REPORT_PREFIX + REPORT_SHA256, statusBytes(FIXTURE.report), NOW);
    bucket.put(`permanente/${'c'.repeat(64)}`, encode('{}'), NOW);
    const { app } = appWith({ bucket });
    const response = await app.inject({ method: 'GET', url: INFORMES, headers: COOKIE });
    expect(laboratoryReportsSchema.parse(response.json())).toEqual({
      reports: [
        { object_sha256: REPORT_SHA256, stored_at_utc: '2026-12-05T15:00:00.000Z' },
        { object_sha256: 'a'.repeat(64), stored_at_utc: '2026-11-21T15:00:00.000Z' },
      ],
      truncated: false,
      too_many_objects: false,
    });
    expect(bucket.reads).toEqual([
      `list ${LABORATORY_REPORT_PREFIX} ${String(LABORATORY_LIST_MAX_OBJECTS)}`,
    ]);

    const many = memoryBucket();
    for (let index = 0; index <= LABORATORY_REPORTS_MAX; index += 1) {
      many.put(
        LABORATORY_REPORT_PREFIX + index.toString(16).padStart(64, '0'),
        encode('{}'),
        NOW - index * 604_800_000,
      );
    }
    const cut = await appWith({ bucket: many }).app.inject({
      method: 'GET',
      url: INFORMES,
      headers: COOKIE,
    });
    const reports = laboratoryReportsSchema.parse(cut.json());
    expect(reports.reports).toHaveLength(LABORATORY_REPORTS_MAX);
    expect(reports.truncated).toBe(true);
    expect(reports.reports[0]?.object_sha256).toBe('0'.repeat(64));
    // Con exactamente su tope, no se corta: el más viejo sale último.
    many.objects.delete(
      LABORATORY_REPORT_PREFIX + LABORATORY_REPORTS_MAX.toString(16).padStart(64, '0'),
    );
    const exact = laboratoryReportsSchema.parse(
      (
        await appWith({ bucket: many }).app.inject({
          method: 'GET',
          url: INFORMES,
          headers: COOKIE,
        })
      ).json(),
    );
    expect(exact.reports).toHaveLength(LABORATORY_REPORTS_MAX);
    expect(exact.truncated).toBe(false);
    expect(exact.reports.at(-1)?.object_sha256).toBe(
      (LABORATORY_REPORTS_MAX - 1).toString(16).padStart(64, '0'),
    );
  });

  it('la lista está vacía para una cuenta sin la credencial, y con too_many_objects si pasa del tope', async () => {
    const bucket = memoryBucket();
    bucket.put(LABORATORY_REPORT_PREFIX + REPORT_SHA256, statusBytes(FIXTURE.report), NOW);
    const stranger = appWith({ bucket, pool: fakePool({ credential: false }) });
    const response = await stranger.app.inject({ method: 'GET', url: INFORMES, headers: COOKIE });
    expect(response.json()).toEqual({ reports: [], truncated: false, too_many_objects: false });
    expect(bucket.reads).toEqual([]);

    const full = memoryBucket();
    for (let index = 0; index <= LABORATORY_LIST_MAX_OBJECTS; index += 1) {
      full.put(LABORATORY_REPORT_PREFIX + index.toString(16).padStart(64, '0'), encode('{}'), NOW);
    }
    const over = await appWith({ bucket: full }).app.inject({
      method: 'GET',
      url: INFORMES,
      headers: COOKIE,
    });
    expect(over.json()).toEqual({ reports: [], truncated: false, too_many_objects: true });
  });

  it('un informe se lee por su nombre en permanente/informes/, validado; si no vale, report es null', async () => {
    const bucket = memoryBucket();
    bucket.put(LABORATORY_REPORT_PREFIX + REPORT_SHA256, statusBytes(FIXTURE.report), NOW);
    bucket.put(LABORATORY_REPORT_PREFIX + STATUS_SHA256, statusBytes(FIXTURE.status), NOW);
    bucket.put(LABORATORY_REPORT_PREFIX + 'c'.repeat(64), statusBytes(FIXTURE.report), NOW);
    const { app } = appWith({ bucket });
    const good = await app.inject({
      method: 'GET',
      url: `${INFORMES}/${REPORT_SHA256}`,
      headers: COOKIE,
    });
    expect(good.statusCode).toBe(200);
    expect(laboratoryReportSchema.parse(good.json())).toEqual({
      object_sha256: REPORT_SHA256,
      report: FIXTURE.report,
    });
    expect(bucket.reads).toEqual([
      `get ${LABORATORY_REPORT_PREFIX}${REPORT_SHA256} ${String(RESEARCH_DOCUMENT_MAX_BYTES)}`,
    ]);
    // Un estado no es un informe, y unos bytes con otro nombre no valen.
    for (const name of [STATUS_SHA256, 'c'.repeat(64)]) {
      const response = await app.inject({
        method: 'GET',
        url: `${INFORMES}/${name}`,
        headers: COOKIE,
      });
      expect(response.json()).toEqual({ object_sha256: name, report: null });
    }
  });

  it('un informe 1.1.0 se lee como uno 1.0.0, con sus reglas (ADR-0023 §14, precisión del PR del informe semanal)', async () => {
    // Calculado con Python, con el JCS de `research/python`.
    const sha256 = '59de4e6ccbf240673c97607ba3ca31ecfbbfe3c2305b716bb676b5c4ef48e7d9';
    expect(researchDocumentSha256(FIXTURE.report_1_1 as never)).toBe(sha256);
    const proposals = FIXTURE.report_1_1['proposals'] as Record<string, unknown>[];
    const late = {
      ...FIXTURE.report_1_1,
      proposals: [{ ...proposals[0], frozen_at_utc: '2026-11-30T00:00:00.000Z' }],
    };
    const lateSha256 = researchDocumentSha256(late);
    const bucket = memoryBucket();
    bucket.put(LABORATORY_REPORT_PREFIX + sha256, statusBytes(FIXTURE.report_1_1), NOW);
    bucket.put(LABORATORY_REPORT_PREFIX + lateSha256, statusBytes(late), NOW);
    const { app } = appWith({ bucket });
    const good = await app.inject({ method: 'GET', url: `${INFORMES}/${sha256}`, headers: COOKIE });
    expect(laboratoryReportSchema.parse(good.json())).toEqual({
      object_sha256: sha256,
      report: FIXTURE.report_1_1,
    });
    // Una congelación fuera de su semana no cumple las reglas del informe.
    const bad = await app.inject({
      method: 'GET',
      url: `${INFORMES}/${lateSha256}`,
      headers: COOKIE,
    });
    expect(bad.json()).toEqual({ object_sha256: lateSha256, report: null });
  });

  it('un informe que no existe, o de una cuenta sin la credencial, es not_found', async () => {
    const bucket = memoryBucket();
    bucket.put(LABORATORY_REPORT_PREFIX + REPORT_SHA256, statusBytes(FIXTURE.report), NOW);
    const { app } = appWith({ bucket });
    expectError(
      await app.inject({ method: 'GET', url: `${INFORMES}/${'d'.repeat(64)}`, headers: COOKIE }),
      404,
      'not_found',
    );
    const stranger = appWith({ bucket, pool: fakePool({ credential: false }) });
    expectError(
      await stranger.app.inject({
        method: 'GET',
        url: `${INFORMES}/${REPORT_SHA256}`,
        headers: COOKIE,
      }),
      404,
      'not_found',
    );
  });
});

describe('GET /api/v1/laboratorio/busquedas y /busquedas/{id}: las búsquedas de la cuenta', () => {
  it('la lista da el mercado, las ventanas y lo esencial del resumen de cada una, de la cuenta de la sesión', async () => {
    const unsummarized: SearchRow = {
      ...SEARCH,
      search_id: `sha256:${'9'.repeat(64)}`,
      registered_at_utc: '2026-11-22T00:00:00.000Z',
      summary_id: null,
      summary_jcs: null,
      summarized_at_utc: null,
    };
    const pool = fakePool({ credential: true, searches: [SEARCH, unsummarized] });
    const { app } = appWith({ pool });
    const response = await app.inject({ method: 'GET', url: BUSQUEDAS, headers: COOKIE });
    expect(laboratorySearchesSchema.parse(response.json())).toEqual({
      searches: [
        {
          search_id: FIXTURE.search_id,
          registered_at_utc: '2026-11-23T00:00:00.000Z',
          market: FIXTURE.spec.market,
          windows: FIXTURE.spec.windows,
          summary: {
            summary_id: SUMMARY_ID,
            summarized_at_utc: '2026-11-25T00:00:00.000Z',
            outcome: FIXTURE.summary.outcome,
            finalists: FIXTURE.summary.finalists.length,
          },
        },
        {
          search_id: unsummarized.search_id,
          registered_at_utc: '2026-11-22T00:00:00.000Z',
          market: FIXTURE.spec.market,
          windows: FIXTURE.spec.windows,
          summary: null,
        },
      ],
      truncated: false,
    });
    expect(pool.queries).toEqual([`list ${ACCOUNT} ${String(LABORATORY_SEARCHES_MAX + 1)}`]);
  });

  it('con más de su tope, la lista se corta y lo dice; sin búsquedas, está vacía', async () => {
    const rows = Array.from({ length: LABORATORY_SEARCHES_MAX + 1 }, (_, index) => ({
      ...SEARCH,
      search_id: `sha256:${index.toString(16).padStart(64, '0')}`,
    }));
    const { app } = appWith({ pool: fakePool({ credential: true, searches: rows }) });
    const cut = laboratorySearchesSchema.parse(
      (await app.inject({ method: 'GET', url: BUSQUEDAS, headers: COOKIE })).json(),
    );
    expect(cut.searches).toHaveLength(LABORATORY_SEARCHES_MAX);
    expect(cut.truncated).toBe(true);
    // Con exactamente su tope, no se corta.
    const exact = appWith({
      pool: fakePool({ credential: true, searches: rows.slice(0, LABORATORY_SEARCHES_MAX) }),
    });
    const whole = laboratorySearchesSchema.parse(
      (await exact.app.inject({ method: 'GET', url: BUSQUEDAS, headers: COOKIE })).json(),
    );
    expect(whole.searches).toHaveLength(LABORATORY_SEARCHES_MAX);
    expect(whole.truncated).toBe(false);
    const empty = appWith({ pool: fakePool({ credential: false }) });
    expect(
      (await empty.app.inject({ method: 'GET', url: BUSQUEDAS, headers: COOKIE })).json(),
    ).toEqual({
      searches: [],
      truncated: false,
    });
  });

  it('una búsqueda da su especificación y su resumen; sin resumen, null; de otra cuenta, not_found', async () => {
    const pool = fakePool({
      credential: true,
      searches: [SEARCH, { ...SEARCH, search_id: `sha256:${'9'.repeat(64)}`, summary_jcs: null }],
    });
    const { app } = appWith({ pool });
    const response = await app.inject({
      method: 'GET',
      url: `${BUSQUEDAS}/${FIXTURE.search_id}`,
      headers: COOKIE,
    });
    expect(laboratorySearchSchema.parse(response.json())).toEqual({
      search_id: FIXTURE.search_id,
      registered_at_utc: '2026-11-23T00:00:00.000Z',
      spec: FIXTURE.spec,
      summary: {
        summary_id: SUMMARY_ID,
        summarized_at_utc: '2026-11-25T00:00:00.000Z',
        summary: FIXTURE.summary,
      },
    });
    expect(pool.queries).toEqual([
      `search ${ACCOUNT} ${FIXTURE.search_id}`,
      `summary ${ACCOUNT} ${FIXTURE.search_id}`,
    ]);
    const unsummarized = appWith({
      pool: fakePool({ credential: true, searches: [{ ...SEARCH, summary_jcs: null }] }),
    });
    const bare = await unsummarized.app.inject({
      method: 'GET',
      url: `${BUSQUEDAS}/${FIXTURE.search_id}`,
      headers: COOKIE,
    });
    expect(laboratorySearchSchema.parse(bare.json()).summary).toBeNull();
    expectError(
      await app.inject({
        method: 'GET',
        url: `${BUSQUEDAS}/sha256:${'8'.repeat(64)}`,
        headers: COOKIE,
      }),
      404,
      'not_found',
    );
  });

  it('una fila guardada que no cumple su contrato es internal', async () => {
    const broken = appWith({
      pool: fakePool({
        credential: true,
        searches: [{ ...SEARCH, summary_id: `sha256:${'0'.repeat(64)}` }],
      }),
    });
    expectError(
      await broken.app.inject({
        method: 'GET',
        url: `${BUSQUEDAS}/${FIXTURE.search_id}`,
        headers: COOKIE,
      }),
      500,
      'internal',
    );
  });
});

describe('GET /api/v1/laboratorio/busquedas/{id}/repeticiones y /backtests/{id}: las repeticiones de la cuenta', () => {
  /** `count` repeticiones de la búsqueda del ejemplo, con la misma hora las de cada par. */
  const rowsOf = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      ...BACKTEST_ROW,
      backtest_id: `sha256:${index.toString(16).padStart(64, '0')}`,
      registered_at_utc: new Date(
        Date.parse('2026-12-05T10:00:00.000Z') - Math.floor(index / 2) * 1000,
      ).toISOString(),
    }));
  const pageOf = async (pool: ReturnType<typeof fakePool>, page: number | string) =>
    (
      await appWith({ pool }).app.inject({
        method: 'GET',
        url: REPETICIONES(page),
        headers: COOKIE,
      })
    ).json<unknown>();

  it('la página da cada repetición como la guarda su tabla, sin el hash lógico y sin leer R2', async () => {
    const pool = fakePool({
      credential: true,
      searches: [SEARCH],
      backtests: [
        BACKTEST_ROW,
        FAILED_ROW,
        {
          ...BACKTEST_ROW,
          backtest_id: `sha256:${'7'.repeat(64)}`,
          search_id: `sha256:${'6'.repeat(64)}`,
        },
      ],
    });
    const { app, bucket } = appWith({ pool });
    const response = await app.inject({ method: 'GET', url: REPETICIONES(1), headers: COOKIE });
    const entry = {
      backtest_id: BACKTEST_ROW.backtest_id,
      search_id: FIXTURE.search_id,
      confirmation_id: null,
      strategy_version_id: BACKTEST.spec.strategy_version_id,
      window: 'validation',
      variant: null,
      status: 'completed',
      error_code: null,
      parity: 'match',
      result_sha256: RESULT_SHA256,
      registered_at_utc: '2026-12-05T10:00:00.000Z',
    };
    // Solo las de la búsqueda pedida.
    expect(laboratorySearchBacktestsSchema.parse(response.json())).toEqual({
      search_id: FIXTURE.search_id,
      page: 1,
      page_count: 1,
      backtest_count: 2,
      backtests: [
        entry,
        {
          ...entry,
          backtest_id: BACKTEST.failed.backtest_id,
          status: 'failed',
          error_code: 'interrupted',
          parity: 'not_compared',
          result_sha256: FAILED_SHA256,
          registered_at_utc: '2026-12-05T09:00:00.000Z',
        },
      ],
    });
    expect(pool.queries).toEqual([
      `repeticiones ${ACCOUNT} ${FIXTURE.search_id} ${String(LABORATORY_BACKTESTS_PAGE_SIZE)} 0`,
    ]);
    expect(bucket?.reads).toEqual([]);
  });

  it('de 10 en 10: la primera, la última con las que quedan, una después de la última vacía con sus totales, y 20 justas en dos', async () => {
    const pool = fakePool({ searches: [SEARCH], backtests: rowsOf(25) });
    const first = laboratorySearchBacktestsSchema.parse(await pageOf(pool, 1));
    expect(first).toMatchObject({ page: 1, page_count: 3, backtest_count: 25 });
    expect(first.backtests).toHaveLength(10);
    // A igual hora, de la identidad mayor a la menor.
    expect(first.backtests.slice(0, 2).map((item) => item.backtest_id)).toEqual([
      rowsOf(2)[1]?.backtest_id,
      rowsOf(2)[0]?.backtest_id,
    ]);
    const last = laboratorySearchBacktestsSchema.parse(await pageOf(pool, 3));
    expect(last).toMatchObject({ page: 3, page_count: 3, backtest_count: 25 });
    expect(last.backtests).toHaveLength(5);
    expect(pool.queries.at(-1)).toBe(
      `repeticiones ${ACCOUNT} ${FIXTURE.search_id} ${String(LABORATORY_BACKTESTS_PAGE_SIZE)} 20`,
    );
    expect(await pageOf(pool, 4)).toEqual({
      search_id: FIXTURE.search_id,
      page: 4,
      page_count: 3,
      backtest_count: 25,
      backtests: [],
    });
    const exact = fakePool({ searches: [SEARCH], backtests: rowsOf(20) });
    const second = laboratorySearchBacktestsSchema.parse(await pageOf(exact, 2));
    expect(second).toMatchObject({ page: 2, page_count: 2, backtest_count: 20 });
    expect(second.backtests).toHaveLength(10);
    expect(laboratorySearchBacktestsSchema.parse(await pageOf(exact, 3)).backtests).toEqual([]);
    // 10 justas: una página llena, y la 2, vacía.
    const ten = fakePool({ searches: [SEARCH], backtests: rowsOf(10) });
    expect(laboratorySearchBacktestsSchema.parse(await pageOf(ten, 1))).toMatchObject({
      page_count: 1,
      backtest_count: 10,
    });
    expect(laboratorySearchBacktestsSchema.parse(await pageOf(ten, 2)).backtests).toEqual([]);
    // Una búsqueda sin repeticiones tiene una página, vacía.
    expect(await pageOf(fakePool({ searches: [SEARCH] }), 1)).toEqual({
      search_id: FIXTURE.search_id,
      page: 1,
      page_count: 1,
      backtest_count: 0,
      backtests: [],
    });
  });

  it('una búsqueda de otra cuenta, o que no existe, es not_found; una página que no es un número de 1 a 99999, invalid_request', async () => {
    for (const url of [REPETICIONES(1, `sha256:${'8'.repeat(64)}`), REPETICIONES(1)]) {
      const pool = fakePool({
        searches: url === REPETICIONES(1) ? [] : [SEARCH],
        backtests: [BACKTEST_ROW],
      });
      expectError(
        await appWith({ pool }).app.inject({ method: 'GET', url, headers: COOKIE }),
        404,
        'not_found',
      );
    }
    for (const url of [
      REPETICIONES(0),
      REPETICIONES('01'),
      REPETICIONES('x'),
      REPETICIONES(100000),
      `${BUSQUEDAS}/${FIXTURE.search_id}/repeticiones`,
      `${REPETICIONES(1)}&size=20`,
      REPETICIONES(1, 'sha256:x'),
    ]) {
      const pool = fakePool({ searches: [SEARCH] });
      expectError(
        await appWith({ pool }).app.inject({ method: 'GET', url, headers: COOKIE }),
        400,
        'invalid_request',
      );
      expect(pool.queries, url).toEqual([]);
    }
  });

  it('la lista de todas las repeticiones ya no existe', async () => {
    expectError(
      await appWith().app.inject({ method: 'GET', url: BACKTESTS, headers: COOKIE }),
      404,
      'not_found',
    );
  });

  it('la repetición de una confirmación sale en el detalle, con su confirmación (PR 3d2 de ADR-0033 §9)', async () => {
    const bucket = memoryBucket();
    putBacktests(bucket);
    const confirmed = { ...BACKTEST_ROW, confirmation_id: `sha256:${'c'.repeat(64)}` };
    const pool = fakePool({ backtests: [confirmed] });
    const { app } = appWith({ bucket, pool });
    const response = await app.inject({ method: 'GET', url: BACKTEST_URL, headers: COOKIE });
    const detail = laboratoryBacktestSchema.parse(response.json());
    expect(detail.backtest.confirmation_id).toBe(confirmed.confirmation_id);
    expect(detail.spec).toEqual(BACKTEST.spec);
    expect(detail.result).toEqual(BACKTEST.result);
  });

  it('una repetición da su fila, su BacktestSpec y su resultado de permanente/, cada uno con su techo', async () => {
    const bucket = memoryBucket();
    putBacktests(bucket);
    const pool = fakePool({ backtests: [BACKTEST_ROW, FAILED_ROW] });
    const { app } = appWith({ bucket, pool });
    const response = await app.inject({ method: 'GET', url: BACKTEST_URL, headers: COOKIE });
    const detail = laboratoryBacktestSchema.parse(response.json());
    expect(detail.spec).toEqual(BACKTEST.spec);
    expect(detail.result).toEqual(BACKTEST.result);
    expect(detail.backtest).toMatchObject({
      backtest_id: BACKTEST_ROW.backtest_id,
      parity: 'match',
    });
    expect(deriveBacktestId(BACKTEST.spec)).toBe(BACKTEST_ROW.backtest_id);
    expect(pool.queries).toEqual([`backtest ${ACCOUNT} ${BACKTEST_ROW.backtest_id}`]);
    expect(bucket.reads).toEqual([
      `get permanente/${SPEC_SHA256} ${String(RESEARCH_DOCUMENT_MAX_BYTES)}`,
      `get permanente/${RESULT_SHA256} ${String(BACKTEST_RESULT_MAX_BYTES)}`,
    ]);
    // Una fallida, cuyo BacktestSpec falta: su resultado sí, con su código.
    const failed = laboratoryBacktestSchema.parse(
      (
        await app.inject({
          method: 'GET',
          url: `${BACKTESTS}/${FAILED_ROW.backtest_id}`,
          headers: COOKIE,
        })
      ).json(),
    );
    expect(failed.spec).toBeNull();
    expect(failed.result).toEqual(BACKTEST.failed);
    expect(failed.backtest).toMatchObject({ status: 'failed', error_code: 'interrupted' });
  });

  it('una repetición de otra cuenta, o que no existe, es not_found sin leer R2', async () => {
    for (const id of [`sha256:${'8'.repeat(64)}`, BACKTEST_ROW.backtest_id]) {
      const bucket = memoryBucket();
      putBacktests(bucket);
      const pool = fakePool({ backtests: id === BACKTEST_ROW.backtest_id ? [] : [BACKTEST_ROW] });
      const { app } = appWith({ bucket, pool });
      expectError(
        await app.inject({ method: 'GET', url: `${BACKTESTS}/${id}`, headers: COOKIE }),
        404,
        'not_found',
      );
      expect(bucket.reads).toEqual([]);
    }
  });

  it('un objeto que falta, pasa de su techo o no es el JCS válido de su nombre llega como null', async () => {
    const specKey = `permanente/${SPEC_SHA256}`;
    const resultKey = `permanente/${RESULT_SHA256}`;
    const specText = canonicalJson(BACKTEST.spec);
    const resultText = canonicalJson(BACKTEST.result);
    const cases: readonly [string, (bucket: ReturnType<typeof memoryBucket>) => void][] = [
      ['sin el BacktestSpec', (bucket) => bucket.objects.delete(specKey)],
      ['sin el resultado', (bucket) => bucket.objects.delete(resultKey)],
      // Otros bytes con el mismo nombre: no son su SHA-256.
      [
        'otro BacktestSpec',
        (bucket) => {
          bucket.put(specKey, encode(`${specText} `), NOW);
        },
      ],
      // El JSON del resultado con otra escritura, que no es su JCS ni tiene su SHA-256.
      [
        'un resultado sin JCS',
        (bucket) => {
          bucket.put(resultKey, encode(JSON.stringify(BACKTEST.result, null, 1)), NOW);
        },
      ],
      [
        'un BOM',
        (bucket) => {
          bucket.put(resultKey, encode(`\uFEFF${resultText}`), NOW);
        },
      ],
      [
        'un resultado de más de 1 MiB',
        (bucket) => {
          bucket.put(resultKey, new Uint8Array(BACKTEST_RESULT_MAX_BYTES + 1), NOW);
        },
      ],
    ];
    for (const [name, change] of cases) {
      const bucket = memoryBucket();
      putBacktests(bucket);
      change(bucket);
      const { app } = appWith({ bucket });
      const response = await app.inject({ method: 'GET', url: BACKTEST_URL, headers: COOKIE });
      expect(response.statusCode, name).toBe(200);
      const detail = laboratoryBacktestSchema.parse(response.json());
      const specMissing = name.includes('BacktestSpec');
      expect(detail.spec === null, name).toBe(specMissing);
      expect(detail.result === null, name).toBe(!specMissing);
    }
  });

  it('un BacktestSpec o un resultado con su nombre que no cumplen su contrato llegan como null', async () => {
    // Bien nombrados por su JCS, pero sin su contrato: otra versión de esquema.
    const badSpec = { ...BACKTEST.spec, schema_version: '9.0.0' };
    const badSpecText = canonicalJson(badSpec);
    const badResult = { ...BACKTEST.result, error_code: 'timeout' };
    const badResultText = canonicalJson(badResult);
    const bucket = memoryBucket();
    bucket.put(`permanente/${sha256Hex(badSpecText)}`, encode(badSpecText), NOW);
    bucket.put(`permanente/${sha256Hex(badResultText)}`, encode(badResultText), NOW);
    const row: BacktestRow = {
      ...BACKTEST_ROW,
      backtest_id: `sha256:${sha256Hex(badSpecText)}`,
      result_sha256: sha256Hex(badResultText),
    };
    const { app } = appWith({ bucket, pool: fakePool({ backtests: [row] }) });
    const detail = laboratoryBacktestSchema.parse(
      (
        await app.inject({ method: 'GET', url: `${BACKTESTS}/${row.backtest_id}`, headers: COOKIE })
      ).json(),
    );
    expect(detail).toMatchObject({ spec: null, result: null });
  });

  it('una fila guardada que no cumple su contrato es internal', async () => {
    for (const row of [
      { ...BACKTEST_ROW, error_code: 'job_invalid', status: 'failed', parity: 'not_compared' },
      { ...BACKTEST_ROW, variant: 'latency_0' },
      { ...BACKTEST_ROW, registered_at_utc: '2026-12-05T10:00:00Z' },
    ] as BacktestRow[]) {
      const bucket = memoryBucket();
      putBacktests(bucket);
      const list = appWith({ bucket, pool: fakePool({ searches: [SEARCH], backtests: [row] }) });
      expectError(
        await list.app.inject({ method: 'GET', url: REPETICIONES(1), headers: COOKIE }),
        500,
        'internal',
      );
      expectError(
        await list.app.inject({ method: 'GET', url: BACKTEST_URL, headers: COOKIE }),
        500,
        'internal',
      );
    }
    // Un resultado bien nombrado y válido, pero de otro backtest que su fila.
    const bucket = memoryBucket();
    putBacktests(bucket);
    const other = appWith({
      bucket,
      pool: fakePool({ backtests: [{ ...BACKTEST_ROW, result_sha256: FAILED_SHA256 }] }),
    });
    expectError(
      await other.app.inject({ method: 'GET', url: BACKTEST_URL, headers: COOKIE }),
      500,
      'internal',
    );
  });
});

describe('GET /api/v1/laboratorio/busquedas/{id}/confirmacion y sus repeticiones (PR 3d2 de ADR-0033 §9)', () => {
  const fixture = confirmationFixture();
  const CANDLE_SEARCH: SearchRow = {
    search_id: fixture.searchId,
    spec_jcs: canonicalJson(fixture.search),
    registered_at_utc: '2026-12-28T00:00:00.000Z',
    summary_id: `sha256:${researchDocumentSha256(fixture.searchSummary)}`,
    summary_jcs: canonicalJson(fixture.searchSummary),
    summarized_at_utc: '2026-12-29T00:00:00.000Z',
  };
  const SUMMARY = {
    summary_id: `sha256:${researchDocumentSha256(fixture.summary)}`,
    summary_jcs: canonicalJson(fixture.summary),
    statistics: 'consistent' as const,
    summarized_at_utc: '2026-12-29T12:00:00.000Z',
  };
  const CONFIRMATION: ConfirmationRow = {
    confirmation_id: fixture.confirmationId,
    search_id: fixture.searchId,
    spec_jcs: canonicalJson(fixture.spec),
    registered_at_utc: '2026-12-29T01:00:00.000Z',
    summary: SUMMARY,
  };
  const CONFIRMACION = (searchId = fixture.searchId) => `${BUSQUEDAS}/${searchId}/confirmacion`;
  const PAGINA = (page: number | string, searchId = fixture.searchId) =>
    `${CONFIRMACION(searchId)}/repeticiones?page=${String(page)}`;
  /** Las repeticiones de la búsqueda en velas: `count` de su confirmación y una de una finalista. */
  const rowsOf = (count: number): BacktestRow[] => [
    ...Array.from({ length: count }, (_, index) => ({
      ...BACKTEST_ROW,
      backtest_id: `sha256:${(index + 1).toString(16).padStart(64, '0')}`,
      search_id: fixture.searchId,
      confirmation_id: fixture.confirmationId,
      registered_at_utc: new Date(
        Date.parse('2026-12-30T10:00:00.000Z') - index * 1000,
      ).toISOString(),
    })),
    { ...BACKTEST_ROW, search_id: fixture.searchId },
  ];
  const get = async (pool: ReturnType<typeof fakePool>, url: string) => {
    const { app, bucket } = appWith({ pool });
    const response = await app.inject({ method: 'GET', url, headers: COOKIE });
    return { response, bucket };
  };

  it('da la confirmación con su especificación y su resumen con sus filas, como los registró la API, sin leer R2', async () => {
    const pool = fakePool({ searches: [CANDLE_SEARCH], confirmations: [CONFIRMATION] });
    const { response, bucket } = await get(pool, CONFIRMACION());
    expect(response.statusCode).toBe(200);
    expect(laboratorySearchConfirmationSchema.parse(response.json())).toEqual({
      search_id: fixture.searchId,
      confirmation: {
        confirmation_id: fixture.confirmationId,
        registered_at_utc: CONFIRMATION.registered_at_utc,
        spec: fixture.spec,
        summary: {
          summary_id: SUMMARY.summary_id,
          summarized_at_utc: SUMMARY.summarized_at_utc,
          statistics: 'consistent',
          summary: fixture.summary,
        },
      },
    });
    expect(pool.queries).toEqual([
      `search ${ACCOUNT} ${fixture.searchId}`,
      `confirmation ${ACCOUNT} ${fixture.searchId}`,
      `confirmation summary ${ACCOUNT} ${fixture.confirmationId}`,
    ]);
    expect(bucket?.reads).toEqual([]);
  });

  it('sin resumen, summary es null; sin confirmación, confirmation es null; inconsistente, lo dice', async () => {
    const unsummarized = fakePool({
      searches: [CANDLE_SEARCH],
      confirmations: [{ ...CONFIRMATION, summary: null }],
    });
    const body = laboratorySearchConfirmationSchema.parse(
      (await get(unsummarized, CONFIRMACION())).response.json(),
    );
    expect(body.confirmation?.summary).toBeNull();
    const none = fakePool({ searches: [CANDLE_SEARCH] });
    expect((await get(none, CONFIRMACION())).response.json()).toEqual({
      search_id: fixture.searchId,
      confirmation: null,
    });
    expect(none.queries).toEqual([
      `search ${ACCOUNT} ${fixture.searchId}`,
      `confirmation ${ACCOUNT} ${fixture.searchId}`,
    ]);
    const inconsistent = fakePool({
      searches: [CANDLE_SEARCH],
      confirmations: [{ ...CONFIRMATION, summary: { ...SUMMARY, statistics: 'inconsistent' } }],
    });
    expect(
      laboratorySearchConfirmationSchema.parse(
        (await get(inconsistent, CONFIRMACION())).response.json(),
      ).confirmation?.summary?.statistics,
    ).toBe('inconsistent');
  });

  it('una búsqueda de otra cuenta, o que no existe, es not_found; un identificador mal formado, invalid_request', async () => {
    for (const url of [
      CONFIRMACION(`sha256:${'8'.repeat(64)}`),
      PAGINA(1, `sha256:${'8'.repeat(64)}`),
    ]) {
      const pool = fakePool({ searches: [CANDLE_SEARCH], confirmations: [CONFIRMATION] });
      expectError((await get(pool, url)).response, 404, 'not_found');
    }
    for (const url of [
      CONFIRMACION('sha256:x'),
      PAGINA(0),
      PAGINA('x'),
      `${CONFIRMACION()}?page=1`,
    ]) {
      const pool = fakePool({ searches: [CANDLE_SEARCH] });
      expectError((await get(pool, url)).response, 400, 'invalid_request');
      expect(pool.queries, url).toEqual([]);
    }
  });

  it('una confirmación guardada que no es de su búsqueda es internal', async () => {
    const other = { ...fixture.spec, search_id: `sha256:${'9'.repeat(64)}` };
    const pool = fakePool({
      searches: [CANDLE_SEARCH],
      confirmations: [{ ...CONFIRMATION, spec_jcs: canonicalJson(other), summary: null }],
    });
    expectError((await get(pool, CONFIRMACION())).response, 500, 'internal');
  });

  it('las repeticiones de la confirmación, de 10 en 10, aparte de las de sus finalistas', async () => {
    const pool = fakePool({
      searches: [CANDLE_SEARCH],
      backtests: rowsOf(12),
      confirmations: [CONFIRMATION],
    });
    const first = laboratoryConfirmationBacktestsSchema.parse(
      (await get(pool, PAGINA(1))).response.json(),
    );
    expect(first).toMatchObject({
      search_id: fixture.searchId,
      confirmation_id: fixture.confirmationId,
      page: 1,
      page_count: 2,
      backtest_count: 12,
    });
    expect(first.backtests).toHaveLength(10);
    expect(first.backtests[0]?.backtest_id).toBe(rowsOf(1)[0]?.backtest_id);
    const second = laboratoryConfirmationBacktestsSchema.parse(
      (await get(pool, PAGINA(2))).response.json(),
    );
    expect(second.backtests).toHaveLength(2);
    expect(pool.queries.slice(-2)).toEqual([
      `repeticiones de la confirmación ${ACCOUNT} ${fixture.searchId} ${String(LABORATORY_BACKTESTS_PAGE_SIZE)} 10`,
      `confirmation ${ACCOUNT} ${fixture.searchId}`,
    ]);
    // Las de la búsqueda no llevan las de su confirmación.
    const search = laboratorySearchBacktestsSchema.parse(
      (await get(pool, REPETICIONES(1, fixture.searchId))).response.json(),
    );
    expect(search.backtest_count).toBe(1);
    expect(search.backtests.map((item) => item.confirmation_id)).toEqual([null]);
  });

  it('sin confirmación, la página va vacía con confirmation_id null', async () => {
    const pool = fakePool({ searches: [CANDLE_SEARCH], backtests: [BACKTEST_ROW] });
    expect((await get(pool, PAGINA(1))).response.json()).toEqual({
      search_id: fixture.searchId,
      confirmation_id: null,
      page: 1,
      page_count: 1,
      backtest_count: 0,
      backtests: [],
    });
  });
});

describe('GET /api/v1/laboratorio/busquedas/{id}/finalistas: las 5 con menor caída (ADR-0027 §6)', () => {
  // Los vectores salen de ADR-0027 §6, «Las 5 finalistas», y de su §8: cada motivo por el que una
  // finalista queda fuera, 29 y 30 operaciones, cada desempate, menos de 5 que entran, un
  // BacktestSpec o una definición que faltan o no valen, las lecturas de R2 y su memoria.
  const JOB = JSON.parse(
    readFileSync(
      new URL(
        '../../../packages/contracts/test/fixtures/research-backtest-job-contracts.json',
        import.meta.url,
      ),
      'utf8',
    ),
  ) as { job: { backtests: { definition: StrategyDefinition }[] } };
  const BASE_DEFINITION = JOB.job.backtests[0]?.definition;
  if (BASE_DEFINITION === undefined) {
    throw new Error('El ejemplo no tiene definición.');
  }
  const METRICS = (() => {
    const metrics = BACKTEST.result.metrics;
    if (metrics === null) {
      throw new Error('El resultado del ejemplo no tiene métricas.');
    }
    return metrics;
  })();

  /** En % del capital inicial de 1000 USD, como lo escribe el backtest. */
  const percentOfCapital = (cents: number) => {
    const micro = Math.abs(cents) * 1000;
    return `${cents < 0 ? '-' : ''}${String(Math.floor(micro / 1_000_000))}.${String(micro % 1_000_000).padStart(6, '0')}`;
  };

  interface Case {
    readonly n: number;
    readonly trades?: number;
    readonly drawdown?: string;
    readonly net?: number;
    readonly failed?: boolean;
    readonly parity?: 'match' | 'mismatch';
    readonly registeredAt?: string;
    /** Otra repetición de la misma finalista: cambia su BacktestSpec. */
    readonly again?: boolean;
    readonly definition?: StrategyDefinition;
    /** Un BacktestSpec de otra versión de estrategia que la de su fila. */
    readonly specVersion?: string;
  }

  /** Una finalista con su definición, su BacktestSpec, su resultado y su fila. */
  function finalistOf(item: Case) {
    const definition = item.definition ?? {
      ...BASE_DEFINITION,
      description: `Finalista ${String(item.n)}`,
    };
    const version = `sha256:${sha256Hex(canonicalJson(definition))}`;
    const spec: BacktestSpec = {
      ...BACKTEST.spec,
      strategy_version_id: item.specVersion ?? version,
      ...(item.again === true ? { indicators_from_utc: BACKTEST.spec.window_from_utc } : {}),
    };
    const backtestId = deriveBacktestId(spec);
    const trades = item.trades ?? 40;
    const net = item.net ?? 450;
    const result: BacktestResult =
      item.failed === true
        ? { ...BACKTEST.failed, backtest_id: backtestId }
        : backtestResultSchema.parse({
            ...BACKTEST.result,
            backtest_id: backtestId,
            parts: BACKTEST.result.parts.map((part) =>
              part.part_class === 'positions' ? { ...part, row_count: trades } : part,
            ),
            metrics: {
              ...METRICS,
              trade_count: trades,
              trades_by_close_cause: [
                { cause: 'expiry', count: trades - 1 },
                { cause: 'stop_loss', count: 1 },
              ],
              net_result_cents: net,
              net_result_percent: percentOfCapital(net),
              wins: {
                ...METRICS.wins,
                sum_cents: net + 500,
                mean_cents: net + 500,
                median_cents: net + 500,
                largest_cents: net + 500,
              },
              max_drawdown: { ...METRICS.max_drawdown, percent: item.drawdown ?? '1.000000' },
            },
          });
    const resultSha256 = researchDocumentSha256(result);
    const row: BacktestRow = {
      ...BACKTEST_ROW,
      backtest_id: backtestId,
      strategy_version_id: version,
      result_sha256: resultSha256,
      status: item.failed === true ? 'failed' : 'completed',
      error_code: item.failed === true ? 'interrupted' : null,
      parity: item.failed === true ? 'not_compared' : (item.parity ?? 'match'),
      registered_at_utc: item.registeredAt ?? '2026-12-05T10:00:00.000Z',
    };
    const keys = {
      result: `permanente/${resultSha256}`,
      spec: `permanente/${backtestId.slice(7)}`,
      definition: `permanente/estrategias/${version.slice(7)}`,
    };
    return { n: item.n, definition, version, spec, backtestId, result, row, keys };
  }
  type Finalist = ReturnType<typeof finalistOf>;

  function put(
    bucket: ReturnType<typeof memoryBucket>,
    finalist: Finalist,
    parts: {
      readonly spec?: boolean;
      readonly definition?: boolean;
      readonly result?: boolean;
    } = {},
  ): void {
    if (parts.result !== false) {
      bucket.put(finalist.keys.result, encode(canonicalJson(finalist.result)), NOW);
    }
    if (parts.spec !== false) {
      bucket.put(finalist.keys.spec, encode(canonicalJson(finalist.spec)), NOW);
    }
    if (parts.definition !== false) {
      bucket.put(finalist.keys.definition, encode(canonicalJson(finalist.definition)), NOW);
    }
  }

  /** La búsqueda del ejemplo con estas finalistas en su resumen. */
  function searchWith(finalists: readonly Finalist[]): SearchRow {
    return {
      ...SEARCH,
      summary_jcs: canonicalJson({
        ...FIXTURE.summary,
        finalists: finalists.map((item) => ({
          candidate_number: item.n,
          strategy_version_id: item.version,
        })),
      }),
    };
  }

  async function finalistsOf(app: ReturnType<typeof appWith>['app']) {
    const response = await app.inject({ method: 'GET', url: FINALISTS_URL, headers: COOKIE });
    expect(response.statusCode).toBe(200);
    return laboratorySearchFinalistsSchema.parse(response.json());
  }

  const get = (key: string, max = RESEARCH_DOCUMENT_MAX_BYTES) => `get ${key} ${String(max)}`;
  const resultRead = (finalist: Finalist) => get(finalist.keys.result, BACKTEST_RESULT_MAX_BYTES);

  it('entran las terminadas sobre validación, sin variante, que coinciden y con 30 operaciones; las demás se cuentan por su motivo', async () => {
    const ok = finalistOf({ n: 3, trades: 30 });
    const few = finalistOf({ n: 5, trades: 29 });
    const failed = finalistOf({ n: 8, failed: true });
    const mismatch = finalistOf({ n: 13, parity: 'mismatch' });
    const missing = finalistOf({ n: 21 });
    const unreadable = finalistOf({ n: 34 });
    const onlyOthers = finalistOf({ n: 55 });
    const bucket = memoryBucket();
    for (const item of [ok, few, failed, mismatch, onlyOthers]) {
      put(bucket, item);
    }
    put(bucket, unreadable, { result: false });
    const pool = fakePool({
      searches: [searchWith([ok, few, failed, mismatch, missing, unreadable, onlyOthers])],
      backtests: [
        ok.row,
        few.row,
        failed.row,
        mismatch.row,
        unreadable.row,
        // Solo sus repeticiones de entrenamiento y con una variante: no cuentan.
        { ...onlyOthers.row, window_role: 'train' },
        {
          ...onlyOthers.row,
          backtest_id: `sha256:${'7'.repeat(64)}`,
          variant: 'latency_2000',
          parity: 'not_compared',
        },
        // De otra búsqueda.
        { ...missing.row, search_id: `sha256:${'6'.repeat(64)}` },
      ],
    });
    const { app } = appWith({ bucket, pool });
    const body = await finalistsOf(app);
    expect(body).toMatchObject({
      search_id: FIXTURE.search_id,
      finalists: 7,
      eligible: 1,
      excluded: { not_registered: 2, failed: 1, mismatch: 1, unreadable: 1, few_trades: 1 },
    });
    expect(body.shown).toEqual([
      {
        candidate_number: 3,
        backtest: {
          backtest_id: ok.backtestId,
          search_id: FIXTURE.search_id,
          confirmation_id: null,
          strategy_version_id: ok.version,
          window: 'validation',
          variant: null,
          status: 'completed',
          error_code: null,
          parity: 'match',
          result_sha256: ok.row.result_sha256,
          registered_at_utc: ok.row.registered_at_utc,
        },
        result: ok.result,
        spec: ok.spec,
        definition: ok.definition,
      },
    ]);
    expect(pool.queries).toEqual([
      `summary ${ACCOUNT} ${FIXTURE.search_id}`,
      `validations ${ACCOUNT} ${FIXTURE.search_id} 2000`,
    ]);
    // Solo el resultado de las que pueden entrar, y de la que entra, su BacktestSpec y su
    // definición.
    expect([...bucket.reads].sort()).toEqual(
      [
        resultRead(ok),
        resultRead(few),
        resultRead(unreadable),
        get(ok.keys.spec),
        get(ok.keys.definition),
      ].sort(),
    );
  });

  it('van de la menor peor caída a la mayor; con la misma, el mayor resultado, y con el mismo, el menor número', async () => {
    const items = [
      finalistOf({ n: 1, drawdown: '1.500000' }),
      finalistOf({ n: 2, drawdown: '10.000000' }),
      finalistOf({ n: 4, drawdown: '0.500000', net: 100 }),
      finalistOf({ n: 6, drawdown: '0.500000', net: 200 }),
      finalistOf({ n: 7, drawdown: '2.000000' }),
      finalistOf({ n: 9, drawdown: '0.500000', net: 200 }),
      finalistOf({ n: 11, drawdown: '0.250000', net: -400 }),
    ];
    const bucket = memoryBucket();
    for (const item of items) {
      put(bucket, item);
    }
    const { app } = appWith({
      bucket,
      pool: fakePool({ searches: [searchWith(items)], backtests: items.map((item) => item.row) }),
    });
    const body = await finalistsOf(app);
    expect(body.eligible).toBe(7);
    // 10 % es más que 2 %, aunque como texto vaya antes; el que pierde va primero si cae menos.
    expect(body.shown.map((item) => item.candidate_number)).toEqual([11, 6, 9, 4, 1]);
    // De las dos que no muestra, ni su BacktestSpec ni su definición.
    for (const item of [items[1], items[4]]) {
      expect(bucket.reads).not.toContain(get(item?.keys.spec ?? ''));
      expect(bucket.reads).not.toContain(get(item?.keys.definition ?? ''));
    }
    expect(bucket.reads).toHaveLength(7 + 2 * 5);
  });

  it('con menos de 5 que entran muestra las que entran, y sin ninguna, ninguna', async () => {
    const items = [finalistOf({ n: 1 }), finalistOf({ n: 2, drawdown: '0.100000' })];
    const bucket = memoryBucket();
    items.forEach((item) => {
      put(bucket, item);
    });
    const two = appWith({
      bucket,
      pool: fakePool({ searches: [searchWith(items)], backtests: items.map((item) => item.row) }),
    });
    const body = await finalistsOf(two.app);
    expect(body).toMatchObject({ finalists: 2, eligible: 2 });
    expect(body.shown.map((item) => item.candidate_number)).toEqual([2, 1]);
    const none = appWith({
      bucket,
      pool: fakePool({ searches: [searchWith(items)], backtests: [] }),
    });
    expect(await finalistsOf(none.app)).toEqual({
      search_id: FIXTURE.search_id,
      finalists: 2,
      eligible: 0,
      excluded: { not_registered: 2, failed: 0, mismatch: 0, unreadable: 0, few_trades: 0 },
      shown: [],
    });
    const empty = appWith({ bucket, pool: fakePool({ searches: [searchWith([])] }) });
    expect(await finalistsOf(empty.app)).toMatchObject({ finalists: 0, eligible: 0, shown: [] });
  });

  it('un BacktestSpec o una definición que faltan o no valen llegan como null; un resultado que no vale la deja fuera', async () => {
    const noSpec = finalistOf({ n: 1 });
    const badSpec = finalistOf({ n: 2 });
    const noDefinition = finalistOf({ n: 3 });
    const badBytes = finalistOf({ n: 4 });
    // Bien nombrada por su JCS, pero sin su contrato: otra versión de esquema.
    const badContract = finalistOf({
      n: 5,
      definition: { ...BASE_DEFINITION, strategy_schema_version: '9.0.0' } as never,
    });
    const badResult = finalistOf({ n: 6 });
    // Bien nombrado y válido, pero de otra versión de estrategia que la de su fila.
    const otherVersion = finalistOf({ n: 7, specVersion: `sha256:${'2'.repeat(64)}` });
    const bucket = memoryBucket();
    put(bucket, noSpec, { spec: false });
    put(bucket, badSpec);
    bucket.put(badSpec.keys.spec, encode(`${canonicalJson(badSpec.spec)} `), NOW);
    put(bucket, noDefinition, { definition: false });
    put(bucket, badBytes);
    bucket.put(badBytes.keys.definition, encode(JSON.stringify(badBytes.definition, null, 1)), NOW);
    put(bucket, badContract);
    put(bucket, badResult);
    bucket.put(badResult.keys.result, encode(`\uFEFF${canonicalJson(badResult.result)}`), NOW);
    const items = [noSpec, badSpec, noDefinition, badBytes, badContract, badResult];
    const { app } = appWith({
      bucket,
      pool: fakePool({ searches: [searchWith(items)], backtests: items.map((item) => item.row) }),
    });
    const body = await finalistsOf(app);
    expect(body).toMatchObject({ eligible: 5, excluded: { unreadable: 1 } });
    const byNumber = new Map(body.shown.map((item) => [item.candidate_number, item]));
    expect(byNumber.get(1)).toMatchObject({ spec: null, definition: noSpec.definition });
    expect(byNumber.get(2)).toMatchObject({ spec: null, definition: badSpec.definition });
    expect(byNumber.get(3)).toMatchObject({ spec: noDefinition.spec, definition: null });
    expect(byNumber.get(4)).toMatchObject({ spec: badBytes.spec, definition: null });
    expect(byNumber.get(5)).toMatchObject({ spec: badContract.spec, definition: null });
    expect(byNumber.has(6)).toBe(false);
    put(bucket, otherVersion);
    const other = appWith({
      bucket,
      pool: fakePool({ searches: [searchWith([otherVersion])], backtests: [otherVersion.row] }),
    });
    expect((await finalistsOf(other.app)).shown).toMatchObject([
      { candidate_number: 7, spec: null, definition: otherVersion.definition },
    ]);
    // Un resultado bien nombrado y válido, pero de otra repetición: no se saben sus cifras.
    const foreign = finalistOf({ n: 8 });
    put(bucket, foreign);
    const theirs = appWith({
      bucket,
      pool: fakePool({
        searches: [searchWith([foreign])],
        backtests: [{ ...foreign.row, result_sha256: noSpec.row.result_sha256 }],
      }),
    });
    expect(await finalistsOf(theirs.app)).toMatchObject({
      eligible: 0,
      excluded: { unreadable: 1 },
      shown: [],
    });
  });

  it('de una finalista con dos repeticiones sobre validación usa la más nueva', async () => {
    const older = finalistOf({
      n: 1,
      drawdown: '0.100000',
      registeredAt: '2026-12-05T09:00:00.000Z',
    });
    const newer = finalistOf({
      n: 1,
      trades: 29,
      again: true,
      registeredAt: '2026-12-05T11:00:00.000Z',
    });
    expect(newer.version).toBe(older.version);
    expect(newer.backtestId).not.toBe(older.backtestId);
    const bucket = memoryBucket();
    put(bucket, older);
    put(bucket, newer);
    const { app } = appWith({
      bucket,
      pool: fakePool({ searches: [searchWith([older])], backtests: [older.row, newer.row] }),
    });
    expect(await finalistsOf(app)).toMatchObject({ eligible: 0, excluded: { few_trades: 1 } });
    expect(bucket.reads).toEqual([resultRead(newer)]);
  });

  it('guarda en memoria lo que usa de cada objeto: la segunda vez no lee R2, y otro proceso sí', async () => {
    const items = Array.from({ length: 7 }, (_, index) =>
      finalistOf({ n: index + 1, drawdown: `${String(index + 1)}.000000` }),
    );
    const bucket = memoryBucket();
    for (const item of items) {
      put(bucket, item, { definition: item.n !== 2 });
    }
    const pool = fakePool({
      searches: [searchWith(items)],
      backtests: items.map((item) => item.row),
    });
    const laboratory = createResearchLaboratory({
      ...NO_READER,
      pool: pool.pool,
      objects: bucket.store,
      clock: () => NOW,
    });
    const first = await finalistsOf(appWith({ bucket, pool, laboratory }).app);
    expect(bucket.reads).toHaveLength(7 + 2 * 5);
    // También lo que no está, como la definición de una búsqueda que repitió un motor anterior.
    expect(first.shown[1]?.definition).toBeNull();
    const second = await finalistsOf(appWith({ bucket, pool, laboratory }).app);
    expect(second).toEqual(first);
    expect(bucket.reads).toHaveLength(7 + 2 * 5);
    // Otro proceso de la API empieza sin nada guardado.
    await finalistsOf(appWith({ bucket, pool }).app);
    expect(bucket.reads).toHaveLength(2 * (7 + 2 * 5));
  });

  it('dos finalistas con la misma definición comparten su repetición, y dos aperturas a la vez leen R2 una vez', async () => {
    const item = finalistOf({ n: 3 });
    const bucket = memoryBucket();
    put(bucket, item);
    const twin = { ...item, n: 8 };
    const pool = fakePool({ searches: [searchWith([item, twin])], backtests: [item.row] });
    const laboratory = createResearchLaboratory({
      ...NO_READER,
      pool: pool.pool,
      objects: bucket.store,
      clock: () => NOW,
    });
    const { app } = appWith({ bucket, pool, laboratory });
    const [first, second] = await Promise.all([finalistsOf(app), finalistsOf(app)]);
    expect(first).toEqual(second);
    expect(first).toMatchObject({ finalists: 2, eligible: 2 });
    expect(
      first.shown.map((shown) => [shown.candidate_number, shown.backtest.backtest_id]),
    ).toEqual([
      [3, item.backtestId],
      [8, item.backtestId],
    ]);
    // Un resultado, un BacktestSpec y una definición, una vez cada uno.
    expect([...bucket.reads].sort()).toEqual(
      [resultRead(item), get(item.keys.spec), get(item.keys.definition)].sort(),
    );
  });

  it('otra respuesta que llega mientras la primera lee los BacktestSpec no vuelve a leer los resultados', async () => {
    const items = Array.from({ length: 7 }, (_, index) =>
      finalistOf({ n: index + 1, drawdown: `${String(index + 1)}.000000` }),
    );
    const bucket = memoryBucket();
    for (const item of items) {
      put(bucket, item);
    }
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const specKeys = new Set(items.map((item) => item.keys.spec));
    const gated: LaboratoryObjects = {
      ...bucket.store,
      get: async (key, maxBytes) => {
        const bytes = bucket.store.get(key, maxBytes);
        if (specKeys.has(key)) {
          await gate;
        }
        return bytes;
      },
    };
    const pool = fakePool({
      searches: [searchWith(items)],
      backtests: items.map((item) => item.row),
    });
    const laboratory = createResearchLaboratory({
      ...NO_READER,
      pool: pool.pool,
      objects: gated,
      clock: () => NOW,
    });
    const { app } = appWith({ bucket, pool, laboratory });
    const first = finalistsOf(app);
    while (!bucket.reads.some((read) => specKeys.has(read.split(' ')[1] ?? ''))) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    const second = finalistsOf(app);
    for (let tick = 0; tick < 20; tick += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    release();
    expect(await second).toEqual(await first);
    expect(bucket.reads).toHaveLength(7 + 2 * 5);
  });

  it('si falla una lectura que esperaba de otra respuesta, sus lecturas en espera no empiezan', async () => {
    const reader = createLaboratoryFinalistsReader();
    const entryOf = (n: number) => {
      const item = finalistOf({ n });
      return {
        backtest_id: item.row.backtest_id,
        search_id: item.row.search_id,
        confirmation_id: null,
        strategy_version_id: item.row.strategy_version_id,
        window: 'validation' as const,
        variant: null,
        status: 'completed' as const,
        error_code: null,
        parity: 'match' as const,
        result_sha256: item.row.result_sha256,
        registered_at_utc: item.row.registered_at_utc,
      };
    };
    const shared = entryOf(1);
    const own = Array.from({ length: 8 }, (_, index) => entryOf(index + 2));
    const failure = new Error('R2 no responde');
    let failShared: () => void = () => undefined;
    const sharedGate = new Promise<void>((resolve) => {
      failShared = resolve;
    });
    let releaseOwn: () => void = () => undefined;
    const ownGate = new Promise<void>((resolve) => {
      releaseOwn = resolve;
    });
    const none = { spec: () => Promise.resolve(null), definition: () => Promise.resolve(null) };
    const first = reader.read(
      FIXTURE.search_id,
      { finalists: [{ candidate_number: 1, strategy_version_id: shared.strategy_version_id }] },
      [shared],
      {
        ...none,
        result: async () => {
          await sharedGate;
          throw failure;
        },
      },
    );
    const started: string[] = [];
    const second = reader.read(
      FIXTURE.search_id,
      {
        finalists: [shared, ...own].map((entry, index) => ({
          candidate_number: index + 1,
          strategy_version_id: entry.strategy_version_id,
        })),
      },
      [shared, ...own],
      {
        ...none,
        result: async (entry) => {
          started.push(entry.backtest_id);
          await ownGate;
          return null;
        },
      },
    );
    const settled = Promise.allSettled([first, second]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(started).toHaveLength(4);
    failShared();
    for (let tick = 0; tick < 5; tick += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    releaseOwn();
    const [a, b] = await settled;
    for (let tick = 0; tick < 5; tick += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(a).toMatchObject({ status: 'rejected', reason: failure });
    expect(b).toMatchObject({ status: 'rejected', reason: failure });
    // Las cuatro que ya leían terminan; las otras cuatro no empiezan.
    expect(started).toHaveLength(4);
  });

  it('lee de cuatro en cuatro como mucho, y desde que R2 falla no empieza otra lectura', async () => {
    const items = Array.from({ length: 12 }, (_, index) => finalistOf({ n: index + 1 }));
    const bucket = memoryBucket();
    for (const item of items) {
      put(bucket, item);
    }
    let active = 0;
    let most = 0;
    const slow: LaboratoryObjects = {
      ...bucket.store,
      get: async (key, maxBytes) => {
        active += 1;
        most = Math.max(most, active);
        await new Promise((resolve) => setImmediate(resolve));
        try {
          return await bucket.store.get(key, maxBytes);
        } finally {
          active -= 1;
        }
      },
    };
    const pool = fakePool({
      searches: [searchWith(items)],
      backtests: items.map((item) => item.row),
    });
    const laboratory = createResearchLaboratory({
      ...NO_READER,
      pool: pool.pool,
      objects: slow,
      clock: () => NOW,
    });
    const body = await finalistsOf(appWith({ bucket, pool, laboratory }).app);
    expect(body.shown).toHaveLength(5);
    expect(most).toBe(4);
    const failing = memoryBucket();
    for (const item of items) {
      put(failing, item);
    }
    failing.fail(Object.assign(new Error('r2-sintetico no responde'), { name: 'TimeoutError' }));
    const { app, lines } = appWith({
      bucket: failing,
      pool: fakePool({ searches: [searchWith(items)], backtests: items.map((item) => item.row) }),
    });
    expectError(
      await app.inject({ method: 'GET', url: FINALISTS_URL, headers: COOKIE }),
      503,
      'storage_unavailable',
    );
    expect(JSON.stringify(lines)).not.toContain('r2-sintetico');
    expect(failing.reads.length).toBeLessThanOrEqual(4);
  });

  it('una búsqueda de otra cuenta, que no existe o sin resumen es not_found sin leer R2', async () => {
    const item = finalistOf({ n: 1 });
    for (const searches of [[], [{ ...searchWith([item]), summary_id: null, summary_jcs: null }]]) {
      const bucket = memoryBucket();
      put(bucket, item);
      const { app } = appWith({ bucket, pool: fakePool({ searches, backtests: [item.row] }) });
      expectError(
        await app.inject({ method: 'GET', url: FINALISTS_URL, headers: COOKIE }),
        404,
        'not_found',
      );
      expect(bucket.reads).toEqual([]);
    }
  });
});
