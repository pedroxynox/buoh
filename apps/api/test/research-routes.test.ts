import { readFileSync } from 'node:fs';

import {
  apiErrorSchema,
  canonicalJson,
  deriveResearchDatasetSetId,
  deriveResearchSearchId,
  type ResearchBacktest,
  type ResearchBacktestRegistration,
  type ResearchCandidateFreezeRegistration,
  type ResearchConfirmationRegistration,
  type ResearchConfirmationSummaryRegistration,
  type ResearchDatasetQuery,
  type ResearchDatasetSelection,
  type ResearchSearchRegistration,
  type ResearchSearchSpec,
  type ResearchSearchSummary,
  type ResearchSearchSummaryRegistration,
} from '@buoh/contracts';
import type { LightMyRequestResponse } from 'fastify';
import { describe, expect, it } from 'vitest';

import { ResearchBacktestRejectedError } from '../src/research/backtests.js';
import { ResearchConfirmationRejectedError } from '../src/research/confirmations.js';
import { ResearchSearchRejectedError } from '../src/research/datasets.js';
import { composeConfirmationFamily, composeFamily } from '../src/research/family.js';
import { ResearchFreezeRejectedError } from '../src/research/freezes.js';
import { ResearchSummaryRejectedError } from '../src/research/summaries.js';
import type { ResearchPrincipal, ResearchService } from '../src/research/service.js';
import { ApiRequestError } from '../src/errors.js';
import { apiRoutes } from '../src/routes.js';
import { confirmationFixture } from './confirmation-fixture.js';
import { freezeOf, R100_DEFINITION } from './freeze-fixture.js';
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

const FIXTURE = JSON.parse(
  readFileSync(
    new URL('../../../packages/contracts/test/fixtures/research-contracts.json', import.meta.url),
    'utf8',
  ),
) as { spec: ResearchSearchSpec; summary: ResearchSearchSummary };
const SPEC = FIXTURE.spec;
const SUMMARY = FIXTURE.summary;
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
      sequence: 'R_100',
      log_number: 1,
      first_segment: 0,
      last_segment: 0,
      manifest_key: `manifests/sha256:${'d'.repeat(64)}/0190/${'a'.repeat(64)}.json`,
      manifest_document_sha256: 'a'.repeat(64),
      manifest_object_bytes_sha256: 'b'.repeat(64),
    },
  ],
};

/** Lo que pide la medición de ADR-0033 §7: la serie del oro de la especificación de ejemplo. */
const QUERY: ResearchDatasetQuery = {
  market: { symbol: 'frxXAUUSD', data: 'ticks' },
  period: SPEC.period,
  series: [
    { symbol: 'frxXAUUSD', sequences: ['frxXAUUSD', 'lotes_cotizaciones', 'lotes_horarios'] },
  ],
};
const SELECTION: ResearchDatasetSelection = {
  dataset_set_id: REGISTRATION.dataset_set_id,
  dataset_set: REGISTRATION.dataset_set,
  datasets: REGISTRATION.datasets,
};

/** La familia de la búsqueda sola, todavía sin resumen. */
const FAMILY = composeFamily(SEARCH_ID, SPEC, [
  {
    searchId: SEARCH_ID,
    specJcs: canonicalJson(SPEC),
    summarized: false,
    outcome: null,
    statisticsJcs: null,
  },
]);

/** La familia unida de una confirmación sin resumen, de una búsqueda en velas en la cola. */
const CONFIRMED = confirmationFixture();
const CONFIRMATION_FAMILY = composeConfirmationFamily(
  CONFIRMED.confirmationId,
  CONFIRMED.searchId,
  [
    {
      searchId: CONFIRMED.searchId,
      specJcs: canonicalJson(CONFIRMED.search),
      summarized: true,
      outcome: null,
      statisticsJcs: null,
    },
  ],
  [],
  [
    {
      confirmationId: CONFIRMED.confirmationId,
      specJcs: canonicalJson(CONFIRMED.spec),
      summaryJcs: null,
      statistics: null,
    },
  ],
);

const SUMMARY_REGISTRATION: ResearchSearchSummaryRegistration = {
  search_id: SEARCH_ID,
  summary_id: `sha256:${'e'.repeat(64)}`,
  summarized_at_utc: '2026-11-30T12:00:00.000Z',
};

const BACKTEST: ResearchBacktest = {
  search_id: SEARCH_ID,
  backtest_id: `sha256:${'f'.repeat(64)}`,
  result_sha256: '1'.repeat(64),
  parity: 'match',
};

