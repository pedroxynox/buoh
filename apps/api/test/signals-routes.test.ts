import { readFileSync } from 'node:fs';

import {
  apiErrorSchema,
  signalsEngineEventsSchema,
  signalsEngineSchema,
  signalsSchema,
  strategyActionSchema,
  strategyEngineLogSchema,
  strategyShadowReportSchema,
  STRATEGY_ACTION_REJECTIONS,
  type ShadowEngineStatus,
  type SignalEvent,
  type Signals,
  type SignalsEngine,
  type SignalsEngineEvents,
  type StrategyAction,
  type StrategyEngineLog,
  type StrategyShadowReport,
} from '@buoh/contracts';
import type { LightMyRequestResponse } from 'fastify';
import { describe, expect, it } from 'vitest';

import type { AuthenticatedSession, SessionService } from '../src/accounts/sessions.js';
import { SESSION_COOKIE_NAME } from '../src/auth/session-token.js';
import { apiRoutes } from '../src/routes.js';
import type { SignalsReader } from '../src/signals/reader.js';
import {
  EngineStatusUnreadableError,
  StrategyActionRejectedError,
} from '../src/strategies/actions.js';
import type { StrategyRegistry } from '../src/strategies/registry.js';
import { EXPECTED_JSON_HEADERS, routeDeps, testApp, useDeterminismGuards } from './support.js';

// Las rutas de las señales (ADR-0026 §4 y §6; PR 5 de su §13), con un lector, un registro y unas
// sesiones falsos: `GET /api/v1/senales/motor`, `GET /api/v1/senales`, `GET /api/v1/senales/eventos`
// y `GET /api/v1/estrategias/{id}/registro` y, desde el PR 7c de su §13,
// `GET /api/v1/estrategias/{id}/shadow`, que necesitan una sesión, solo leen la cuenta de la sesión y
// no renuevan la inactividad sin el token CSRF; y `POST /api/v1/estrategias/{id}/accion`,
// que pide además el token CSRF, renueva la inactividad y responde action_rejected con su motivo. El
// estado y las señales son los del fixture de los contratos del motor. Lo que leen y escriben contra
// PostgreSQL está en integration/signals.test.ts.
useDeterminismGuards();

const fixture = JSON.parse(
  readFileSync(
    new URL('../../../packages/contracts/test/fixtures/shadow-contracts.json', import.meta.url),
    'utf8',
  ),
) as { chain: Record<string, unknown>[]; signals: SignalEvent[]; status: ShadowEngineStatus };

const SID = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
const CSRF = 'a'.repeat(64);
const ACCOUNT = '01900000-0000-7000-8000-000000000001';
const SESSION: AuthenticatedSession = {
  sessionId: '01900000-0000-7000-8000-00000000b001',
  sessionSecret: SID,
  accountId: ACCOUNT,
  lastActivityMs: 0,
};
const COOKIE = { cookie: `${SESSION_COOKIE_NAME}=${SID}` };
const VERSION = fixture.status.versions[0]?.strategy_version_id ?? '';
const READ_AT = '2027-01-20T00:01:20.000Z';

const ENGINE: SignalsEngine = { read_at_utc: READ_AT, status: fixture.status };
const SIGNALS: Signals = {
  read_at_utc: READ_AT,
  signals: [fixture.signals[1], fixture.signals[0]].filter((item) => item !== undefined),
  truncated: false,
};
/** El elemento `index` de una lista del fixture, que tiene que estar. */
function at<T>(list: readonly T[], index: number): T {
  const item = list[index];
  if (item === undefined) {
    throw new TypeError(`Falta el elemento ${String(index)} del fixture.`);
  }
  return item;
}

const STOP = at(fixture.chain, 4);
const STOP_ENTRY = {
  strategy_version_id: VERSION,
  chain_number: 4,
  row_sha256: STOP['row_sha256'] as string,
  instant_utc: STOP['instant_utc'] as string,
  kind: 'detener' as const,
  cause: 'data_stale' as const,
};
const EVENTS: SignalsEngineEvents = { events: [STOP_ENTRY], truncated: false };
const LOG: StrategyEngineLog = {
  version_id: VERSION,
  read_at_utc: READ_AT,
  rows: [STOP_ENTRY],
  truncated: false,
};
const SHADOW_REPORT: StrategyShadowReport = {
  version_id: VERSION,
  read_at_utc: READ_AT,
  engine_version: 'shadow-engine-1.0.0',
  last_row_utc: STOP['instant_utc'] as string,
  results: null,
  drift: { basis: null, latest_test: null, tests: 0, drift_pauses: 0 },
};
const PAUSED: StrategyAction = {
  version_id: VERSION,
  action: 'pause',
  event: {
    event_id: '01947a00-0000-7000-8000-0000000000e1',
    state: 'paused',
    actor: 'account',
    reason: 'paused',
    recorded_at_utc: READ_AT,
    audit_event_id: '01947a00-0000-7000-8000-0000000000a1',
  },
};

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

