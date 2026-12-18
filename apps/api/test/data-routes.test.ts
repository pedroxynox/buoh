import {
  apiErrorSchema,
  DATA_DATASETS_PAGE_SIZE,
  DATA_EVENTS_LIMIT,
  dataDatasetsPageSchema,
  dataDatasetSummariesSchema,
  dataEventsSchema,
  dataHealthSchema,
  type DataDataset,
  type DataDatasetsPage,
  type DataDatasetSummaries,
  type DataEvent,
  type DataEvents,
  type DataEventsSequence,
  type DataHealth,
} from '@buoh/contracts';
import type { LightMyRequestResponse } from 'fastify';
import { describe, expect, it } from 'vitest';

import type { AuthenticatedSession, SessionService } from '../src/accounts/sessions.js';
import { SESSION_COOKIE_NAME } from '../src/auth/session-token.js';
import type { DataReader } from '../src/data/reader.js';
import { apiRoutes } from '../src/routes.js';
import {
  EXPECTED_JSON_HEADERS,
  routeDeps,
  testApp,
  testRequestId,
  useDeterminismGuards,
} from './support.js';

// Las lecturas de solo PostgreSQL (ADR-0019 §8): `GET /api/v1/datos/salud` y
// `GET /api/v2/datos/eventos` y `GET /api/v3/datos/datasets` con sus páginas, con un lector y un servicio de sesiones falsos. Necesitan una sesión,
// renuevan su inactividad solo con el token CSRF, responden `not_ready` sin la credencial de lectura
// y validan la salida con `DataHealth` y `DataEvents`. La lectura contra PostgreSQL está en
// integration/data.test.ts y en integration/data-events.test.ts.
useDeterminismGuards();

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
const URL = '/api/v1/datos/salud';

const HEALTH: DataHealth = {
  log: 2,
  observation: {
    status: 'completed',
    observed_at_utc: '2026-11-04T12:55:31.204Z',
    report: {
      backlog_bytes: 0,
      backlog_count: 0,
      connection_state: 'connected',
      execution_mode: 'disabled',
      last_event_time_utc: '2026-11-04T12:55:29.000Z',
      last_observation_id: '01900000-0000-7000-8000-000000000001',
      last_published_dataset_id: null,
      last_received_at_utc: '2026-11-04T12:55:29.412Z',
      open_condition_types: [],
      schema_version: '1.0.0',
      service_health: 'healthy',
      source: 'deriv_options',
    },
    alerts: [],
  },
};

/** Las sesiones falsas: solo vale la cookie `SID`; anotan cada llamada. */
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

/** Una API con el lector `reader`, o sin lector (`null`), y si tiene sus migraciones. */
function appWithReader(reader: Partial<DataReader> | null, ready = true) {
  const calls: string[] = [];
  const data: DataReader | null =
    reader === null
      ? null
      : {
          health: () => {
            calls.push('health');
            return reader.health?.() ?? Promise.reject(new Error('sin salud en esta prueba'));
          },
          events: () => {
            calls.push('events');
            return reader.events?.() ?? Promise.reject(new Error('sin eventos en esta prueba'));
          },
          datasetSummaries: () => {
            calls.push('datasetSummaries');
            return (
              reader.datasetSummaries?.() ??
              Promise.reject(new Error('sin resumen de datasets en esta prueba'))
            );
          },
          datasetsPage: (sequence, page) => {
            calls.push(`datasetsPage ${sequence} ${String(page)}`);
            return (
              reader.datasetsPage?.(sequence, page) ??
              Promise.reject(new Error('sin páginas de datasets en esta prueba'))
            );
          },
        };
  const built = testApp(
    apiRoutes(
      routeDeps({ readiness: { isReady: () => ready }, sessions: fakeSessions(calls), data }),
    ),
  );
  return { ...built, calls };
}

/** Una API con el lector de la salud `health`, o sin lector (`null`). */
function appWith(health: DataReader['health'] | null, ready = true) {
  return appWithReader(health === null ? null : { health }, ready);
}

function expectError(response: LightMyRequestResponse, status: number, code: string): void {
  expect(response.statusCode).toBe(status);
  expect(apiErrorSchema.parse(response.json()).error.code).toBe(code);
  for (const [name, value] of Object.entries(EXPECTED_JSON_HEADERS)) {
    expect(response.headers[name], name).toBe(value);
  }
}