const BACKTEST_REGISTRATION: ResearchBacktestRegistration = {
  search_id: SEARCH_ID,
  backtest_id: BACKTEST.backtest_id,
  result_sha256: BACKTEST.result_sha256,
  window: 'validation',
  variant: null,
  status: 'completed',
  parity: 'match',
  registered_at_utc: '2026-12-04T12:00:00.000Z',
};

const FREEZE = freezeOf(R100_DEFINITION);

const FREEZE_REGISTRATION: ResearchCandidateFreezeRegistration = {
  search_id: FREEZE.search_id,
  candidate_number: FREEZE.candidate_number,
  freeze_id: `sha256:${'a'.repeat(64)}`,
  version_id: FREEZE.strategy_version_id,
  evaluation_id: '01900000-0000-7000-8000-000000000009',
  pre_registration_id: `sha256:${'b'.repeat(64)}`,
  frozen_at_utc: '2026-12-23T12:00:00.000Z',
  out_of_sample: {
    from_utc: '2026-12-23T12:00:00.000Z',
    to_utc: '2027-01-06T12:00:00.000Z',
    days: 14,
  },
  demonstration: false,
};

const CONFIRMATION = confirmationFixture();

const CONFIRMATION_REGISTRATION: ResearchConfirmationRegistration = {
  ...REGISTRATION,
  confirmation_id: CONFIRMATION.confirmationId,
  search_id: CONFIRMATION.searchId,
};

const CONFIRMATION_SUMMARY_REGISTRATION: ResearchConfirmationSummaryRegistration = {
  confirmation_id: CONFIRMATION.confirmationId,
  summary_id: `sha256:${'e'.repeat(64)}`,
  summarized_at_utc: '2027-01-05T14:31:00.000Z',
  statistics: 'consistent',
};

