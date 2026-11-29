import { readFileSync } from 'node:fs';

import {
  apiErrorSchema,
  deriveResearchDatasetSetId,
  deriveResearchSearchId,
  type ResearchSearchRegistration,
  type ResearchSearchSpec,
} from '@buoh/contracts';
import type { LightMyRequestResponse } from 'fastify';
import { describe, expect, it } from 'vitest';

import { ResearchSearchRejectedError } from '../src/research/datasets.js';
import type { ResearchPrincipal, ResearchService } from '../src/research/service.js';
import { ApiRequestError } from '../src/errors.js';
import { apiRoutes } from '../src/routes.js';
import {
  EXPECTED_JSON_HEADERS,
  routeDeps,
  testApp,
  TEST_ORIGIN,
  useDeterminismGuards,
} from './support.js';

// Las rutas del motor de investigación (ADR-0023 §5) con un servicio falso: su credencial en
// Authorization: Bearer, sin la cookie ni las condiciones de CSRF, el rechazo de Origin, el cuerpo
// de 64 KiB como mucho y sus respuestas. La credencial contra PostgreSQL se prueba en
// integration/research.test.ts.
useDeterminismGuards();

const TOKEN = 'buoh_motor_AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
const PRINCIPAL: ResearchPrincipal = {
  accountId: '01900000-0000-7000-8000-000000000001',
  credentialId: '01900000-0000-7000-8000-000000000002',
};
const BEARER = { authorization: `Bearer ${TOKEN}` } as const;
const JSON_BODY = { ...BEARER, 'content-type': 'application/json' } as const;

const SPEC = (
  JSON.parse(
    readFileSync(
      new URL('../../../packages/contracts/test/fixtures/research-contracts.json', import.meta.url),
      'utf8',
    ),
  ) as { spec: ResearchSearchSpec }
).spec;
const SEARCH_ID = deriveResearchSearchId(SPEC);
const SET = {
  schema_version: '1.0.0' as const,
  series: [{ sequence: 'R_100', dataset_ids: [`sha256:${'d'.repeat(64)}`] }],
};
const REGISTRATION: ResearchSearchRegistration = {
  search_id: SEARCH_ID,
  registered_at_utc: '2026-11-29T12:00:00.000Z',
  dataset_set_id: deriveResearchDatasetSetId(SET),
  dataset_set: SET,
  datasets: [
    {
      dataset_id: `sha256:${'d'.repeat(64)}`,
      manifest_key: `manifests/sha256:${'d'.repeat(64)}/0190/${'a'.repeat(64)}.json`,
      manifest_document_sha256: 'a'.repeat(64),
      manifest_object_bytes_sha256: 'b'.repeat(64),
    },
  ],
};

function fakeResearch(behavior: { readonly register?: ResearchService['register'] } = {}) {
  const calls: unknown[] = [];
  const research: ResearchService = {
    authenticate: (input) => {
      calls.push({ authenticate: input });
      return input.authorization === `Bearer ${TOKEN}`
        ? Promise.resolve(PRINCIPAL)
        : Promise.reject(new ApiRequestError({ status: 401, code: 'unauthenticated' }));
    },
    datasets: () => Promise.resolve({ sequences: [] }),
    register: (input) => {
      calls.push({ register: input });
      return (
        behavior.register?.(input) ?? Promise.resolve({ created: true, registration: REGISTRATION })
      );
    },
    search: (input) => {
      calls.push({ search: input.searchId });
      return Promise.resolve(input.searchId === SEARCH_ID ? { ...REGISTRATION, spec: SPEC } : null);
    },
    flushPendingRejections: () => Promise.resolve(),
  };
  return { research, calls };
}

function appWith(behavior: Parameters<typeof fakeResearch>[0] = {}) {
  const { research, calls } = fakeResearch(behavior);
  return { ...testApp(apiRoutes(routeDeps({ research }))), calls };
}

function expectError(response: LightMyRequestResponse, status: number, code: string): void {
  expect(response.statusCode).toBe(status);
  expect(apiErrorSchema.parse(response.json()).error.code).toBe(code);
  for (const [name, value] of Object.entries(EXPECTED_JSON_HEADERS)) {
    expect(response.headers[name], name).toBe(value);
  }
}