describe('GET /api/v1/datos/salud (ADR-0019 §8)', () => {
  it('con sesión devuelve el log activo y su última observación, con las cabeceras del JSON y la cuenta en el registro', async () => {
    const { app, calls, lines } = appWith(() => Promise.resolve(HEALTH));
    const response = await app.inject({ method: 'GET', url: URL, headers: COOKIE });
    expect(response.statusCode).toBe(200);
    expect(dataHealthSchema.parse(response.json())).toEqual(HEALTH);
    for (const [name, value] of Object.entries(EXPECTED_JSON_HEADERS)) {
      expect(response.headers[name], name).toBe(value);
    }
    expect(calls).toEqual(['authenticate', 'health']);
    expect(lines).toEqual([
      {
        event: 'api_request',
        method: 'GET',
        route: URL,
        status: 200,
        duration_ms: 5,
        request_id: testRequestId(1),
        account_id: ACCOUNT,
      },
    ]);
  });

  it('también sin log activo, o sin observación todavía, y con una que falló', async () => {
    for (const health of [
      { log: null, observation: null },
      { log: 3, observation: null },
      {
        log: 3,
        observation: {
          status: 'failed',
          observed_at_utc: '2026-11-09T00:00:31.000Z',
          reason: 'child_timeout',
          code: null,
        },
      },
    ] satisfies DataHealth[]) {
      const { app } = appWith(() => Promise.resolve(health));
      const response = await app.inject({ method: 'GET', url: URL, headers: COOKIE });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual(health);
    }
  });

  it('renueva la inactividad solo con el token CSRF: una actualización automática no', async () => {
    const plain = appWith(() => Promise.resolve(HEALTH));
    await plain.app.inject({ method: 'GET', url: URL, headers: COOKIE });
    expect(plain.calls).toEqual(['authenticate', 'health']);

    const owner = appWith(() => Promise.resolve(HEALTH));
    await owner.app.inject({
      method: 'GET',
      url: URL,
      headers: { ...COOKIE, 'x-csrf-token': CSRF },
    });
    expect(owner.calls).toEqual(['authenticate', 'renewActivity', 'health']);

    const wrong = appWith(() => Promise.resolve(HEALTH));
    await wrong.app.inject({
      method: 'GET',
      url: URL,
      headers: { ...COOKIE, 'x-csrf-token': 'b'.repeat(64) },
    });
    expect(wrong.calls).toEqual(['authenticate', 'health']);
  });

  it('sin sesión responde unauthenticated sin leer nada, también sin la credencial de lectura', async () => {
    for (const health of [() => Promise.resolve(HEALTH), null]) {
      const { app, calls } = appWith(health);
      expectError(await app.inject({ method: 'GET', url: URL }), 401, 'unauthenticated');
      expectError(
        await app.inject({
          method: 'GET',
          url: URL,
          headers: { cookie: `${SESSION_COOKIE_NAME}=otra` },
        }),
        401,
        'unauthenticated',
      );
      expect(calls).not.toContain('health');
    }
  });

  it('sin la credencial de lectura responde not_ready, con la sesión ya comprobada', async () => {
    const { app, calls } = appWith(null);
    expectError(await app.inject({ method: 'GET', url: URL, headers: COOKIE }), 503, 'not_ready');
    expect(calls).toEqual(['authenticate']);
  });

  it('sin las migraciones de la API responde not_ready sin mirar la sesión', async () => {
    const { app, calls } = appWith(() => Promise.resolve(HEALTH), false);
    expectError(await app.inject({ method: 'GET', url: URL, headers: COOKIE }), 503, 'not_ready');
    expect(calls).toEqual([]);
  });

  it('si PostgreSQL no responde, postgres_unavailable con el código en el registro y nunca el mensaje', async () => {
    const failure = Object.assign(new Error('connect ECONNREFUSED dpg-sintetico:5432'), {
      code: 'ECONNREFUSED',
    });
    const { app, lines } = appWith(() => Promise.reject(failure));
    const response = await app.inject({ method: 'GET', url: URL, headers: COOKIE });
    expectError(response, 503, 'postgres_unavailable');
    expect(lines).toContainEqual({
      event: 'api_error',
      request_id: testRequestId(1),
      error: 'ECONNREFUSED',
    });
    expect(JSON.stringify(lines)).not.toContain('dpg-sintetico');
    expect(response.body).not.toContain('dpg-sintetico');
  });

  it('un informe guardado sin su forma, o una salida que no cumple DataHealth, es internal', async () => {
    class StoredHealthError extends TypeError {
      override readonly name = 'StoredHealthError';
    }
    const stored = appWith(() => Promise.reject(new StoredHealthError('informe con datos')));
    const response = await stored.app.inject({ method: 'GET', url: URL, headers: COOKIE });
    expectError(response, 500, 'internal');
    expect(stored.lines).toContainEqual({
      event: 'api_error',
      request_id: testRequestId(1),
      error: 'StoredHealthError',
    });
    expect(response.body).not.toContain('informe con datos');

    // Una observación sin log activo no cumple el contrato.
    const invalid = appWith(() =>
      Promise.resolve({ log: null, observation: HEALTH.observation } as unknown as DataHealth),
    );
    expectError(
      await invalid.app.inject({ method: 'GET', url: URL, headers: COOKIE }),
      500,
      'internal',
    );
  });

  it('no admite parámetros de consulta', async () => {
    const { app, calls } = appWith(() => Promise.resolve(HEALTH));
    expectError(
      await app.inject({ method: 'GET', url: `${URL}?log=1`, headers: COOKIE }),
      400,
      'invalid_request',
    );
    expect(calls).not.toContain('health');
  });
});

