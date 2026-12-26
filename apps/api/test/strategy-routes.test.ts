import { readFileSync } from 'node:fs';

import {
  apiErrorSchema,
  strategyDecisionSchema,
  strategyEvidenceSchema,
  strategyVersionSchema,
  strategyVersionsSchema,
  type EvidenceReport,
  type StrategyDecision,
  type StrategyDefinition,
  type StrategyEvidence,
  type StrategyVersion,
  type StrategyVersions,
} from '@buoh/contracts';
import type { LightMyRequestResponse } from 'fastify';
import { describe, expect, it } from 'vitest';

import type { AuthenticatedSession, SessionService } from '../src/accounts/sessions.js';
import { SESSION_COOKIE_NAME } from '../src/auth/session-token.js';
import { apiRoutes } from '../src/routes.js';
import { StrategyDecisionRejectedError } from '../src/strategies/decision.js';
import type { StrategyRegistry } from '../src/strategies/registry.js';
import {
  EXPECTED_JSON_HEADERS,
  routeDeps,
  testApp,
  testRequestId,
  useDeterminismGuards,
} from './support.js';

// El registro de estrategias (ADR-0022 §10; PR 4 de su §13): `GET /api/v2/estrategias`, en
// `/api/v2/` desde que suma la marca de demostración (ADR-0019 §6), y
// `GET /api/v1/estrategias/{id}`, con un registro y unas sesiones falsos. Las dos necesitan una
// sesión, solo leen la cuenta de la sesión y no renuevan la inactividad sin el token CSRF. Las
// versiones salen de los vectores de StrategyDefinition, con su identificador calculado fuera de
// packages/contracts. Las lecturas y las reglas de la base contra PostgreSQL están en
// integration/strategies.test.ts. Desde el PR 7 de ADR-0025 §15, también
// `GET /api/v1/estrategias/{id}/informe`, con un informe de los vectores de la prueba fuera de
// muestra, y `POST /api/v1/estrategias/{id}/decision`, que pide además el token CSRF y renueva la
// inactividad. Lo que decide y escribe la decisión contra PostgreSQL está en
// integration/reviews.test.ts.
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
const LIST = '/api/v2/estrategias';
/** Las rutas de una versión siguen en `/api/v1/` (ADR-0019 §6). */
const ONE = '/api/v1/estrategias';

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
const OOS = JSON.parse(
  readFileSync(
    new URL('../../../test-vectors/evaluation-oos/v1/oos.json', import.meta.url),
    'utf8',
  ),
) as { cases: { name: string; expected: { report: EvidenceReport; report_id: string } }[] };
const DEMONSTRATION = OOS.cases.find((item) => item.name === 'demostracion')?.expected;
if (DEMONSTRATION === undefined) {
  throw new TypeError('Falta el vector demostracion.');
}
/** El informe de la versión congelada, el de la candidata de demostración de los vectores. */
const EVIDENCE: StrategyEvidence = {
  version_id: FROZEN.version_id,
  evidence: {
    report_id: DEMONSTRATION.report_id,
    completed_at_utc: DEMONSTRATION.report.composed_at_utc,
    report: DEMONSTRATION.report,
  },
  decision: null,
};
const APPROVED: StrategyDecision = {
  version_id: FROZEN.version_id,
  decision: 'approve',
  shadow_version_id: PROMOTED.version_id,
  decided_at_utc: '2027-02-16T13:00:00.000Z',
  audit_event_id: '01934f3a-7b2c-7d4e-8f60-00000000a004',
};
const promoted = {
  event_id: '01934f3a-7b2c-7d4e-8f60-00000000e003',
  audit_event_id: '01934f3a-7b2c-7d4e-8f60-00000000a003',
  state: 'active',
  actor: 'account',
  reason: 'promoted',
  recorded_at_utc: '2026-11-29T12:00:00.000Z',
} as const;

