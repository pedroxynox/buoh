import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import { Ajv2020 } from 'ajv/dist/2020.js';
import type { FormatsPlugin } from 'ajv-formats';
import { describe, expect, it } from 'vitest';

import { buildOpenApiDocument } from '../src/openapi.js';
import { API_ROUTE_SPECS } from '../src/routes.js';
import { testRequestId, useDeterminismGuards } from './support.js';

// El OpenAPI de la API sale de la tabla de rutas y de los contratos (ADR-0019 §6).
useDeterminismGuards();

const require = createRequire(import.meta.url);
const addFormats = require('ajv-formats') as FormatsPlugin;

interface OpenApiOperation {
  readonly operationId: string;
  readonly requestBody?: {
    readonly required: boolean;
    readonly content: Record<string, { readonly schema: object }>;
  };
  readonly responses: Record<string, { readonly description: string; readonly content: object }>;
}

interface OpenApiDocument {
  readonly openapi: string;
  readonly jsonSchemaDialect: string;
  readonly paths: Record<string, Record<string, OpenApiOperation>>;
  readonly components: { readonly schemas: Record<string, object> };
}

const document = buildOpenApiDocument(API_ROUTE_SPECS) as unknown as OpenApiDocument;

function operation(url: string, method: string): OpenApiOperation {
  const found = document.paths[url]?.[method];
  if (found === undefined) {
    throw new Error(`Falta ${method} ${url} en el OpenAPI.`);
  }
  return found;
}

/** Un validador de Ajv, en modo estricto, del esquema `id` de `components.schemas`. */
function validatorFor(id: string) {
  const ajv = new Ajv2020({ allErrors: true, strict: true });
  addFormats(ajv);
  for (const [name, schema] of Object.entries(document.components.schemas)) {
    const references = JSON.stringify(schema).replaceAll('"#/components/schemas/', '"component:');
    ajv.addSchema(JSON.parse(references) as object, `component:${name}`);
  }
  return ajv.compile({ $ref: `component:${id}` });
}