const EVENTS_URL = '/api/v2/datos/eventos';

const hex = (digit: string) => digit.repeat(64);

const CATALOG_VERSION: DataEvent = {
  kind: 'catalog_version',
  log: 2,
  at_utc: '2026-11-06T21:12:31.681Z',
  source: 'deriv_options',
  version: 35,
  snapshot_id: `sha256:${hex('e')}`,
  content_sha256: hex('f'),
  entry_count: 89,
};

/**
 * Lo que guardó producción el 2026-11-09 en el log 3, con identificadores inventados: una escritura
 * en R2 que falló, la condición que abrió y su resolución, y una versión del catálogo del log 2.
 */
const LIVE_EVENTS: DataEventsSequence = {
  sequence: 'R_100',
  logs: [4, 3, 2],
  events: [
    {
      kind: 'condition',
      log: 3,
      at_utc: '2026-11-09T14:00:20.511Z',
      source: 'deriv_options',
      condition_event_id: `sha256:${hex('c')}`,
      condition_key: `persistence_unavailable:sha256:${hex('d')}`,
      condition_type: 'persistence_unavailable',
      symbol: null,
      action: 'resolved',
      resolution_reason: 'persistence_restored',
    },
    {
      kind: 'condition',
      log: 3,
      at_utc: '2026-11-09T14:00:00.124Z',
      source: 'deriv_options',
      condition_event_id: `sha256:${hex('b')}`,
      condition_key: `persistence_unavailable:sha256:${hex('d')}`,
      condition_type: 'persistence_unavailable',
      symbol: null,
      action: 'opened',
      resolution_reason: null,
    },
    {
      kind: 'incident',
      log: 3,
      at_utc: '2026-11-09T14:00:00.124Z',
      source: 'deriv_options',
      incident_id: `sha256:${hex('a')}`,
      incident_type: 'persistence_unavailable',
      severity: 'critical',
      symbol: null,
      evidence: { stage: 'raw_object_write', reason: 'ServiceUnavailable' },
    },
    CATALOG_VERSION,
  ],
  truncated: false,
};
/** Con la publicación de un dataset de los lotes, en su secuencia (ADR-0021 §5). */
const EVENTS: DataEvents = {
  sequences: [
    LIVE_EVENTS,
    {
      sequence: 'lotes_velas',
      logs: [],
      events: [
        {
          kind: 'publication',
          log: 1,
          at_utc: '2026-11-27T00:05:00.000Z',
          source: 'deriv_options',
          dataset_id: `sha256:${hex('9')}`,
          publication_id: '019b76da-a800-7000-8000-000000000099',
          state: 'active',
        },
      ],
      truncated: false,
    },
  ],
};

