import { readFileSync } from 'node:fs';

import {
  apiErrorSchema,
  strategyVersionSchema,
  strategyVersionsSchema,
  type StrategyDefinition,
  type StrategyVersion,
  type StrategyVersions,
} from '@buoh/contracts';
import type { LightMyRequestResponse } from 'fastify';
import { describe, expect, it } from 'vitest';

import type { AuthenticatedSession, SessionService } from '../src/accounts/sessions.js';
import { SESSION_COOKIE_NAME } from '../src/auth/session-token.js';
import { apiRoutes } from '../src/routes.js';
import type { StrategyRegistry } from '../src/strategies/registry.js';
import {
  EXPECTED_JSON_HEADERS,
  routeDeps,
  testApp,
  testRequestId,
  useDeterminismGuards,
} from './support.js';

// El registro de estrategias (ADR-0022 §10; PR 4 de su §13): `GET /api/v1/estrategias` y
// `GET /api/v1/estrategias/{id}`, con un registro y unas sesiones falsos. Las dos necesitan una
// sesión, solo leen la cuenta de la sesión y no renuevan la inactividad sin el token CSRF. Las
// versiones salen de los vectores de StrategyDefinition, con su identificador calculado fuera de
// packages/contracts. Las lecturas y las reglas de la base contra PostgreSQL están en
// integration/strategies.test.ts.
useDeterminismGuards();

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
const SID = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
const CSRF = 'a'.repeat(64);
const ACCOUNT = FROZEN.definition.responsible;
const SESSION: AuthenticatedSession = {
  sessionId: '01900000-0000-7000-8000-00000000b001',
  sessionSecret: SID,
  accountId: ACCOUNT,
  lastActivityMs: 0,
};
const COOKIE = { cookie: `${SESSION_COOKIE_NAME}=${SID}` };
const LIST = '/api/v1/estrategias';

const drafted = {
  event_id: '01934f3a-7b2c-7d4e-8f60-00000000e001',
  audit_event_id: '01934f3a-7b2c-7d4e-8f60-00000000a001',
  state: 'draft',
  actor: 'research_engine',
  reason: 'frozen',
  recorded_at_utc: '2026-11-29T10:00:00.000Z',
} as const;
const reviewed = {
  event_id: '01934f3a-7b2c-7d4e-8f60-00000000e002',
  audit_event_id: '01934f3a-7b2c-7d4e-8f60-00000000a002',
  state: 'reviewed',
  actor: 'system',
  reason: 'technical_review_passed',
  recorded_at_utc: '2026-11-29T11:00:00.000Z',
} as const;
const promoted = {
  event_id: '01934f3a-7b2c-7d4e-8f60-00000000e003',
  audit_event_id: '01934f3a-7b2c-7d4e-8f60-00000000a003',
  state: 'active',
  actor: 'account',
  reason: 'promoted',
  recorded_at_utc: '2026-11-29T12:00:00.000Z',
} as const;

const VERSIONS: StrategyVersions = {
  versions: [
    {
      version_id: PROMOTED.version_id,
      registered_at_utc: '2026-11-29T12:00:00.000Z',
      definition: PROMOTED.definition,
      state: promoted,
    },
    {
      version_id: FROZEN.version_id,
      registered_at_utc: '2026-11-29T10:00:00.000Z',
      definition: FROZEN.definition,
      state: reviewed,
    },
  ],
  truncated: false,
};
const FROZEN_VERSION: StrategyVersion = {
  version_id: FROZEN.version_id,
  registered_at_utc: '2026-11-29T10:00:00.000Z',
  definition: FROZEN.definition,
  lifecycle: [reviewed, drafted],
  truncated: false,
};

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

/** Un registro en memoria que anota qué cuenta lo lee. */
function fakeRegistry(
  calls: string[],
  data: { readonly list?: StrategyVersions; readonly version?: StrategyVersion | null } = {},
): StrategyRegistry {
  return {
    list: (session) => {
      calls.push(`list:${session.accountId}`);
      return Promise.resolve(data.list ?? VERSIONS);
    },
    version: (session, versionId) => {
      calls.push(`version:${session.accountId}:${versionId}`);
      return Promise.resolve(data.version === undefined ? FROZEN_VERSION : data.version);
    },
  };
}