/** La congelada, de demostración como su informe (`EVIDENCE`), y su versión de shadow. */
const VERSIONS: StrategyVersions = {
  versions: [
    {
      version_id: PROMOTED.version_id,
      registered_at_utc: '2026-11-29T12:00:00.000Z',
      definition: PROMOTED.definition,
      state: promoted,
      demonstration: true,
    },
    {
      version_id: FROZEN.version_id,
      registered_at_utc: '2026-11-29T10:00:00.000Z',
      definition: FROZEN.definition,
      state: reviewed,
      demonstration: true,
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

/** Un registro en memoria que anota qué cuenta lo lee y qué decide. */
function fakeRegistry(
  calls: string[],
  data: {
    readonly list?: StrategyVersions;
    readonly version?: StrategyVersion | null;
    readonly evidence?: StrategyEvidence | null;
    readonly decide?: () => Promise<StrategyDecision | null>;
  } = {},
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
    evidence: (session, versionId) => {
      calls.push(`evidence:${session.accountId}:${versionId}`);
      return Promise.resolve(data.evidence === undefined ? EVIDENCE : data.evidence);
    },
    decide: (input) => {
      calls.push(
        `decide:${input.session.accountId}:${input.versionId}:${input.request.decision}:${String(input.request.text)}:${input.requestId}`,
      );
      return data.decide === undefined ? Promise.resolve(APPROVED) : data.decide();
    },
    act: () => Promise.reject(new Error('Las acciones se prueban en signals-routes.test.ts.')),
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

describe('GET /api/v2/estrategias (ADR-0022 §10; ADR-0025 §11)', () => {
  it('la lista ya no responde en /api/v1/: su mensaje suma la marca de demostración (ADR-0019 §6)', async () => {
    const { app, calls } = appWith();
    expectError(await app.inject({ method: 'GET', url: ONE, headers: COOKIE }), 404, 'not_found');
    expect(calls).not.toContain(`list:${ACCOUNT}`);
  });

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
      strategies: {
        list: () => Promise.reject(failure),
        version: () => Promise.reject(failure),
        evidence: () => Promise.reject(failure),
        decide: () => Promise.reject(failure),
        act: () => Promise.reject(failure),
      },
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
      // Sin la marca de demostración, o con otra cosa que un booleano.
      { versions: [{ ...first, demonstration: undefined }], truncated: false },
      { versions: [{ ...first, demonstration: 'true' }], truncated: false },
    ] as unknown as StrategyVersions[]) {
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
  const url = `${ONE}/${FROZEN.version_id}`;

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
        await app.inject({ method: 'GET', url: `${ONE}/${id}`, headers: COOKIE }),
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

describe('GET /api/v1/estrategias/{id}/informe (ADR-0025 §11)', () => {
  const url = `${ONE}/${FROZEN.version_id}/informe`;

  it('con sesión devuelve el informe de la versión de su cuenta, sin renovar la inactividad', async () => {
    const { app, calls } = appWith();
    const response = await app.inject({ method: 'GET', url, headers: COOKIE });
    expect(response.statusCode).toBe(200);
    expect(strategyEvidenceSchema.parse(response.json())).toEqual(EVIDENCE);
    expect(calls).toEqual(['authenticate', `evidence:${ACCOUNT}:${FROZEN.version_id}`]);
  });

  it('sin informe todavía, evidence y decision van en null', async () => {
    const pending = { version_id: FROZEN.version_id, evidence: null, decision: null };
    const calls: string[] = [];
    const { app } = appWith({ strategies: fakeRegistry(calls, { evidence: pending }) });
    const response = await app.inject({ method: 'GET', url, headers: COOKIE });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(pending);
  });

  it('una versión que la cuenta no tiene es not_found, y un identificador mal formado, invalid_request', async () => {
    const calls: string[] = [];
    const { app } = appWith({ strategies: fakeRegistry(calls, { evidence: null }) });
    expectError(await app.inject({ method: 'GET', url, headers: COOKIE }), 404, 'not_found');
    const other = appWith();
    expectError(
      await other.app.inject({ method: 'GET', url: `${ONE}/sha256:ABC/informe`, headers: COOKIE }),
      400,
      'invalid_request',
    );
    expect(other.calls.filter((call) => call.startsWith('evidence'))).toEqual([]);
  });

  it('sin sesión responde unauthenticated sin leer nada', async () => {
    const { app, calls } = appWith();
    expectError(await app.inject({ method: 'GET', url }), 401, 'unauthenticated');
    expect(calls).toEqual(['authenticate']);
  });

  it('una salida que no cumple StrategyEvidence es internal', async () => {
    const evidence = EVIDENCE.evidence;
    if (evidence === null) {
      throw new TypeError('Falta el informe.');
    }
    for (const wrong of [
      // La identidad no es la del informe.
      { ...EVIDENCE, evidence: { ...evidence, report_id: `sha256:${'9'.repeat(64)}` } },
      // El informe es de otra versión.
      { ...EVIDENCE, version_id: PROMOTED.version_id },
      // Una decisión sin informe.
      { ...EVIDENCE, evidence: null, decision: APPROVED },
    ] as StrategyEvidence[]) {
      const calls: string[] = [];
      const { app } = appWith({ strategies: fakeRegistry(calls, { evidence: wrong }) });
      expectError(await app.inject({ method: 'GET', url, headers: COOKIE }), 500, 'internal');
    }
  });
});

describe('POST /api/v1/estrategias/{id}/decision (ADR-0025 §11)', () => {
  const url = `${ONE}/${FROZEN.version_id}/decision`;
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

  it('aplica la decisión de la cuenta de la sesión, con su petición, y renueva la inactividad', async () => {
    const { app, calls } = appWith();
    const response = await app.inject(post({ decision: 'approve', text: null }));
    expect(response.statusCode).toBe(200);
    expect(strategyDecisionSchema.parse(response.json())).toEqual(APPROVED);
    expect(calls).toEqual([
      'authenticate',
      'renewActivity',
      `decide:${ACCOUNT}:${FROZEN.version_id}:approve:null:${testRequestId(1)}`,
    ]);
  });

  it('sin el token CSRF, o desde otro origen, responde csrf_rejected sin decidir', async () => {
    const without = appWith();
    const request = post({ decision: 'reject', text: 'No me convence.' });
    const headers: Record<string, string> = { ...request.headers };
    delete headers['x-csrf-token'];
    expectError(await without.app.inject({ ...request, headers }), 403, 'csrf_rejected');
    expect(without.calls).toEqual(['authenticate']);
    const other = appWith();
    expectError(
      await other.app.inject(
        post({ decision: 'reject', text: 'No me convence.' }, { origin: 'https://otro.test' }),
      ),
      403,
      'csrf_rejected',
    );
    expect(other.calls).toEqual([]);
  });

  it('un rechazo sin motivo, un texto vacío o un campo de más son invalid_request, sin decidir', async () => {
    for (const body of [
      { decision: 'reject', text: null },
      { decision: 'approve', text: '' },
      { decision: 'approve', text: null, shadow: true },
      { decision: 'promote', text: null },
    ]) {
      const { app, calls } = appWith();
      expectError(await app.inject(post(body)), 400, 'invalid_request');
      expect(calls.filter((call) => call.startsWith('decide'))).toEqual([]);
    }
  });

  it('una decisión que no se aplica es decision_rejected, con su motivo, y también renueva', async () => {
    for (const reason of [
      'already_decided',
      'evidence_pending',
      'not_promotable',
      'shadow_limit',
    ] as const) {
      const calls: string[] = [];
      const { app, calls: sessionCalls } = appWith({
        strategies: fakeRegistry(calls, {
          decide: () => Promise.reject(new StrategyDecisionRejectedError(reason)),
        }),
      });
      const response = await app.inject(post({ decision: 'approve', text: null }));
      expectError(response, 422, 'decision_rejected');
      expect(apiErrorSchema.parse(response.json()).error).toMatchObject({ reason });
      expect(sessionCalls).toContain('renewActivity');
    }
  });

  it('una versión que la cuenta no tiene es not_found, y sin sesión, unauthenticated', async () => {
    const calls: string[] = [];
    const { app } = appWith({
      strategies: fakeRegistry(calls, { decide: () => Promise.resolve(null) }),
    });
    expectError(
      await app.inject(post({ decision: 'reject', text: 'Sin ventaja.' })),
      404,
      'not_found',
    );
    const anonymous = appWith();
    const request = post({ decision: 'reject', text: 'Sin ventaja.' });
    const headers: Record<string, string> = { ...request.headers };
    delete headers['cookie'];
    expectError(await anonymous.app.inject({ ...request, headers }), 401, 'unauthenticated');
    expect(anonymous.calls.filter((call) => call.startsWith('decide'))).toEqual([]);
  });
});