describe('GET /api/v2/datos/eventos (ADR-0019 §5 y §8; ADR-0021 §5)', () => {
  it('los eventos ya no responden en /api/v1/, ni los datasets en /api/v1/ ni en /api/v2/: sus mensajes cambiaron (ADR-0019 §6; ADR-0032 §2)', async () => {
    for (const url of [
      '/api/v1/datos/eventos',
      '/api/v1/datos/datasets',
      '/api/v2/datos/datasets',
    ]) {
      const { app, calls } = appWithReader({
        datasetSummaries: () => Promise.resolve(SUMMARIES),
        events: () => Promise.resolve(EVENTS),
      });
      expectError(await app.inject({ method: 'GET', url, headers: COOKIE }), 404, 'not_found');
      expect(calls, url).not.toContain('events');
      expect(calls, url).not.toContain('datasetSummaries');
    }
  });

  it('con sesión devuelve los eventos de datos, con las cabeceras del JSON y la cuenta en el registro', async () => {
    const { app, calls, lines } = appWithReader({ events: () => Promise.resolve(EVENTS) });
    const response = await app.inject({ method: 'GET', url: EVENTS_URL, headers: COOKIE });
    expect(response.statusCode).toBe(200);
    expect(dataEventsSchema.parse(response.json())).toEqual(EVENTS);
    for (const [name, value] of Object.entries(EXPECTED_JSON_HEADERS)) {
      expect(response.headers[name], name).toBe(value);
    }
    expect(calls).toEqual(['authenticate', 'events']);
    expect(lines).toEqual([
      {
        event: 'api_request',
        method: 'GET',
        route: EVENTS_URL,
        status: 200,
        duration_ms: 5,
        request_id: testRequestId(1),
        account_id: ACCOUNT,
      },
    ]);
  });

  it('también sin ningún log, con logs sin eventos y con una lista cortada', async () => {
    const full: DataEvents = {
      sequences: [
        {
          sequence: 'R_100',
          logs: [2],
          events: Array.from({ length: DATA_EVENTS_LIMIT }, () => CATALOG_VERSION),
          truncated: true,
        },
      ],
    };
    for (const events of [
      { sequences: [] },
      { sequences: [{ sequence: 'R_100', logs: [4, 3], events: [], truncated: false }] },
      full,
    ] satisfies DataEvents[]) {
      const { app } = appWithReader({ events: () => Promise.resolve(events) });
      const response = await app.inject({ method: 'GET', url: EVENTS_URL, headers: COOKIE });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual(events);
    }
  });

  it('renueva la inactividad solo con el token CSRF: una lectura automática no', async () => {
    const plain = appWithReader({ events: () => Promise.resolve(EVENTS) });
    await plain.app.inject({ method: 'GET', url: EVENTS_URL, headers: COOKIE });
    expect(plain.calls).toEqual(['authenticate', 'events']);

    const owner = appWithReader({ events: () => Promise.resolve(EVENTS) });
    await owner.app.inject({
      method: 'GET',
      url: EVENTS_URL,
      headers: { ...COOKIE, 'x-csrf-token': CSRF },
    });
    expect(owner.calls).toEqual(['authenticate', 'renewActivity', 'events']);
  });

  it('sin sesión responde unauthenticated sin leer nada, también sin la credencial de lectura', async () => {
    for (const reader of [{ events: () => Promise.resolve(EVENTS) }, null]) {
      const { app, calls } = appWithReader(reader);
      expectError(await app.inject({ method: 'GET', url: EVENTS_URL }), 401, 'unauthenticated');
      expect(calls).not.toContain('events');
    }
  });

  it('sin la credencial de lectura responde not_ready, con la sesión ya comprobada, y sin las migraciones, sin mirarla', async () => {
    const reader = appWithReader(null);
    expectError(
      await reader.app.inject({ method: 'GET', url: EVENTS_URL, headers: COOKIE }),
      503,
      'not_ready',
    );
    expect(reader.calls).toEqual(['authenticate']);

    const migrations = appWithReader({ events: () => Promise.resolve(EVENTS) }, false);
    expectError(
      await migrations.app.inject({ method: 'GET', url: EVENTS_URL, headers: COOKIE }),
      503,
      'not_ready',
    );
    expect(migrations.calls).toEqual([]);
  });

  it('si PostgreSQL no responde, postgres_unavailable con el código en el registro y nunca el mensaje', async () => {
    const failure = Object.assign(new Error('connect ECONNREFUSED dpg-sintetico:5432'), {
      code: 'ECONNREFUSED',
    });
    const { app, lines } = appWithReader({ events: () => Promise.reject(failure) });
    const response = await app.inject({ method: 'GET', url: EVENTS_URL, headers: COOKIE });
    expectError(response, 503, 'postgres_unavailable');
    expect(lines).toContainEqual({
      event: 'api_error',
      request_id: testRequestId(1),
      error: 'ECONNREFUSED',
    });
    expect(JSON.stringify(lines)).not.toContain('dpg-sintetico');
    expect(response.body).not.toContain('dpg-sintetico');
  });

  it('una fila que no pasa sus comprobaciones, o una salida que no cumple DataEvents, es internal', async () => {
    class DataEventIntegrityError extends TypeError {
      override readonly name = 'DataEventIntegrityError';
    }
    const stored = appWithReader({
      events: () => Promise.reject(new DataEventIntegrityError('fila con datos')),
    });
    const response = await stored.app.inject({ method: 'GET', url: EVENTS_URL, headers: COOKIE });
    expectError(response, 500, 'internal');
    expect(stored.lines).toContainEqual({
      event: 'api_error',
      request_id: testRequestId(1),
      error: 'DataEventIntegrityError',
    });
    expect(response.body).not.toContain('fila con datos');

    // Del más viejo al más nuevo, de un log que no se leyó o con las secuencias sin orden, no
    // cumple el contrato.
    for (const invalid of [
      { sequences: [{ ...LIVE_EVENTS, events: [...LIVE_EVENTS.events].reverse() }] },
      { sequences: [{ ...LIVE_EVENTS, logs: [4, 3] }] },
      { sequences: [...EVENTS.sequences].reverse() },
    ]) {
      const app = appWithReader({ events: () => Promise.resolve(invalid) });
      expectError(
        await app.app.inject({ method: 'GET', url: EVENTS_URL, headers: COOKIE }),
        500,
        'internal',
      );
    }
  });

  it('no admite parámetros de consulta', async () => {
    const { app, calls } = appWithReader({ events: () => Promise.resolve(EVENTS) });
    expectError(
      await app.inject({ method: 'GET', url: `${EVENTS_URL}?limit=1`, headers: COOKIE }),
      400,
      'invalid_request',
    );
    expect(calls).not.toContain('events');
  });
});