function fakeResearch(
  behavior: {
    readonly confirm?: ResearchService['confirm'];
    readonly summarizeConfirmation?: ResearchService['summarizeConfirmation'];
    readonly register?: ResearchService['register'];
    readonly selectDatasets?: ResearchService['selectDatasets'];
    readonly summarize?: ResearchService['summarize'];
    readonly registerBacktest?: ResearchService['registerBacktest'];
    readonly freeze?: ResearchService['freeze'];
  } = {},
) {
  const calls: unknown[] = [];
  const research: ResearchService = {
    authenticate: (input) => {
      calls.push({ authenticate: input });
      return input.authorization === `Bearer ${TOKEN}`
        ? Promise.resolve(PRINCIPAL)
        : Promise.reject(new ApiRequestError({ status: 401, code: 'unauthenticated' }));
    },
    datasets: () => Promise.resolve({ sequences: [] }),
    datasetCoverage: () =>
      Promise.resolve({
        sequences: [
          {
            sequence: 'lotes_horarios',
            data: 'records',
            intervals: [
              { first_log: 1, last_log: 1, dataset_count: 2, from_utc: null, to_utc: null },
            ],
            last_in_interval: true,
            last_published_at_utc: '2026-01-12T00:30:56.000Z',
          },
        ],
      }),
    selectDatasets: (input) => {
      calls.push({ selectDatasets: input });
      return behavior.selectDatasets?.(input) ?? Promise.resolve(SELECTION);
    },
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
    summary: (input) => {
      calls.push({ summary: input.searchId });
      return Promise.resolve(input.searchId === SEARCH_ID ? SUMMARY : null);
    },
    summarize: (input) => {
      calls.push({ summarize: input });
      return (
        behavior.summarize?.(input) ??
        Promise.resolve(
          input.searchId === SEARCH_ID
            ? { created: true, registration: SUMMARY_REGISTRATION }
            : null,
        )
      );
    },
    confirm: (input) => {
      calls.push({ confirm: input });
      return (
        behavior.confirm?.(input) ??
        Promise.resolve(
          input.spec.search_id === CONFIRMATION.searchId
            ? { created: true, registration: CONFIRMATION_REGISTRATION }
            : null,
        )
      );
    },
    summarizeConfirmation: (input) => {
      calls.push({ summarizeConfirmation: input });
      return (
        behavior.summarizeConfirmation?.(input) ??
        Promise.resolve(
          input.confirmationId === CONFIRMATION.confirmationId
            ? { created: true, registration: CONFIRMATION_SUMMARY_REGISTRATION }
            : null,
        )
      );
    },
    registerBacktest: (input) => {
      calls.push({ registerBacktest: input });
      return (
        behavior.registerBacktest?.(input) ??
        Promise.resolve(
          input.backtest.search_id === SEARCH_ID
            ? { created: true, registration: BACKTEST_REGISTRATION }
            : null,
        )
      );
    },
    family: (input) => {
      calls.push({ family: input });
      return Promise.resolve(
        input.searchId === SEARCH_ID
          ? FAMILY
          : input.searchId === CONFIRMED.confirmationId
            ? CONFIRMATION_FAMILY
            : null,
      );
    },
    freeze: (input) => {
      calls.push({ freeze: input });
      return (
        behavior.freeze?.(input) ??
        Promise.resolve(
          input.freeze.search_id === FREEZE.search_id
            ? { created: true, registration: FREEZE_REGISTRATION }
            : null,
        )
      );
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

  it('GET datasets de la versión 2 da también el último dataset de cada secuencia, con la misma credencial', async () => {
    const { app, calls } = appWith();
    const response = await app.inject({
      method: 'GET',
      url: '/api/v2/investigacion/datasets',
      headers: BEARER,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      sequences: [
        {
          sequence: 'lotes_horarios',
          data: 'records',
          intervals: [
            { first_log: 1, last_log: 1, dataset_count: 2, from_utc: null, to_utc: null },
          ],
          last_in_interval: true,
          last_published_at_utc: '2026-01-12T00:30:56.000Z',
        },
      ],
    });
    expect(calls).toEqual([
      { authenticate: { authorization: `Bearer ${TOKEN}`, address: '127.0.0.1' } },
    ]);
    expectError(
      await app.inject({ method: 'GET', url: '/api/v2/investigacion/datasets' }),
      401,
      'unauthenticated',
    );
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

  it('POST datasets/seleccion da el conjunto de unas series sin registrar nada, sin Origin ni CSRF (PR 1a de ADR-0033 §9)', async () => {
    const { app, calls } = appWith();
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/investigacion/datasets/seleccion',
      headers: JSON_BODY,
      payload: QUERY,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(SELECTION);
    expect(calls).toEqual([
      { authenticate: { authorization: `Bearer ${TOKEN}`, address: '127.0.0.1' } },
      { selectDatasets: { query: QUERY } },
    ]);
    expectError(
      await app.inject({
        method: 'POST',
        url: '/api/v1/investigacion/datasets/seleccion',
        headers: { 'content-type': 'application/json' },
        payload: QUERY,
      }),
      401,
      'unauthenticated',
    );
  });

  it('una selección que no cumple su contrato es invalid_request, y una que los datos no cubren, search_rejected con su motivo', async () => {
    const { app, calls } = appWith();
    const series = QUERY.series[0] ?? { symbol: 'frxXAUUSD', sequences: [] };
    for (const payload of [
      { ...QUERY, series: [{ ...series, sequences: [...series.sequences].reverse() }] },
      { ...QUERY, period: { from_utc: QUERY.period.to_utc, to_utc: QUERY.period.to_utc } },
      { ...QUERY, market: { symbol: 'R_100', data: 'deriv_candles' } },
      { ...QUERY, series: [] },
      { ...QUERY, schema_version: '1.0.0' },
      { ...QUERY, market: { ...QUERY.market, quality_profile_id: 'x' } },
    ]) {
      expectError(
        await app.inject({
          method: 'POST',
          url: '/api/v1/investigacion/datasets/seleccion',
          headers: JSON_BODY,
          payload,
        }),
        400,
        'invalid_request',
      );
    }
    expect(calls.filter((call) => 'selectDatasets' in (call as object))).toEqual([]);
    const rejected = appWith({
      selectDatasets: () => Promise.reject(new ResearchSearchRejectedError('sequence_mismatch')),
    });
    const response = await rejected.app.inject({
      method: 'POST',
      url: '/api/v1/investigacion/datasets/seleccion',
      headers: JSON_BODY,
      payload: QUERY,
    });
    expectError(response, 422, 'search_rejected');
    expect(response.json()).toEqual({
      error: {
        code: 'search_rejected',
        request_id: expect.any(String) as string,
        reason: 'sequence_mismatch',
      },
    });
  });

  it('una petición con Origin es csrf_rejected antes de mirar la credencial, también el propio', async () => {
    for (const origin of [TEST_ORIGIN, 'https://otro.example']) {
      const { app, calls } = appWith();
      for (const [method, url] of [
        ['GET', '/api/v1/investigacion/datasets'],
        ['GET', '/api/v2/investigacion/datasets'],
        ['POST', '/api/v1/investigacion/busquedas'],
        ['POST', '/api/v1/investigacion/datasets/seleccion'],
        ['GET', `/api/v1/investigacion/busquedas/${SEARCH_ID}`],
        ['POST', `/api/v1/investigacion/busquedas/${SEARCH_ID}/resumen`],
        ['GET', `/api/v1/investigacion/familias/${SEARCH_ID}`],
        ['POST', '/api/v1/investigacion/congelaciones'],
        ['POST', '/api/v1/investigacion/confirmaciones'],
        ['POST', `/api/v1/investigacion/confirmaciones/${CONFIRMATION.confirmationId}/resumen`],
      ] as const) {
        const payload = url.startsWith('/api/v1/investigacion/confirmaciones/')
          ? CONFIRMATION.summary
          : url.endsWith('/confirmaciones')
            ? CONFIRMATION.spec
            : url.endsWith('/resumen')
              ? SUMMARY
              : url.endsWith('/congelaciones')
                ? FREEZE
                : url.endsWith('/seleccion')
                  ? QUERY
                  : SPEC;
        const response = await app.inject({
          method,
          url,
          headers: { ...JSON_BODY, origin },
          ...(method === 'POST' ? { payload } : {}),
        });
        expectError(response, 403, 'csrf_rejected');
      }
      expect(calls).toEqual([]);
    }
  });

  it('GET familias da la familia de una búsqueda de la cuenta; otra es not_found', async () => {
    const { app, calls } = appWith();
    const response = await app.inject({
      method: 'GET',
      url: `/api/v1/investigacion/familias/${SEARCH_ID.replace(':', '%3A')}`,
      headers: BEARER,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(FAMILY);
    expect(calls[1]).toEqual({ family: { principal: PRINCIPAL, searchId: SEARCH_ID } });
    // Con la identidad de una confirmación, la familia unida (PR 3b2 de ADR-0033).
    const confirmed = await app.inject({
      method: 'GET',
      url: `/api/v1/investigacion/familias/${CONFIRMED.confirmationId}`,
      headers: BEARER,
    });
    expect(confirmed.statusCode).toBe(200);
    expect(confirmed.json()).toEqual(CONFIRMATION_FAMILY);
    expectError(
      await app.inject({
        method: 'GET',
        url: `/api/v1/investigacion/familias/sha256:${'0'.repeat(64)}`,
        headers: BEARER,
      }),
      404,
      'not_found',
    );
    expectError(
      await app.inject({
        method: 'GET',
        url: '/api/v1/investigacion/familias/sha256:corto',
        headers: BEARER,
      }),
      400,
      'invalid_request',
    );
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

  it('GET busquedas/{id}/resumen da el resumen registrado; sin la búsqueda o sin su resumen, 404 (PR 4a de ADR-0033)', async () => {
    const { app, calls } = appWith();
    const found = await app.inject({
      method: 'GET',
      url: `/api/v1/investigacion/busquedas/${SEARCH_ID}/resumen`,
      headers: BEARER,
    });
    expect(found.statusCode).toBe(200);
    expect(found.json()).toEqual(SUMMARY);
    expect(calls).toContainEqual({ summary: SEARCH_ID });
    expectError(
      await app.inject({
        method: 'GET',
        url: `/api/v1/investigacion/busquedas/sha256:${'0'.repeat(64)}/resumen`,
        headers: BEARER,
      }),
      404,
      'not_found',
    );
    expectError(
      await app.inject({
        method: 'GET',
        url: '/api/v1/investigacion/busquedas/sha256:abc/resumen',
        headers: BEARER,
      }),
      400,
      'invalid_request',
    );
    expectError(
      await app.inject({
        method: 'GET',
        url: `/api/v1/investigacion/busquedas/${SEARCH_ID}/resumen`,
      }),
      401,
      'unauthenticated',
    );
  });

  it('POST busquedas/{id}/resumen: 201 la primera vez y 200 si ya lo tenía, sin Origin ni CSRF (PR 3c)', async () => {
    const url = `/api/v1/investigacion/busquedas/${SEARCH_ID}/resumen`;
    const created = appWith();
    const first = await created.app.inject({
      method: 'POST',
      url,
      headers: JSON_BODY,
      payload: SUMMARY,
    });
    expect(first.statusCode).toBe(201);
    expect(first.json()).toEqual(SUMMARY_REGISTRATION);
    expect(created.calls[1]).toEqual({
      summarize: {
        principal: PRINCIPAL,
        searchId: SEARCH_ID,
        summary: SUMMARY,
        requestId: expect.any(String) as string,
      },
    });
    const again = appWith({
      summarize: () => Promise.resolve({ created: false, registration: SUMMARY_REGISTRATION }),
    });
    const second = await again.app.inject({
      method: 'POST',
      url: url.replace(':', '%3A'),
      headers: JSON_BODY,
      payload: SUMMARY,
    });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual(SUMMARY_REGISTRATION);
  });

  it('el resumen de una búsqueda que la cuenta no tiene es 404, y uno que no cumple su contrato, 400', async () => {
    const { app, calls } = appWith();
    expectError(
      await app.inject({
        method: 'POST',
        url: `/api/v1/investigacion/busquedas/sha256:${'0'.repeat(64)}/resumen`,
        headers: JSON_BODY,
        payload: SUMMARY,
      }),
      404,
      'not_found',
    );
    for (const payload of [
      { ...SUMMARY, extra: 1 },
      { ...SUMMARY, outcome: 'failed' },
      // Una búsqueda de más de 48 horas: lo comprueba el esquema runtime, no el JSON Schema.
      { ...SUMMARY, finished_at_utc: '2026-11-25T01:00:00.001Z' },
      { ...SUMMARY, series: SUMMARY.series.slice(0, 1) },
    ]) {
      expectError(
        await app.inject({
          method: 'POST',
          url: `/api/v1/investigacion/busquedas/${SEARCH_ID}/resumen`,
          headers: JSON_BODY,
          payload,
        }),
        400,
        'invalid_request',
      );
    }
    expectError(
      await app.inject({
        method: 'POST',
        url: '/api/v1/investigacion/busquedas/sha256:abc/resumen',
        headers: JSON_BODY,
        payload: SUMMARY,
      }),
      400,
      'invalid_request',
    );
    expect(calls.filter((call) => 'summarize' in (call as object))).toHaveLength(1);
  });

  it('summary_rejected lleva su motivo; sin el token api-investigacion, not_ready', async () => {
    for (const reason of ['already_summarized', 'list_missing', 'summary_mismatch'] as const) {
      const { app } = appWith({
        summarize: () => Promise.reject(new ResearchSummaryRejectedError(reason)),
      });
      const response = await app.inject({
        method: 'POST',
        url: `/api/v1/investigacion/busquedas/${SEARCH_ID}/resumen`,
        headers: JSON_BODY,
        payload: SUMMARY,
      });
      expectError(response, 422, 'summary_rejected');
      expect(response.json()).toEqual({
        error: { code: 'summary_rejected', request_id: expect.any(String) as string, reason },
      });
    }
    const { app } = appWith({
      summarize: () => Promise.reject(new ApiRequestError({ status: 503, code: 'not_ready' })),
    });
    expectError(
      await app.inject({
        method: 'POST',
        url: `/api/v1/investigacion/busquedas/${SEARCH_ID}/resumen`,
        headers: JSON_BODY,
        payload: SUMMARY,
      }),
      503,
      'not_ready',
    );
  });

  it('POST confirmaciones: 201 la primera vez y 200 si ya estaba, sin Origin ni CSRF (PR 3b1 de ADR-0033)', async () => {
    const url = '/api/v1/investigacion/confirmaciones';
    const created = appWith();
    const first = await created.app.inject({
      method: 'POST',
      url,
      headers: JSON_BODY,
      payload: CONFIRMATION.spec,
    });
    expect(first.statusCode).toBe(201);
    expect(first.json()).toEqual(CONFIRMATION_REGISTRATION);
    expect(created.calls[1]).toEqual({
      confirm: {
        principal: PRINCIPAL,
        spec: CONFIRMATION.spec,
        requestId: expect.any(String) as string,
      },
    });
    const again = appWith({
      confirm: () => Promise.resolve({ created: false, registration: CONFIRMATION_REGISTRATION }),
    });
    const second = await again.app.inject({
      method: 'POST',
      url,
      headers: JSON_BODY,
      payload: CONFIRMATION.spec,
    });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual(CONFIRMATION_REGISTRATION);
  });

  it('una confirmación de una búsqueda que la cuenta no tiene es 404, y una que no cumple su contrato, 400', async () => {
    const { app, calls } = appWith();
    expectError(
      await app.inject({
        method: 'POST',
        url: '/api/v1/investigacion/confirmaciones',
        headers: JSON_BODY,
        payload: { ...CONFIRMATION.spec, search_id: `sha256:${'0'.repeat(64)}` },
      }),
      404,
      'not_found',
    );
    for (const payload of [
      { ...CONFIRMATION.spec, extra: 1 },
      // Las reglas entre campos las comprueba el esquema runtime, no el JSON Schema.
      { ...CONFIRMATION.spec, validation_finalists: 2 },
      { ...CONFIRMATION.spec, candidate_numbers: [17, 3, 42] },
      { ...CONFIRMATION.spec, market: { ...CONFIRMATION.spec.market, data: 'deriv_candles' } },
    ]) {
      expectError(
        await app.inject({
          method: 'POST',
          url: '/api/v1/investigacion/confirmaciones',
          headers: JSON_BODY,
          payload,
        }),
        400,
        'invalid_request',
      );
    }
    expect(calls.filter((call) => 'confirm' in (call as object))).toHaveLength(1);
  });

  it('confirmation_rejected y search_rejected llevan su motivo; limit_reached es 429; sin los tokens, not_ready', async () => {
    const post = (app: ReturnType<typeof appWith>['app']) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/investigacion/confirmaciones',
        headers: JSON_BODY,
        payload: CONFIRMATION.spec,
      });
    for (const reason of [
      'already_confirmed',
      'search_not_summarized',
      'confirmation_mismatch',
      'not_confirmable',
      'finalists_mismatch',
      'list_missing',
    ] as const) {
      const { app } = appWith({
        confirm: () => Promise.reject(new ResearchConfirmationRejectedError(reason)),
      });
      const response = await post(app);
      expectError(response, 422, 'confirmation_rejected');
      expect(response.json()).toEqual({
        error: { code: 'confirmation_rejected', request_id: expect.any(String) as string, reason },
      });
    }
    const datasets = appWith({
      confirm: () => Promise.reject(new ResearchSearchRejectedError('datasets_not_covered')),
    });
    const uncovered = await post(datasets.app);
    expectError(uncovered, 422, 'search_rejected');
    expect(uncovered.json()).toEqual({
      error: {
        code: 'search_rejected',
        request_id: expect.any(String) as string,
        reason: 'datasets_not_covered',
      },
    });
    const limit = appWith({
      confirm: () => Promise.reject(new ApiRequestError({ status: 429, code: 'limit_reached' })),
    });
    const limited = await post(limit.app);
    expectError(limited, 429, 'limit_reached');
    expect(limited.headers['retry-after']).toBeUndefined();
    const notReady = appWith({
      confirm: () => Promise.reject(new ApiRequestError({ status: 503, code: 'not_ready' })),
    });
    expectError(await post(notReady.app), 503, 'not_ready');
  });

  it('POST confirmaciones/{id}/resumen: 201 la primera vez, 200 si ya lo tenía, 404 sin la confirmación y 400 fuera de su contrato (PR 3b1 de ADR-0033)', async () => {
    const url = `/api/v1/investigacion/confirmaciones/${CONFIRMATION.confirmationId}/resumen`;
    const created = appWith();
    const first = await created.app.inject({
      method: 'POST',
      url,
      headers: JSON_BODY,
      payload: CONFIRMATION.summary,
    });
    expect(first.statusCode).toBe(201);
    expect(first.json()).toEqual(CONFIRMATION_SUMMARY_REGISTRATION);
    expect(created.calls[1]).toEqual({
      summarizeConfirmation: {
        principal: PRINCIPAL,
        confirmationId: CONFIRMATION.confirmationId,
        summary: CONFIRMATION.summary,
        requestId: expect.any(String) as string,
      },
    });
    const again = appWith({
      summarizeConfirmation: () =>
        Promise.resolve({
          created: false,
          registration: { ...CONFIRMATION_SUMMARY_REGISTRATION, statistics: 'inconsistent' },
        }),
    });
    const second = await again.app.inject({
      method: 'POST',
      url: url.replace(':', '%3A'),
      headers: JSON_BODY,
      payload: CONFIRMATION.summary,
    });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual({
      ...CONFIRMATION_SUMMARY_REGISTRATION,
      statistics: 'inconsistent',
    });
    expectError(
      await created.app.inject({
        method: 'POST',
        url: `/api/v1/investigacion/confirmaciones/sha256:${'0'.repeat(64)}/resumen`,
        headers: JSON_BODY,
        payload: CONFIRMATION.summary,
      }),
      404,
      'not_found',
    );
    for (const [path, payload] of [
      [url, { ...CONFIRMATION.summary, extra: 1 }],
      // Más de 12 horas: lo comprueba el esquema runtime.
      [url, { ...CONFIRMATION.summary, finished_at_utc: '2027-01-05T22:00:00.001Z' }],
      ['/api/v1/investigacion/confirmaciones/sha256:abc/resumen', CONFIRMATION.summary],
    ] as const) {
      expectError(
        await created.app.inject({ method: 'POST', url: path, headers: JSON_BODY, payload }),
        400,
        'invalid_request',
      );
    }
    expect(
      created.calls.filter((call) => 'summarizeConfirmation' in (call as object)),
    ).toHaveLength(2);
  });

  it('el resumen de una confirmación rechazado lleva su motivo (confirmation_rejected)', async () => {
    for (const reason of [
      'already_summarized',
      'summary_mismatch',
      'definition_missing',
      'definition_invalid',
      'version_mismatch',
    ] as const) {
      const { app } = appWith({
        summarizeConfirmation: () => Promise.reject(new ResearchConfirmationRejectedError(reason)),
      });
      const response = await app.inject({
        method: 'POST',
        url: `/api/v1/investigacion/confirmaciones/${CONFIRMATION.confirmationId}/resumen`,
        headers: JSON_BODY,
        payload: CONFIRMATION.summary,
      });
      expectError(response, 422, 'confirmation_rejected');
      expect(response.json()).toEqual({
        error: { code: 'confirmation_rejected', request_id: expect.any(String) as string, reason },
      });
    }
  });

  it('POST backtests: 201 la primera vez y 200 si ya lo tenía, sin Origin ni CSRF (PR 5a de ADR-0024)', async () => {
    const url = '/api/v1/investigacion/backtests';
    const created = appWith();
    const first = await created.app.inject({
      method: 'POST',
      url,
      headers: JSON_BODY,
      payload: BACKTEST,
    });
    expect(first.statusCode).toBe(201);
    expect(first.json()).toEqual(BACKTEST_REGISTRATION);
    expect(created.calls[1]).toEqual({
      registerBacktest: {
        principal: PRINCIPAL,
        backtest: BACKTEST,
        requestId: expect.any(String) as string,
      },
    });
    const again = appWith({
      registerBacktest: () =>
        Promise.resolve({ created: false, registration: BACKTEST_REGISTRATION }),
    });
    const second = await again.app.inject({
      method: 'POST',
      url,
      headers: JSON_BODY,
      payload: BACKTEST,
    });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual(BACKTEST_REGISTRATION);
    expectError(
      await again.app.inject({
        method: 'POST',
        url,
        headers: { ...JSON_BODY, origin: TEST_ORIGIN },
        payload: BACKTEST,
      }),
      403,
      'csrf_rejected',
    );
    // La de una versión en ticks cita su confirmación, y la respuesta la lleva (PR 3b2 de ADR-0033).
    const withConfirmation = { ...BACKTEST, confirmation_id: CONFIRMED.confirmationId };
    const confirmed = appWith({
      registerBacktest: () =>
        Promise.resolve({
          created: true,
          registration: { ...BACKTEST_REGISTRATION, confirmation_id: CONFIRMED.confirmationId },
        }),
    });
    const third = await confirmed.app.inject({
      method: 'POST',
      url,
      headers: JSON_BODY,
      payload: withConfirmation,
    });
    expect(third.statusCode).toBe(201);
    expect(third.json()).toEqual({
      ...BACKTEST_REGISTRATION,
      confirmation_id: CONFIRMED.confirmationId,
    });
    expect(confirmed.calls[1]).toMatchObject({ registerBacktest: { backtest: withConfirmation } });
  });

  it('una repetición de una búsqueda que la cuenta no tiene es 404, y una que no cumple su contrato, 400', async () => {
    const { app, calls } = appWith();
    const url = '/api/v1/investigacion/backtests';
    expectError(
      await app.inject({
        method: 'POST',
        url,
        headers: JSON_BODY,
        payload: { ...BACKTEST, search_id: `sha256:${'0'.repeat(64)}` },
      }),
      404,
      'not_found',
    );
    for (const payload of [
      { ...BACKTEST, extra: 1 },
      { ...BACKTEST, parity: 'equal' },
      { ...BACKTEST, backtest_id: 'f'.repeat(64) },
      { ...BACKTEST, result_sha256: `sha256:${'1'.repeat(64)}` },
    ]) {
      expectError(
        await app.inject({ method: 'POST', url, headers: JSON_BODY, payload }),
        400,
        'invalid_request',
      );
    }
    expect(calls.filter((call) => 'registerBacktest' in (call as object))).toHaveLength(1);
  });

  it('backtest_rejected lleva su motivo; tras 500 en el día, limit_reached; sin el token api-investigacion, not_ready', async () => {
    for (const reason of ['already_registered', 'not_a_finalist', 'part_missing'] as const) {
      const { app } = appWith({
        registerBacktest: () => Promise.reject(new ResearchBacktestRejectedError(reason)),
      });
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/investigacion/backtests',
        headers: JSON_BODY,
        payload: BACKTEST,
      });
      expectError(response, 422, 'backtest_rejected');
      expect(response.json()).toEqual({
        error: { code: 'backtest_rejected', request_id: expect.any(String) as string, reason },
      });
    }
    for (const [status, code] of [
      [429, 'limit_reached'],
      [503, 'not_ready'],
    ] as const) {
      const { app } = appWith({
        registerBacktest: () => Promise.reject(new ApiRequestError({ status, code })),
      });
      expectError(
        await app.inject({
          method: 'POST',
          url: '/api/v1/investigacion/backtests',
          headers: JSON_BODY,
          payload: BACKTEST,
        }),
        status,
        code,
      );
    }
  });

  it('POST congelaciones: 201 la primera vez y 200 si ya la tenía, sin Origin ni CSRF (PR 4b de ADR-0025)', async () => {
    const created = appWith();
    const first = await created.app.inject({
      method: 'POST',
      url: '/api/v1/investigacion/congelaciones',
      headers: JSON_BODY,
      payload: FREEZE,
    });
    expect(first.statusCode).toBe(201);
    expect(first.json()).toEqual(FREEZE_REGISTRATION);
    expect(created.calls[1]).toEqual({
      freeze: { principal: PRINCIPAL, freeze: FREEZE, requestId: expect.any(String) as string },
    });
    const again = appWith({
      freeze: () => Promise.resolve({ created: false, registration: FREEZE_REGISTRATION }),
    });
    const second = await again.app.inject({
      method: 'POST',
      url: '/api/v1/investigacion/congelaciones',
      headers: JSON_BODY,
      payload: FREEZE,
    });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual(FREEZE_REGISTRATION);
  });

  it('una congelación de una búsqueda que la cuenta no tiene es 404, y una que no cumple su contrato, 400', async () => {
    const { app, calls } = appWith();
    const other = {
      ...FREEZE,
      search_id: `sha256:${'0'.repeat(64)}`,
      definition: {
        ...FREEZE.definition,
        origin: { ...FREEZE.definition.origin, search_id: `sha256:${'0'.repeat(64)}` },
      },
    };
    // Con otra búsqueda, las huellas ya no son las de la definición: el contrato la rechaza.
    expectError(
      await app.inject({
        method: 'POST',
        url: '/api/v1/investigacion/congelaciones',
        headers: JSON_BODY,
        payload: other,
      }),
      400,
      'invalid_request',
    );
    const missing = appWith({ freeze: () => Promise.resolve(null) });
    expectError(
      await missing.app.inject({
        method: 'POST',
        url: '/api/v1/investigacion/congelaciones',
        headers: JSON_BODY,
        payload: FREEZE,
      }),
      404,
      'not_found',
    );
    for (const payload of [
      { ...FREEZE, extra: 1 },
      { ...FREEZE, pbo: '0.500001' },
      { ...FREEZE, recent_controls: { considered: 20, approved: 4 } },
      { ...FREEZE, neighbors: [] },
    ]) {
      expectError(
        await app.inject({
          method: 'POST',
          url: '/api/v1/investigacion/congelaciones',
          headers: JSON_BODY,
          payload,
        }),
        400,
        'invalid_request',
      );
    }
    expect(calls.filter((call) => 'freeze' in (call as object))).toEqual([]);
  });

  it('freeze_rejected lleva su motivo; tras 20 en la semana, limit_reached; sin el token api-investigacion, not_ready', async () => {
    for (const reason of [
      'already_frozen',
      'backtest_invalid',
      'demonstration_pending',
      'family_blocked',
      'family_pending',
      'not_a_finalist',
      'search_not_summarized',
      'summary_mismatch',
      'too_many_open',
      'window_overlap',
    ] as const) {
      const { app } = appWith({
        freeze: () => Promise.reject(new ResearchFreezeRejectedError(reason)),
      });
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/investigacion/congelaciones',
        headers: JSON_BODY,
        payload: FREEZE,
      });
      expectError(response, 422, 'freeze_rejected');
      expect(apiErrorSchema.parse(response.json()).error).toMatchObject({ reason });
    }
    for (const [status, code] of [
      [429, 'limit_reached'],
      [503, 'not_ready'],
      [400, 'invalid_request'],
    ] as const) {
      const { app } = appWith({
        freeze: () => Promise.reject(new ApiRequestError({ status, code })),
      });
      expectError(
        await app.inject({
          method: 'POST',
          url: '/api/v1/investigacion/congelaciones',
          headers: JSON_BODY,
          payload: FREEZE,
        }),
        status,
        code,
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
    expectError(
      await waiting.app.inject({
        method: 'POST',
        url: '/api/v1/investigacion/datasets/seleccion',
        headers: JSON_BODY,
        payload: QUERY,
      }),
      503,
      'not_ready',
    );
    expect(calls).toEqual([]);
  });
});