function appWith(
  options: { readonly ready?: boolean; readonly strategies?: StrategyRegistry | null } = {},
) {
  const calls: string[] = [];
  const strategies =
    options.strategies === undefined ? fakeRegistry(calls) : (options.strategies ?? undefined);
  const built = testApp(
    apiRoutes(
      routeDeps({
        readiness: { isReady: () => options.ready ?? true },
        sessions: fakeSessions(calls),
        ...(strategies === undefined ? {} : { strategies }),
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

describe('GET /api/v1/estrategias (ADR-0022 §10)', () => {
  it('con sesión devuelve las versiones de su cuenta, sin renovar la inactividad', async () => {
    const { app, calls, lines } = appWith();
    const response = await app.inject({ method: 'GET', url: LIST, headers: COOKIE });
    expect(response.statusCode).toBe(200);
    expect(strategyVersionsSchema.parse(response.json())).toEqual(VERSIONS);
    for (const [name, value] of Object.entries(EXPECTED_JSON_HEADERS)) {
      expect(response.headers[name], name).toBe(value);
    }
    expect(calls).toEqual(['authenticate', `list:${ACCOUNT}`]);
    expect(lines).toEqual([
      {
        event: 'api_request',
        method: 'GET',
        route: LIST,
        status: 200,
        duration_ms: 5,
        request_id: testRequestId(1),
        account_id: ACCOUNT,
      },
    ]);
  });

  it('con el token CSRF renueva la inactividad', async () => {
    const { app, calls } = appWith();
    await app.inject({ method: 'GET', url: LIST, headers: { ...COOKIE, 'x-csrf-token': CSRF } });
    expect(calls).toEqual(['authenticate', 'renewActivity', `list:${ACCOUNT}`]);
  });

  it('sin versiones devuelve la lista vacía', async () => {
    const empty = { versions: [], truncated: false };
    const calls: string[] = [];
    const { app } = appWith({ strategies: fakeRegistry(calls, { list: empty }) });
    const response = await app.inject({ method: 'GET', url: LIST, headers: COOKIE });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(empty);
  });

  it('sin sesión responde unauthenticated sin leer nada', async () => {
    const { app, calls } = appWith();
    expectError(await app.inject({ method: 'GET', url: LIST }), 401, 'unauthenticated');
    expect(calls).toEqual(['authenticate']);
  });

  it('sin las migraciones de la API, o sin el registro, responde not_ready', async () => {
    const waiting = appWith({ ready: false });
    expectError(
      await waiting.app.inject({ method: 'GET', url: LIST, headers: COOKIE }),
      503,
      'not_ready',
    );
    expect(waiting.calls).toEqual([]);
    const without = appWith({ strategies: null });
    expectError(
      await without.app.inject({ method: 'GET', url: LIST, headers: COOKIE }),
      503,
      'not_ready',
    );
  });

  it('si PostgreSQL no responde, postgres_unavailable con el código y sin el mensaje', async () => {
    const failure = Object.assign(new Error('connect ECONNREFUSED dpg-sintetico:5432'), {
      code: 'ECONNREFUSED',
    });
    const { app, lines } = appWith({
      strategies: { list: () => Promise.reject(failure), version: () => Promise.reject(failure) },
    });
    expectError(
      await app.inject({ method: 'GET', url: LIST, headers: COOKIE }),
      503,
      'postgres_unavailable',
    );
    expect(lines).toContainEqual({
      event: 'api_error',
      request_id: testRequestId(1),
      error: 'ECONNREFUSED',
    });
    expect(JSON.stringify(lines)).not.toContain('dpg-sintetico');
  });

  it('una salida que no cumple StrategyVersions es internal', async () => {
    const first = VERSIONS.versions[1];
    if (first === undefined) {
      throw new TypeError('Falta la versión congelada.');
    }
    for (const list of [
      // El identificador no es el de la definición.
      { versions: [{ ...first, version_id: PROMOTED.version_id }], truncated: false },
      // Una versión en disabled no está en active.
      { versions: [{ ...first, state: promoted }], truncated: false },
      // Una definición que no cumple StrategyDefinition.
      {
        versions: [{ ...first, definition: { ...first.definition, side: 'down' } }],
        truncated: false,
      },
      // La misma versión dos veces.
      { versions: [first, first], truncated: false },
    ] as StrategyVersions[]) {
      const calls: string[] = [];
      const { app } = appWith({ strategies: fakeRegistry(calls, { list }) });
      expectError(await app.inject({ method: 'GET', url: LIST, headers: COOKIE }), 500, 'internal');
    }
  });

  it('no admite parámetros de consulta', async () => {
    const { app, calls } = appWith();
    expectError(
      await app.inject({ method: 'GET', url: `${LIST}?limit=5`, headers: COOKIE }),
      400,
      'invalid_request',
    );
    expect(calls).toEqual([]);
  });
});

describe('GET /api/v1/estrategias/{id} (ADR-0022 §10)', () => {
  const url = `${LIST}/${FROZEN.version_id}`;

  it('con sesión devuelve la versión de su cuenta con su ciclo de vida', async () => {
    const { app, calls } = appWith();
    const response = await app.inject({ method: 'GET', url, headers: COOKIE });
    expect(response.statusCode).toBe(200);
    expect(strategyVersionSchema.parse(response.json())).toEqual(FROZEN_VERSION);
    expect(calls).toEqual(['authenticate', `version:${ACCOUNT}:${FROZEN.version_id}`]);
  });

  it('una versión que la cuenta no tiene es not_found', async () => {
    const calls: string[] = [];
    const { app } = appWith({ strategies: fakeRegistry(calls, { version: null }) });
    expectError(await app.inject({ method: 'GET', url, headers: COOKIE }), 404, 'not_found');
  });

  it('un identificador mal formado es invalid_request, sin leer el registro', async () => {
    for (const id of ['sha256:ABC', FROZEN.version_id.slice(7), `${FROZEN.version_id}0`]) {
      const { app, calls } = appWith();
      expectError(
        await app.inject({ method: 'GET', url: `${LIST}/${id}`, headers: COOKIE }),
        400,
        'invalid_request',
      );
      expect(calls.filter((call) => call.startsWith('version'))).toEqual([]);
    }
  });

  it('sin sesión responde unauthenticated sin leer nada', async () => {
    const { app, calls } = appWith();
    expectError(await app.inject({ method: 'GET', url }), 401, 'unauthenticated');
    expect(calls).toEqual(['authenticate']);
  });

  it('una salida que no cumple StrategyVersion es internal', async () => {
    for (const version of [
      { ...FROZEN_VERSION, lifecycle: [] },
      { ...FROZEN_VERSION, lifecycle: [drafted, reviewed] },
      { ...FROZEN_VERSION, lifecycle: [promoted] },
      { ...FROZEN_VERSION, version_id: PROMOTED.version_id },
    ] as StrategyVersion[]) {
      const calls: string[] = [];
      const { app } = appWith({ strategies: fakeRegistry(calls, { version }) });
      expectError(await app.inject({ method: 'GET', url, headers: COOKIE }), 500, 'internal');
    }
  });
});