const DATASETS_URL = '/api/v3/datos/datasets';
/** La publicación de un dataset de la lista, desde la que sigue su página. */
const PUBLICATION = '019b76da-a800-7000-8000-000000000042';
const DATASET: DataDataset = {
  dataset_id: `sha256:${'1'.repeat(64)}`,
  publication_id: '019b76da-a800-7000-8000-000000000042',
  published_at_utc: '2026-11-14T12:21:23.290Z',
  source: 'deriv_options',
  symbols: ['R_100'],
  log: 1,
  first_segment: 0,
  last_segment: 71,
  event_time_from_utc: '2026-11-01T00:06:06.000Z',
  event_time_to_utc: '2026-11-01T05:59:58.000Z',
  source_event_count: 11_226,
  raw_frame_count: 11_200,
  normalized_tick_count: 11_190,
  incident_count: 1,
  condition_event_count: 2,
  quality_rule_version: '3.0.0',
  quality_profile_id: 'deriv_options-publication-v1-R_100',
  clean: true,
  pending_continuity_symbols: [],
  open_condition_types: [],
  incidents: [{ incident_type: 'connection_lost', severity: 'warning', count: 1 }],
  verifications: {
    verify_only: {
      status: 'passed',
      verified_at_utc: '2026-11-14T12:21:33.759Z',
      error_code: null,
    },
    recompute: null,
  },
  batch: null,
};
/** Un día de velas de los lotes, con su core 1.1.0 y las incidencias de los lotes. */
const CANDLES: DataDataset = {
  ...DATASET,
  dataset_id: `sha256:${'2'.repeat(64)}`,
  publication_id: '019b76da-a800-7000-8000-000000000043',
  symbols: ['frxXAUUSD'],
  event_time_from_utc: null,
  event_time_to_utc: null,
  normalized_tick_count: 0,
  incident_count: 2,
  quality_rule_version: '4.0.0',
  quality_profile_id: 'deriv_options-lotes-v1-velas',
  incidents: [
    { incident_type: 'candle_missing', severity: 'error', count: 1 },
    { incident_type: 'candle_repeated', severity: 'warning', count: 1 },
  ],
  batch: {
    candle_time_from_utc: '2026-11-26T00:00:00.000Z',
    candle_time_to_utc: '2026-11-26T21:59:00.000Z',
    market_candle_count: 1319,
    trading_session_count: 1,
    contract_offer_count: 0,
    contract_quote_count: 0,
  },
};
const SUMMARIES: DataDatasetSummaries = {
  sequences: [
    {
      sequence: 'R_100',
      dataset_count: 1,
      latest_published_at_utc: DATASET.published_at_utc,
      verified_count: 1,
      failed_count: 0,
      pending_count: 0,
      with_incidents_count: 1,
    },
    {
      sequence: 'lotes_velas',
      dataset_count: 1,
      latest_published_at_utc: CANDLES.published_at_utc,
      verified_count: 0,
      failed_count: 0,
      pending_count: 1,
      with_incidents_count: 0,
    },
  ],
};
const PAGE: DataDatasetsPage = {
  sequence: 'R_100',
  page: 1,
  page_count: 1,
  dataset_count: 1,
  datasets: [DATASET],
};
const PAGE_URL = `${DATASETS_URL}/R_100?page=1`;
const PAGE_ROUTE = `${DATASETS_URL}/:sequence`;