describe('buildOpenApiDocument', () => {
  it('es OpenAPI 3.1 con el dialecto de JSON Schema 2020-12', () => {
    expect(document.openapi).toBe('3.1.0');
    expect(document.jsonSchemaDialect).toBe('https://json-schema.org/draft/2020-12/schema');
  });

  it('describe cada ruta de la tabla con su método y su operationId', () => {
    const path = (url: string) => url.replace(/:([a-z]+)/gu, '{$1}');
    for (const route of API_ROUTE_SPECS) {
      expect(operation(path(route.url), route.method.toLowerCase()).operationId).toBe(
        route.operationId,
      );
    }
    expect(Object.keys(document.paths)).toEqual(
      [...new Set(API_ROUTE_SPECS.map((route) => path(route.url)))].sort(),
    );
  });

  it('un POST declara su cuerpo JSON obligatorio, y un GET no lleva cuerpo', () => {
    expect(operation('/api/v1/enlace/secreto', 'post').requestBody).toEqual({
      required: true,
      content: {
        'application/json': { schema: { $ref: '#/components/schemas/LinkSecretRequest' } },
      },
    });
    expect(operation('/api/v1/enlace', 'post').requestBody).toEqual({
      required: true,
      content: { 'application/json': { schema: { $ref: '#/components/schemas/LinkUseRequest' } } },
    });
    expect(operation('/api/salud', 'get').requestBody).toBeUndefined();
  });

  it('cada ruta declara 400 y 500 y sus propios errores, todos con ApiError', () => {
    const statuses = (url: string, method: string) =>
      Object.keys(operation(url, method).responses).sort();
    expect(statuses('/api/salud', 'get')).toEqual(['200', '400', '500', '503']);
    expect(statuses('/api/v1/enlace/secreto', 'post')).toEqual([
      '200',
      '400',
      '403',
      '413',
      '429',
      '500',
      '503',
    ]);
    expect(statuses('/api/v1/sesion', 'post')).toEqual([
      '201',
      '400',
      '401',
      '403',
      '413',
      '429',
      '500',
      '503',
    ]);
    expect(statuses('/api/v1/sesion', 'delete')).toEqual([
      '200',
      '400',
      '401',
      '403',
      '413',
      '500',
      '503',
    ]);
    expect(statuses('/api/v1/auditoria', 'get')).toEqual(['200', '400', '401', '500', '503']);
    expect(statuses('/api/v1/preferencias', 'get')).toEqual(['200', '400', '401', '500', '503']);
    expect(statuses('/api/v1/preferencias', 'post')).toEqual([
      '200',
      '400',
      '401',
      '403',
      '413',
      '500',
      '503',
    ]);
    expect(statuses('/api/v1/datos/salud', 'get')).toEqual(['200', '400', '401', '500', '503']);
    expect(statuses('/api/v2/datos/eventos', 'get')).toEqual(['200', '400', '401', '500', '503']);
    expect(statuses('/api/v3/datos/datasets', 'get')).toEqual(['200', '400', '401', '500', '503']);
    expect(statuses('/api/v3/datos/datasets/{sequence}', 'get')).toEqual([
      '200',
      '400',
      '401',
      '404',
      '500',
      '503',
    ]);
    expect(statuses('/api/v1/datos/grafico', 'get')).toEqual(['200', '400', '401', '500', '503']);
    expect(statuses('/api/v2/datos/catalogo', 'get')).toEqual(['200', '400', '401', '500', '503']);
    expect(statuses('/api/v2/estrategias', 'get')).toEqual(['200', '400', '401', '500', '503']);
    expect(statuses('/api/v1/estrategias/{id}', 'get')).toEqual([
      '200',
      '400',
      '401',
      '404',
      '500',
      '503',
    ]);
    for (const url of [
      '/api/v1/laboratorio/motor',
      '/api/v1/laboratorio/busquedas',
      '/api/v1/laboratorio/informes',
    ]) {
      expect(statuses(url, 'get'), url).toEqual(['200', '400', '401', '500', '503']);
    }
    for (const url of [
      '/api/v1/laboratorio/busquedas/{id}',
      '/api/v1/laboratorio/informes/{id}',
      '/api/v1/laboratorio/busquedas/{id}/repeticiones',
      '/api/v1/laboratorio/backtests/{id}',
    ]) {
      expect(statuses(url, 'get'), url).toEqual(['200', '400', '401', '404', '500', '503']);
    }
    for (const url of ['/api/v1/investigacion/datasets', '/api/v2/investigacion/datasets']) {
      expect(statuses(url, 'get'), url).toEqual(['200', '400', '401', '403', '429', '500', '503']);
    }
    expect(statuses('/api/v1/investigacion/datasets/seleccion', 'post')).toEqual([
      '200',
      '400',
      '401',
      '403',
      '413',
      '415',
      '422',
      '429',
      '500',
      '503',
    ]);
    expect(statuses('/api/v1/investigacion/busquedas', 'post')).toEqual([
      '200',
      '201',
      '400',
      '401',
      '403',
      '413',
      '415',
      '422',
      '429',
      '500',
      '503',
    ]);
    expect(statuses('/api/v1/investigacion/busquedas/{id}', 'get')).toEqual([
      '200',
      '400',
      '401',
      '403',
      '404',
      '429',
      '500',
      '503',
    ]);
    expect(statuses('/api/v1/investigacion/busquedas/{id}/resumen', 'post')).toEqual([
      '200',
      '201',
      '400',
      '401',
      '403',
      '404',
      '413',
      '415',
      '422',
      '429',
      '500',
      '503',
    ]);
    expect(statuses('/api/v1/investigacion/backtests', 'post')).toEqual([
      '200',
      '201',
      '400',
      '401',
      '403',
      '404',
      '413',
      '415',
      '422',
      '429',
      '500',
      '503',
    ]);
    expect(statuses('/api/v1/investigacion/familias/{busqueda}', 'get')).toEqual([
      '200',
      '400',
      '401',
      '403',
      '404',
      '429',
      '500',
      '503',
    ]);
    expect(statuses('/api/v1/investigacion/congelaciones', 'post')).toEqual([
      '200',
      '201',
      '400',
      '401',
      '403',
      '404',
      '413',
      '415',
      '422',
      '429',
      '500',
      '503',
    ]);
    expect(statuses('/api/v1/enlace', 'post')).toEqual([
      '200',
      '400',
      '403',
      '413',
      '422',
      '429',
      '500',
      '503',
    ]);
    for (const [status, response] of Object.entries(
      operation('/api/v1/enlace', 'post').responses,
    )) {
      if (status !== '200') {
        expect(response.content, status).toEqual({
          'application/json': { schema: { $ref: '#/components/schemas/ApiError' } },
        });
      }
    }
  });

  it('sus esquemas compilan en modo estricto y validan los mensajes', () => {
    expect(Object.keys(document.components.schemas)).toEqual([
      'AccountPreferences',
      'ApiError',
      'ApiHealth',
      'AuditEvent',
      'AuditEvents',
      'BacktestResult',
      'BacktestSpec',
      'DataCatalog',
      'DataChart',
      'DataDatasetSummaries',
      'DataDatasetsPage',
      'DataEvents',
      'DataHealth',
      'EmptyRequest',
      'EvidenceReport',
      'HealthReport',
      'LaboratoryBacktest',
      'LaboratoryConfirmationBacktests',
      'LaboratoryEngine',
      'LaboratoryReport',
      'LaboratoryReports',
      'LaboratorySearch',
      'LaboratorySearchBacktests',
      'LaboratorySearchConfirmation',
      'LaboratorySearchFinalists',
      'LaboratorySearches',
      'LinkSecret',
      'LinkSecretRequest',
      'LinkUse',
      'LinkUseRequest',
      'PreferencesRequest',
      'ResearchBacktest',
      'ResearchBacktestRegistration',
      'ResearchCandidateFreeze',
      'ResearchCandidateFreezeRegistration',
      'ResearchConfirmationFamily',
      'ResearchConfirmationRegistration',
      'ResearchConfirmationSpec',
      'ResearchConfirmationSummary',
      'ResearchConfirmationSummaryRegistration',
      'ResearchDatasetCoverage',
      'ResearchDatasetQuery',
      'ResearchDatasetSelection',
      'ResearchDatasetSet',
      'ResearchDatasets',
      'ResearchEngineNote',
      'ResearchEngineStatus',
      'ResearchFamilyStats',
      'ResearchSearch',
      'ResearchSearchRegistration',
      'ResearchSearchSpec',
      'ResearchSearchSummary',
      'ResearchSearchSummaryRegistration',
      'ResearchWeeklyReport',
      'SessionInfo',
      'SessionLoginRequest',
      'SessionsClosedResult',
      'ShadowEngineStatus',
      'ShadowRegistryEntry',
      'SignalEvent',
      'Signals',
      'SignalsEngine',
      'SignalsEngineEvents',
      'StrategyAction',
      'StrategyDefinition',
      'StrategyEngineLog',
      'StrategyEvidence',
      'StrategyLifecycleEvent',
      'StrategyPreRegistration',
      'StrategyShadowReport',
      'StrategyVersion',
      'StrategyVersions',
    ]);
    const health = validatorFor('ApiHealth');
    expect(health({ status: 'ok' })).toBe(true);
    expect(health({ status: 'ok', extra: 1 })).toBe(false);
    const error = validatorFor('ApiError');
    const requestId = testRequestId(1);
    expect(error({ error: { code: 'internal', request_id: requestId } })).toBe(true);
    expect(error({ error: { code: 'internal', request_id: requestId, message: 'x' } })).toBe(false);
    expect(error({ error: { code: 'otro', request_id: requestId } })).toBe(false);
    expect(
      error({ error: { code: 'rate_limited', request_id: requestId, retry_after_seconds: 30 } }),
    ).toBe(true);
    expect(error({ error: { code: 'rate_limited', request_id: requestId } })).toBe(false);
    expect(
      error({ error: { code: 'password_rejected', request_id: requestId, reason: 'too_short' } }),
    ).toBe(true);
    expect(error({ error: { code: 'password_rejected', request_id: requestId } })).toBe(false);
    expect(
      error({
        error: { code: 'search_rejected', request_id: requestId, reason: 'datasets_not_covered' },
      }),
    ).toBe(true);
    expect(error({ error: { code: 'search_rejected', request_id: requestId } })).toBe(false);
    expect(
      error({ error: { code: 'summary_rejected', request_id: requestId, reason: 'list_missing' } }),
    ).toBe(true);
    expect(error({ error: { code: 'summary_rejected', request_id: requestId } })).toBe(false);
    expect(
      error({
        error: { code: 'backtest_rejected', request_id: requestId, reason: 'spec_missing' },
      }),
    ).toBe(true);
    expect(error({ error: { code: 'backtest_rejected', request_id: requestId } })).toBe(false);
    expect(
      error({
        error: { code: 'confirmation_rejected', request_id: requestId, reason: 'version_mismatch' },
      }),
    ).toBe(true);
    expect(error({ error: { code: 'confirmation_rejected', request_id: requestId } })).toBe(false);
    expect(error({ error: { code: 'limit_reached', request_id: requestId } })).toBe(true);
    const use = validatorFor('LinkUseRequest');
    expect(use({ token: 'A'.repeat(43), password: 'x', code: '123456' })).toBe(true);
    expect(use({ token: 'A'.repeat(43), password: 'x', code: '12345' })).toBe(false);
    const data = validatorFor('DataHealth');
    const observed = '2026-11-04T12:55:31.204Z';
    const report = {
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
    };
    const completed = { status: 'completed', observed_at_utc: observed, report, alerts: [] };
    const failed = {
      status: 'failed',
      observed_at_utc: observed,
      reason: 'child_timeout',
      code: null,
    };
    expect(data({ log: null, observation: null })).toBe(true);
    expect(data({ log: 2, observation: completed })).toBe(true);
    expect(
      data({
        log: 2,
        observation: {
          ...completed,
          alerts: [{ event: 'data_health_storage_unavailable', reason: null }],
        },
      }),
    ).toBe(true);
    expect(data({ log: 2, observation: failed })).toBe(true);
    expect(
      data({
        log: 2,
        observation: { ...failed, reason: 'health_command_failed', code: 'ConfigError' },
      }),
    ).toBe(true);
    expect(data({ log: 2, observation: { ...failed, reason: 'connect ECONNREFUSED' } })).toBe(
      false,
    );
    expect(data({ log: 2, observation: { ...completed, report: { ...report, x: 1 } } })).toBe(
      false,
    );
    expect(
      data({ log: 2, observation: { status: 'completed', observed_at_utc: observed, report } }),
    ).toBe(false);
    expect(data({ log: 0, observation: null })).toBe(false);

    const chart = validatorFor('DataChart');
    const window = {
      log: 3,
      source: 'deriv_options',
      symbol: 'R_100',
      from_utc: '2026-11-08T06:00:00.000Z',
      to_utc: '2026-11-08T12:00:00.000Z',
      log_started_at_utc: '2026-11-08T00:00:04.646Z',
      ticks: { offsets_ms: [0, 2000], quotes: ['1234.56', '1234.60'] },
      gaps: [
        {
          from_utc: '2026-11-08T07:00:00.001Z',
          to_utc: null,
          cause: 'connection_lost',
          history: 'pending',
          reason: null,
          recovered_ticks: null,
        },
      ],
    };
    expect(chart(window)).toBe(true);
    expect(chart({ ...window, log: null, log_started_at_utc: null })).toBe(true);
    expect(chart({ ...window, ticks: { offsets_ms: [0], quotes: [1234.56] } })).toBe(false);
    expect(chart({ ...window, gaps: [{ ...window.gaps[0], cause: 'otra' }] })).toBe(false);
    expect(chart({ ...window, extra: 1 })).toBe(false);

    const catalog = validatorFor('DataCatalog');
    const entry = {
      underlying_symbol: 'R_100',
      underlying_symbol_name: 'Volatility 100 Index',
      market: 'synthetic_index',
      submarket: 'random_index',
      subgroup: 'synthetics',
      pip_size: '0.01',
      exchange_is_open: 1,
      is_trading_suspended: 0,
    };
    const version = {
      source: 'deriv_options',
      version: 26,
      received_at_utc: '2026-11-05T04:30:51.999Z',
      source_schema_release: 'deriv-api-2026-10-20',
      content_sha256: 'a'.repeat(64),
      entries: [entry],
    };
    expect(catalog({ log: 2, catalog: version })).toBe(true);
    expect(catalog({ log: null, catalog: null })).toBe(true);
    expect(catalog({ log: 2, catalog: { ...version, entries: [] } })).toBe(false);
    expect(catalog({ log: 2, catalog: { ...version, entries: [{ ...entry, x: 1 }] } })).toBe(false);
    // `/api/v2/`: las entradas ya no llevan el campo que Deriv dejó de mandar (ADR-0019 §6).
    expect(
      catalog({
        log: 2,
        catalog: { ...version, entries: [{ ...entry, underlying_symbol_type: 'stockindex' }] },
      }),
    ).toBe(false);

    const events = validatorFor('DataEvents');
    const incident = {
      kind: 'incident',
      log: 3,
      at_utc: '2026-11-09T14:00:00.124Z',
      source: 'deriv_options',
      incident_id: `sha256:${'a'.repeat(64)}`,
      incident_type: 'persistence_unavailable',
      severity: 'error',
      symbol: null,
      evidence: { stage: 'raw_object_write', reason: 'ServiceUnavailable' },
    };
    const condition = {
      kind: 'condition',
      log: 3,
      at_utc: '2026-11-09T14:00:00.124Z',
      source: 'deriv_options',
      condition_event_id: `sha256:${'b'.repeat(64)}`,
      condition_key: `persistence_unavailable:sha256:${'c'.repeat(64)}`,
      condition_type: 'persistence_unavailable',
      symbol: null,
      action: 'opened',
      resolution_reason: null,
    };
    const list = { sequence: 'R_100', logs: [3], events: [condition, incident], truncated: false };
    const grouped = (group: Record<string, unknown>) => events({ sequences: [group] });
    expect(grouped(list)).toBe(true);
    expect(events({ sequences: [] })).toBe(true);
    expect(grouped({ ...list, events: [{ ...incident, incident_type: 'duplicate_exact' }] })).toBe(
      false,
    );
    expect(
      grouped({ ...list, events: [{ ...incident, evidence: { stage: 'raw_object_write' } }] }),
    ).toBe(false);
    expect(grouped({ ...list, events: [{ ...condition, kind: 'otra' }] })).toBe(false);
    expect(grouped({ ...list, extra: 1 })).toBe(false);
    expect(grouped({ ...list, sequence: 'lotes velas' })).toBe(false);
    // `/api/v2/`: agrupados por secuencia (ADR-0021 §5); la forma de `/api/v1/` no vale.
    expect(events({ logs: [3], events: [condition, incident], truncated: false })).toBe(false);

    // `/api/v3/` (ADR-0032 §2): el resumen sin los datasets, y una página de una secuencia.
    const summaries = validatorFor('DataDatasetSummaries');
    expect(summaries({ sequences: [] })).toBe(true);
    expect(summaries({ sequences: [{ sequence: 'R_100', datasets: [], truncated: false }] })).toBe(
      false,
    );
    const page = validatorFor('DataDatasetsPage');
    const empty = { sequence: 'R_100', page: 2, page_count: 1, dataset_count: 1, datasets: [] };
    expect(page(empty)).toBe(true);
    expect(page({ ...empty, dataset_count: 0 })).toBe(false);
    expect(page({ ...empty, truncated: false })).toBe(false);
  });

  it('el gráfico declara sus horas como un parámetro de consulta obligatorio, de 1 a la ventana máxima, y su símbolo, por defecto R_100', () => {
    const chart = operation('/api/v1/datos/grafico', 'get') as OpenApiOperation & {
      readonly parameters: readonly unknown[];
    };
    expect(chart.parameters).toEqual([
      {
        name: 'hours',
        in: 'query',
        required: true,
        schema: { type: 'string', pattern: '^(?:[1-9]|1[0-9]|2[0-4])$' },
      },
      {
        name: 'symbol',
        in: 'query',
        required: false,
        schema: { default: 'R_100', type: 'string', enum: ['R_100', 'frxXAUUSD'] },
      },
    ]);
    const catalog = operation('/api/v2/datos/catalogo', 'get') as OpenApiOperation & {
      readonly parameters: readonly unknown[];
    };
    expect(catalog.parameters).toEqual([]);
  });

  it('coincide con apps/api/generated/openapi.json', () => {
    const committed = readFileSync(new URL('../generated/openapi.json', import.meta.url), 'utf8');
    expect(committed).toBe(`${JSON.stringify(document, null, 2)}\n`);
  });
});