function fakeReader(
  calls: string[],
  log: StrategyEngineLog | null = LOG,
  shadow: StrategyShadowReport | null = SHADOW_REPORT,
): SignalsReader {
  return {
    driftSample: () => Promise.resolve(null),
    shadowReport: (accountId, versionId) => {
      calls.push(`shadow:${accountId}:${versionId}`);
      return Promise.resolve(shadow);
    },
    engine: (accountId) => {
      calls.push(`engine:${accountId}`);
      return Promise.resolve(ENGINE);
    },
    signals: (accountId) => {
      calls.push(`signals:${accountId}`);
      return Promise.resolve(SIGNALS);
    },
    events: (accountId) => {
      calls.push(`events:${accountId}`);
      return Promise.resolve(EVENTS);
    },
    log: (accountId, versionId) => {
      calls.push(`log:${accountId}:${versionId}`);
      return Promise.resolve(log);
    },
    latestStatus: () => Promise.resolve(fixture.status),
    latestIntegrityIncidentAt: () => Promise.resolve(null),
  };
}

function fakeRegistry(
  calls: string[],
  act: () => Promise<StrategyAction | null>,
): StrategyRegistry {
  const unused = () => Promise.reject(new Error('Esta prueba solo usa las acciones.'));
  return {
    list: unused,
    version: unused,
    evidence: unused,
    decide: unused,
    act: (input) => {
      calls.push(
        `act:${input.session.accountId}:${input.versionId}:${input.request.action}:${String(input.request.text)}`,
      );
      return act();
    },
  };
}

function appWith(
  options: {
    readonly signals?: SignalsReader | null;
    readonly log?: StrategyEngineLog | null;
    readonly shadow?: StrategyShadowReport | null;
    readonly act?: () => Promise<StrategyAction | null>;
  } = {},
) {
  const calls: string[] = [];
  const signals =
    options.signals === undefined
      ? fakeReader(calls, options.log, options.shadow)
      : options.signals;
  const built = testApp(
    apiRoutes(
      routeDeps({
        sessions: fakeSessions(calls),
        signals,
        strategies: fakeRegistry(calls, options.act ?? (() => Promise.resolve(PAUSED))),
      }),
    ),
  );
  return { ...built, calls };
}

function expectError(response: LightMyRequestResponse, status: number, code: string): void {
  expect(response.statusCode).toBe(status);
  expect(apiErrorSchema.parse(response.json()).error.code).toBe(code);
  for (const [name, value] of Object.entries(EXPECTED_JSON_HEADERS)) {
    expect(response.headers[name], name).toBe(value);
  }
}

const READS = [
  {
    url: '/api/v1/senales/motor',
    call: `engine:${ACCOUNT}`,
    schema: signalsEngineSchema,
    body: ENGINE,
  },
  { url: '/api/v1/senales', call: `signals:${ACCOUNT}`, schema: signalsSchema, body: SIGNALS },
  {
    url: '/api/v1/senales/eventos',
    call: `events:${ACCOUNT}`,
    schema: signalsEngineEventsSchema,
    body: EVENTS,
  },
  {
    url: `/api/v1/estrategias/${VERSION}/registro`,
    call: `log:${ACCOUNT}:${VERSION}`,
    schema: strategyEngineLogSchema,
    body: LOG,
  },
  {
    url: `/api/v1/estrategias/${VERSION}/shadow`,
    call: `shadow:${ACCOUNT}:${VERSION}`,
    schema: strategyShadowReportSchema,
    body: SHADOW_REPORT,
  },
] as const;

describe('las lecturas del motor de señales (ADR-0026 §6)', () => {
  it.each(READS)(
    '$url da lo de la cuenta de la sesión, sin renovar la inactividad',
    async (read) => {
      const { app, calls } = appWith();
      const response = await app.inject({ method: 'GET', url: read.url, headers: COOKIE });
      expect(response.statusCode).toBe(200);
      expect(read.schema.parse(response.json())).toEqual(read.body);
      for (const [name, value] of Object.entries(EXPECTED_JSON_HEADERS)) {
        expect(response.headers[name], name).toBe(value);
      }
      expect(calls).toEqual(['authenticate', read.call]);
    },
  );

  it.each(READS)('$url con el token CSRF renueva la inactividad', async (read) => {
    const { app, calls } = appWith();
    await app.inject({
      method: 'GET',
      url: read.url,
      headers: { ...COOKIE, 'x-csrf-token': CSRF },
    });
    expect(calls).toEqual(['authenticate', 'renewActivity', read.call]);
  });

  it.each(READS)('$url sin sesión responde unauthenticated sin leer nada', async (read) => {
    const { app, calls } = appWith();
    expectError(await app.inject({ method: 'GET', url: read.url }), 401, 'unauthenticated');
    expect(calls).toEqual(['authenticate']);
  });

  it.each(READS)('$url sin la credencial de lectura responde not_ready', async (read) => {
    const { app } = appWith({ signals: null });
    expectError(
      await app.inject({ method: 'GET', url: read.url, headers: COOKIE }),
      503,
      'not_ready',
    );
  });

  it('el registro de una versión que no es de la cuenta es not_found, y un identificador mal, invalid_request', async () => {
    const { app } = appWith({ log: null });
    expectError(
      await app.inject({
        method: 'GET',
        url: `/api/v1/estrategias/${VERSION}/registro`,
        headers: COOKIE,
      }),
      404,
      'not_found',
    );
    expectError(
      await app.inject({
        method: 'GET',
        url: '/api/v1/estrategias/sha256:abc/registro',
        headers: COOKIE,
      }),
      400,
      'invalid_request',
    );
  });
});