describe('GET /api/v3/datos/datasets (ADR-0032 §2)', () => {
  it('con sesión devuelve el resumen de cada secuencia, con las cabeceras del JSON y la cuenta en el registro', async () => {
    const { app, calls, lines } = appWithReader({
      datasetSummaries: () => Promise.resolve(SUMMARIES),
    });
    const response = await app.inject({ method: 'GET', url: DATASETS_URL, headers: COOKIE });
    expect(response.statusCode).toBe(200);
    expect(dataDatasetSummariesSchema.parse(response.json())).toEqual(SUMMARIES);
    for (const [name, value] of Object.entries(EXPECTED_JSON_HEADERS)) {
      expect(response.headers[name], name).toBe(value);
    }
    expect(calls).toEqual(['authenticate', 'datasetSummaries']);
    expect(lines).toEqual([
      {
        event: 'api_request',
        method: 'GET',
        route: DATASETS_URL,
        status: 200,
        duration_ms: 5,
        request_id: testRequestId(1),
        account_id: ACCOUNT,
      },
    ]);
    const empty = appWithReader({ datasetSummaries: () => Promise.resolve({ sequences: [] }) });
    const none = await empty.app.inject({ method: 'GET', url: DATASETS_URL, headers: COOKIE });
    expect(none.statusCode).toBe(200);
    expect(none.json()).toEqual({ sequences: [] });
  });

  it('renueva la inactividad solo con el token CSRF: una lectura automática no', async () => {
    const plain = appWithReader({ datasetSummaries: () => Promise.resolve(SUMMARIES) });
    await plain.app.inject({ method: 'GET', url: DATASETS_URL, headers: COOKIE });
    expect(plain.calls).toEqual(['authenticate', 'datasetSummaries']);
    const owner = appWithReader({ datasetSummaries: () => Promise.resolve(SUMMARIES) });
    await owner.app.inject({
      method: 'GET',
      url: DATASETS_URL,
      headers: { ...COOKIE, 'x-csrf-token': CSRF },
    });
    expect(owner.calls).toEqual(['authenticate', 'renewActivity', 'datasetSummaries']);
  });

  it('sin sesión responde unauthenticated sin leer nada; sin la credencial de lectura, not_ready', async () => {
    for (const url of [DATASETS_URL, PAGE_URL]) {
      for (const reader of [
        {
          datasetSummaries: () => Promise.resolve(SUMMARIES),
          datasetsPage: () => Promise.resolve(PAGE),
        },
        null,
      ]) {
        const { app, calls } = appWithReader(reader);
        expectError(await app.inject({ method: 'GET', url }), 401, 'unauthenticated');
        expect(calls).toEqual(['authenticate']);
      }
      const missing = appWithReader(null);
      expectError(
        await missing.app.inject({ method: 'GET', url, headers: COOKIE }),
        503,
        'not_ready',
      );
    }
  });

  it('una fila que no pasa sus comprobaciones, o una salida que no cumple su contrato, es internal', async () => {
    class DatasetIntegrityError extends TypeError {
      override readonly name = 'DatasetIntegrityError';
    }
    for (const url of [DATASETS_URL, PAGE_URL]) {
      const stored = appWithReader({
        datasetSummaries: () => Promise.reject(new DatasetIntegrityError('fila con datos')),
        datasetsPage: () => Promise.reject(new DatasetIntegrityError('fila con datos')),
      });
      const response = await stored.app.inject({ method: 'GET', url, headers: COOKIE });
      expectError(response, 500, 'internal');
      expect(stored.lines).toContainEqual({
        event: 'api_error',
        request_id: testRequestId(1),
        error: 'DatasetIntegrityError',
      });
      expect(response.body).not.toContain('fila con datos');
    }
    for (const sequences of [
      [...SUMMARIES.sequences].reverse(),
      [{ ...SUMMARIES.sequences[0], pending_count: 1 }],
    ]) {
      const invalid = appWithReader({
        datasetSummaries: () => Promise.resolve({ sequences } as DataDatasetSummaries),
      });
      expectError(
        await invalid.app.inject({ method: 'GET', url: DATASETS_URL, headers: COOKIE }),
        500,
        'internal',
      );
    }
    for (const page of [
      { ...PAGE, datasets: [{ ...DATASET, incident_count: 2 }] },
      { ...PAGE, dataset_count: 2 },
      { ...PAGE, datasets: [] },
    ]) {
      const invalid = appWithReader({ datasetsPage: () => Promise.resolve(page) });
      expectError(
        await invalid.app.inject({ method: 'GET', url: PAGE_URL, headers: COOKIE }),
        500,
        'internal',
      );
    }
  });

  it('el resumen no admite parámetros de consulta', async () => {
    const { app, calls } = appWithReader({ datasetSummaries: () => Promise.resolve(SUMMARIES) });
    for (const query of ['page=1', `before=${PUBLICATION}`]) {
      expectError(
        await app.inject({ method: 'GET', url: `${DATASETS_URL}?${query}`, headers: COOKIE }),
        400,
        'invalid_request',
      );
    }
    expect(calls).toEqual([]);
  });
});