describe('las rutas del motor de investigación', () => {
  it('GET datasets con la credencial responde 200, con la dirección de CF-Connecting-IP', async () => {
    const { app, calls, lines } = appWith();
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/investigacion/datasets',
      headers: { ...BEARER, 'cf-connecting-ip': '192.0.2.10' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ sequences: [] });
    expect(calls).toEqual([
      { authenticate: { authorization: `Bearer ${TOKEN}`, address: '192.0.2.10' } },
    ]);
    // La línea del registro lleva la cuenta de la credencial, nunca el token.
    expect(JSON.stringify(lines)).not.toContain(TOKEN);
    expect(lines.at(-1)).toMatchObject({ status: 200, account_id: PRINCIPAL.accountId });
  });

  it('POST busquedas no pide Origin ni el token CSRF: 201 la primera vez y 200 si ya estaba', async () => {
    const created = appWith();
    const first = await created.app.inject({
      method: 'POST',
      url: '/api/v1/investigacion/busquedas',
      headers: JSON_BODY,
      payload: SPEC,
    });
    expect(first.statusCode).toBe(201);
    expect(first.json()).toEqual(REGISTRATION);
    expect(created.calls[1]).toEqual({
      register: { principal: PRINCIPAL, spec: SPEC, requestId: expect.any(String) as string },
    });
    const again = appWith({
      register: () => Promise.resolve({ created: false, registration: REGISTRATION }),
    });
    const second = await again.app.inject({
      method: 'POST',
      url: '/api/v1/investigacion/busquedas',
      headers: JSON_BODY,
      payload: SPEC,
    });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual(REGISTRATION);
  });

  it('una petición con Origin es csrf_rejected antes de mirar la credencial, también el propio', async () => {
    for (const origin of [TEST_ORIGIN, 'https://otro.example']) {
      const { app, calls } = appWith();
      for (const [method, url] of [
        ['GET', '/api/v1/investigacion/datasets'],
        ['POST', '/api/v1/investigacion/busquedas'],
        ['GET', `/api/v1/investigacion/busquedas/${SEARCH_ID}`],
      ] as const) {
        const response = await app.inject({
          method,
          url,
          headers: { ...JSON_BODY, origin },
          ...(method === 'POST' ? { payload: SPEC } : {}),
        });
        expectError(response, 403, 'csrf_rejected');
      }
      expect(calls).toEqual([]);
    }
  });

  it('la cookie de la sesión no vale en las rutas del motor', async () => {
    const { app, calls } = appWith();
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/investigacion/datasets',
      headers: { cookie: '__Host-Http-buoh_sesion=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8' },
    });
    expectError(response, 401, 'unauthenticated');
    expect(calls).toEqual([{ authenticate: { authorization: undefined, address: '127.0.0.1' } }]);
  });

  it('el token del motor no vale en las demás rutas', async () => {
    const { app, calls } = appWith();
    expectError(
      await app.inject({ method: 'GET', url: '/api/v1/auditoria', headers: BEARER }),
      401,
      'unauthenticated',
    );
    expect(calls).toEqual([]);
  });

  it('la credencial se comprueba antes de leer el cuerpo', async () => {
    const { app, calls } = appWith();
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/investigacion/busquedas',
      headers: { authorization: 'Bearer otro', 'content-type': 'application/json' },
      payload: '{ no es json',
    });
    expectError(response, 401, 'unauthenticated');
    expect(calls).toHaveLength(1);
  });

  it('una especificación que no cumple su contrato es invalid_request, sin registrar nada', async () => {
    const { app, calls } = appWith();
    for (const payload of [
      { ...SPEC, extra: 1 },
      { ...SPEC, seed: '18446744073709551616' },
      { ...SPEC, primary_metric: 'net_profit' },
    ]) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/investigacion/busquedas',
        headers: JSON_BODY,
        payload,
      });
      expectError(response, 400, 'invalid_request');
    }
    expect(calls.filter((call) => 'register' in (call as object))).toEqual([]);
  });

  it('un cuerpo que no es application/json es 415 invalid_request', async () => {
    const { app, calls } = appWith();
    for (const headers of [
      BEARER,
      { ...BEARER, 'content-type': 'application/x-www-form-urlencoded' },
    ]) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/investigacion/busquedas',
        headers,
        payload: 'a=1',
      });
      expectError(response, 415, 'invalid_request');
    }
    expect(calls.filter((call) => 'register' in (call as object))).toEqual([]);
  });

  it('un cuerpo de más de 64 KiB es 413 invalid_request', async () => {
    const { app, calls } = appWith();
    const payload = `${JSON.stringify(SPEC)}${' '.repeat(64 * 1024)}`;
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/investigacion/busquedas',
      headers: JSON_BODY,
      payload,
    });
    expectError(response, 413, 'invalid_request');
    expect(calls.filter((call) => 'register' in (call as object))).toEqual([]);
  });

  it('search_rejected lleva su motivo, y limit_reached es 429 sin espera', async () => {
    const rejected = appWith({
      register: () => Promise.reject(new ResearchSearchRejectedError('datasets_not_covered')),
    });
    const response = await rejected.app.inject({
      method: 'POST',
      url: '/api/v1/investigacion/busquedas',
      headers: JSON_BODY,
      payload: SPEC,
    });
    expectError(response, 422, 'search_rejected');
    expect(response.json()).toEqual({
      error: {
        code: 'search_rejected',
        request_id: expect.any(String) as string,
        reason: 'datasets_not_covered',
      },
    });
    const limited = appWith({
      register: () => Promise.reject(new ApiRequestError({ status: 429, code: 'limit_reached' })),
    });
    const tooMany = await limited.app.inject({
      method: 'POST',
      url: '/api/v1/investigacion/busquedas',
      headers: JSON_BODY,
      payload: SPEC,
    });
    expectError(tooMany, 429, 'limit_reached');
    expect(tooMany.json()).toEqual({
      error: { code: 'limit_reached', request_id: expect.any(String) as string },
    });
  });

  it('GET busquedas/{id} devuelve la de la cuenta, 404 si no la tiene y 400 con otro identificador', async () => {
    const { app } = appWith();
    const found = await app.inject({
      method: 'GET',
      url: `/api/v1/investigacion/busquedas/${SEARCH_ID}`,
      headers: BEARER,
    });
    expect(found.statusCode).toBe(200);
    expect(found.json()).toEqual({ ...REGISTRATION, spec: SPEC });
    const encoded = await app.inject({
      method: 'GET',
      url: `/api/v1/investigacion/busquedas/${SEARCH_ID.replace(':', '%3A')}`,
      headers: BEARER,
    });
    expect(encoded.statusCode).toBe(200);
    expectError(
      await app.inject({
        method: 'GET',
        url: `/api/v1/investigacion/busquedas/sha256:${'0'.repeat(64)}`,
        headers: BEARER,
      }),
      404,
      'not_found',
    );
    for (const id of ['sha256:abc', SEARCH_ID.slice(7), `${SEARCH_ID}0`, 'SHA256:x']) {
      expectError(
        await app.inject({
          method: 'GET',
          url: `/api/v1/investigacion/busquedas/${id}`,
          headers: BEARER,
        }),
        400,
        'invalid_request',
      );
    }
  });

  it('sin el servicio del motor, o sin las migraciones, responden not_ready', async () => {
    const { app } = testApp(apiRoutes(routeDeps()));
    expectError(
      await app.inject({ method: 'GET', url: '/api/v1/investigacion/datasets', headers: BEARER }),
      503,
      'not_ready',
    );
    const { research, calls } = fakeResearch();
    const waiting = testApp(
      apiRoutes(routeDeps({ research, readiness: { isReady: () => false } })),
    );
    expectError(
      await waiting.app.inject({
        method: 'GET',
        url: '/api/v1/investigacion/datasets',
        headers: BEARER,
      }),
      503,
      'not_ready',
    );
    expect(calls).toEqual([]);
  });
});