describe('GET /api/v1/estrategias/{id}/shadow (PR 7c de ADR-0026 §13)', () => {
  it('una versión que la cuenta no tiene en shadow es not_found, y un identificador mal, invalid_request', async () => {
    const { app, calls } = appWith({ shadow: null });
    expectError(
      await app.inject({
        method: 'GET',
        url: `/api/v1/estrategias/${VERSION}/shadow`,
        headers: COOKIE,
      }),
      404,
      'not_found',
    );
    expect(calls).toEqual(['authenticate', `shadow:${ACCOUNT}:${VERSION}`]);
    expectError(
      await app.inject({
        method: 'GET',
        url: '/api/v1/estrategias/sha256:abc/shadow',
        headers: COOKIE,
      }),
      400,
      'invalid_request',
    );
  });

  it('una respuesta que no cumple su contrato es internal, nunca una respuesta a medias', async () => {
    const { app } = appWith({
      shadow: { ...SHADOW_REPORT, drift: { ...SHADOW_REPORT.drift, tests: 1 } },
    });
    expectError(
      await app.inject({
        method: 'GET',
        url: `/api/v1/estrategias/${VERSION}/shadow`,
        headers: COOKIE,
      }),
      500,
      'internal',
    );
  });
});

describe('POST /api/v1/estrategias/{id}/accion (ADR-0026 §4)', () => {
  const url = `/api/v1/estrategias/${VERSION}/accion`;
  const SAME_ORIGIN = {
    origin: 'https://buoh.test',
    'sec-fetch-site': 'same-origin',
    'content-type': 'application/json',
  };
  const post = (body: unknown, headers: Record<string, string> = {}) => ({
    method: 'POST' as const,
    url,
    headers: { ...COOKIE, ...SAME_ORIGIN, 'x-csrf-token': CSRF, ...headers },
    payload: JSON.stringify(body),
  });

  it('aplica la acción de la cuenta de la sesión y renueva la inactividad', async () => {
    const { app, calls } = appWith();
    const response = await app.inject(post({ action: 'pause', text: null }));
    expect(response.statusCode).toBe(200);
    expect(strategyActionSchema.parse(response.json())).toEqual(PAUSED);
    expect(calls).toEqual([
      'authenticate',
      'renewActivity',
      `act:${ACCOUNT}:${VERSION}:pause:null`,
    ]);
  });

  it('sin el token CSRF, o desde otro origen, responde csrf_rejected sin aplicar nada', async () => {
    const without = appWith();
    const request = post({ action: 'retire', text: 'Ya no la sigo.' });
    const headers: Record<string, string> = { ...request.headers };
    delete headers['x-csrf-token'];
    expectError(await without.app.inject({ ...request, headers }), 403, 'csrf_rejected');
    expect(without.calls).toEqual(['authenticate']);
    const other = appWith();
    expectError(
      await other.app.inject(
        post({ action: 'pause', text: null }, { origin: 'https://otro.test' }),
      ),
      403,
      'csrf_rejected',
    );
    expect(other.calls).toEqual([]);
  });

  it('reanudar o retirar sin texto, o una acción que no existe, es invalid_request', async () => {
    for (const body of [
      { action: 'resume', text: null },
      { action: 'retire', text: null },
      { action: 'approve', text: 'x' },
      { action: 'pause' },
    ]) {
      const { app, calls } = appWith();
      expectError(await app.inject(post(body)), 400, 'invalid_request');
      expect(
        calls.some((call) => call.startsWith('act:')),
        JSON.stringify(body),
      ).toBe(false);
    }
  });

  it.each(STRATEGY_ACTION_REJECTIONS)(
    'una acción que no se aplica responde action_rejected con %s',
    async (reason) => {
      const { app, calls } = appWith({
        act: () => Promise.reject(new StrategyActionRejectedError(reason)),
      });
      const response = await app.inject(post({ action: 'resume', text: 'Los datos volvieron.' }));
      expectError(response, 422, 'action_rejected');
      expect(apiErrorSchema.parse(response.json()).error).toMatchObject({ reason });
      // También renueva la inactividad: la acción fue del propietario.
      expect(calls).toContain('renewActivity');
    },
  );

  it('reanudar sin la lectura del motor responde not_ready, y una versión de otra cuenta, not_found', async () => {
    const unreadable = appWith({
      act: () => Promise.reject(new EngineStatusUnreadableError()),
    });
    expectError(
      await unreadable.app.inject(post({ action: 'resume', text: 'Los datos volvieron.' })),
      503,
      'not_ready',
    );
    const missing = appWith({ act: () => Promise.resolve(null) });
    expectError(await missing.app.inject(post({ action: 'pause', text: null })), 404, 'not_found');
  });
});