describe('GET /api/v3/datos/datasets/{sequence}?page=<n> (ADR-0032 §2)', () => {
  it('devuelve la página de la secuencia, y la ruta en el registro, sin la secuencia ni la consulta', async () => {
    const pages: DataDatasetsPage[] = [
      PAGE,
      // Una página después de la última, vacía, con los totales.
      { ...PAGE, page: 2, datasets: [] },
      {
        sequence: 'lotes_velas',
        page: 2,
        page_count: 2,
        dataset_count: DATA_DATASETS_PAGE_SIZE + 1,
        datasets: [CANDLES],
      },
    ];
    for (const page of pages) {
      const { app, calls, lines } = appWithReader({
        datasetsPage: () => Promise.resolve(page),
      });
      const response = await app.inject({
        method: 'GET',
        url: `${DATASETS_URL}/${page.sequence}?page=${String(page.page)}`,
        headers: COOKIE,
      });
      expect(response.statusCode).toBe(200);
      expect(dataDatasetsPageSchema.parse(response.json())).toEqual(page);
      expect(calls).toEqual(['authenticate', `datasetsPage ${page.sequence} ${String(page.page)}`]);
      expect(lines).toContainEqual(
        expect.objectContaining({ event: 'api_request', route: PAGE_ROUTE, status: 200 }),
      );
    }
  });

  it('una secuencia sin datasets publicados en este entorno responde not_found', async () => {
    const { app, calls } = appWithReader({ datasetsPage: () => Promise.resolve(null) });
    expectError(
      await app.inject({ method: 'GET', url: `${DATASETS_URL}/R_50?page=1`, headers: COOKIE }),
      404,
      'not_found',
    );
    expect(calls).toEqual(['authenticate', 'datasetsPage R_50 1']);
  });

  it('no admite una página que no es un número de 1 a 99999, otra consulta ni una secuencia mal formada', async () => {
    for (const url of [
      `${DATASETS_URL}/R_100`,
      `${DATASETS_URL}/R_100?page=0`,
      `${DATASETS_URL}/R_100?page=01`,
      `${DATASETS_URL}/R_100?page=100000`,
      `${DATASETS_URL}/R_100?page=-1`,
      `${DATASETS_URL}/R_100?page=1.5`,
      `${DATASETS_URL}/R_100?page=1&page=2`,
      `${DATASETS_URL}/R_100?page=1&limit=20`,
      `${DATASETS_URL}/lotes-velas?page=1`,
      `${DATASETS_URL}/${'a'.repeat(65)}?page=1`,
    ]) {
      const { app, calls } = appWithReader({ datasetsPage: () => Promise.resolve(PAGE) });
      expectError(
        await app.inject({ method: 'GET', url, headers: COOKIE }),
        400,
        'invalid_request',
      );
      // La petición se valida antes de mirar la sesión.
      expect(calls, url).toEqual([]);
    }
  });
});
