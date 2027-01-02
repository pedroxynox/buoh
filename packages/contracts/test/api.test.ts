import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  accountPreferencesSchema,
  API_ERROR_CODES,
  apiErrorCodeSchema,
  apiErrorSchema,
  apiHealthSchema,
  auditEventsResponseSchema,
  DATA_CHART_MAX_HOURS,
  DATA_CHART_SYMBOL_MAX_HOURS,
  DATA_CHART_SYMBOLS,
  DATA_DATASETS_PAGE_SIZE,
  dataCatalogSchema,
  dataChartMaxHours,
  dataChartQuerySchema,
  dataChartSchema,
  dataDatasetsPageSchema,
  dataDatasetSummariesSchema,
  DATA_EVENTS_LIMIT,
  dataEventsSchema,
  dataHealthSchema,
  emptyRequestSchema,
  linkSecretRequestSchema,
  linkSecretSchema,
  linkUseRequestSchema,
  linkUseSchema,
  PASSWORD_REJECTION_REASONS,
  preferencesRequestSchema,
  sessionInfoSchema,
  sessionLoginRequestSchema,
  sessionsClosedResultSchema,
  usernameSchema,
  STRATEGY_LIFECYCLE_EVENTS_MAX,
  STRATEGY_VERSIONS_MAX,
  strategyLifecycleEventSchema,
  strategyVersionParamsSchema,
  strategyVersionSchema,
  strategyVersionsSchema,
  type StrategyDefinition,
  deriveResearchDatasetSetId,
  deriveResearchSearchId,
  RESEARCH_SEARCH_REJECTIONS,
  RESEARCH_SUMMARY_REJECTIONS,
  RESEARCH_BACKTEST_PARITIES,
  RESEARCH_BACKTEST_REJECTIONS,
  RESEARCH_BACKTEST_VARIANTS,
  RESEARCH_CONFIRMATION_REJECTIONS,
  researchConfirmationParamsSchema,
  researchConfirmationRegistrationSchema,
  researchConfirmationSummaryRegistrationSchema,
  researchBacktestRegistrationSchema,
  researchBacktestSchema,
  researchDatasetCoverageSchema,
  researchDatasetQuerySchema,
  researchDatasetSelectionSchema,
  researchDatasetsSchema,
  researchSearchParamsSchema,
  researchSearchRegistrationSchema,
  researchSearchSchema,
  researchSearchSummaryRegistrationSchema,
  LABORATORY_REPORTS_MAX,
  LABORATORY_SEARCHES_MAX,
  LABORATORY_BACKTESTS_PAGE_MAX,
  LABORATORY_BACKTESTS_PAGE_SIZE,
  laboratoryBacktestsPageCount,
  LABORATORY_DATASETS_SEQUENCES_MAX,
  laboratoryBacktestParamsSchema,
  laboratoryBacktestSchema,
  laboratorySearchBacktestsQuerySchema,
  laboratorySearchBacktestsSchema,
  laboratoryConfirmationBacktestsSchema,
  laboratorySearchConfirmationSchema,
  deriveResearchConfirmationId,
  laboratoryEngineSchema,
  laboratoryReportParamsSchema,
  laboratoryReportSchema,
  laboratoryReportsSchema,
  laboratorySearchFinalistsParamsSchema,
  laboratorySearchFinalistsSchema,
  laboratorySearchParamsSchema,
  laboratorySearchSchema,
  laboratorySearchesSchema,
  backtestResultSchema,
  canonicalJson,
  compareLaboratoryFinalists,
  deriveBacktestId,
  LABORATORY_FINALISTS_MIN_TRADES,
  LABORATORY_FINALISTS_SHOWN,
  researchDocumentSha256,
  sha256Hex,
  type BacktestResult,
  type BacktestSpec,
  type ResearchSearchSpec,
} from '../src/index.js';

const researchFixtures = JSON.parse(
  readFileSync(new URL('./fixtures/research-contracts.json', import.meta.url), 'utf8'),
) as { spec: unknown };

// Mensajes de la API (ADR-0019 §6; contratos de dominio, «Mensajes de la API»).
const REQUEST_ID = '00000000-0000-4000-8000-000000000001';
/** Un token de enlace válido: los bytes 0 a 31 en base64url, 43 caracteres. */
const TOKEN = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
const TOTP_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const TOTP_URI = `otpauth://totp/buoh:pedro?secret=${TOTP_SECRET}&issuer=buoh&algorithm=SHA1&digits=6&period=30`;

function accepts(schema: { safeParse(value: unknown): { success: boolean } }, value: unknown) {
  return schema.safeParse(value).success;
}
const acceptsValue = accepts;

describe('ApiError', () => {
  it('acepta cada código sin campos propios con el identificador de la petición', () => {
    for (const code of [
      'invalid_request',
      'not_found',
      'internal',
      'csrf_rejected',
      'invalid_link',
      'invalid_code',
      'not_ready',
      'postgres_unavailable',
      'unauthenticated',
      'invalid_credentials',
      'credential_disabled',
      'storage_unavailable',
      'limit_reached',
    ] as const) {
      expect(apiErrorSchema.parse({ error: { code, request_id: REQUEST_ID } })).toEqual({
        error: { code, request_id: REQUEST_ID },
      });
    }
  });

  it('cierra la lista de códigos: los del esqueleto, los del PR 4a, los del PR 4b, el de R2, los del motor, los de la evaluación, el de las acciones del propietario y el de la confirmación, en ese orden', () => {
    expect(API_ERROR_CODES).toEqual([
      'invalid_request',
      'not_found',
      'internal',
      'csrf_rejected',
      'invalid_link',
      'invalid_code',
      'password_rejected',
      'rate_limited',
      'not_ready',
      'postgres_unavailable',
      'unauthenticated',
      'invalid_credentials',
      'credential_disabled',
      'storage_unavailable',
      'search_rejected',
      'limit_reached',
      'summary_rejected',
      'backtest_rejected',
      'freeze_rejected',
      'decision_rejected',
      'action_rejected',
      'confirmation_rejected',
    ]);
    expect(apiErrorCodeSchema.options).toEqual(API_ERROR_CODES);
    for (const code of ['forbidden', 'logged_out', 'INTERNAL', 'invalid-credentials', '']) {
      expect(accepts(apiErrorSchema, { error: { code, request_id: REQUEST_ID } }), code).toBe(
        false,
      );
    }
  });

  it('rate_limited lleva siempre los segundos que faltan, de 1 a 3600, y ningún otro código los lleva', () => {
    for (const seconds of [1, 30, 3600]) {
      expect(
        apiErrorSchema.parse({
          error: { code: 'rate_limited', request_id: REQUEST_ID, retry_after_seconds: seconds },
        }),
      ).toEqual({
        error: { code: 'rate_limited', request_id: REQUEST_ID, retry_after_seconds: seconds },
      });
    }
    for (const seconds of [0, -1, 1.5, 3601, '30', null]) {
      expect(
        accepts(apiErrorSchema, {
          error: { code: 'rate_limited', request_id: REQUEST_ID, retry_after_seconds: seconds },
        }),
        String(seconds),
      ).toBe(false);
    }
    expect(
      accepts(apiErrorSchema, { error: { code: 'rate_limited', request_id: REQUEST_ID } }),
    ).toBe(false);
    expect(
      accepts(apiErrorSchema, {
        error: { code: 'internal', request_id: REQUEST_ID, retry_after_seconds: 1 },
      }),
    ).toBe(false);
  });

  it('password_rejected lleva siempre su motivo, de una lista cerrada, y ningún otro código lo lleva', () => {
    expect(PASSWORD_REJECTION_REASONS).toEqual([
      'too_short',
      'too_long',
      'common_password',
      'context_words',
    ]);
    for (const reason of PASSWORD_REJECTION_REASONS) {
      expect(
        apiErrorSchema.parse({
          error: { code: 'password_rejected', request_id: REQUEST_ID, reason },
        }),
      ).toEqual({ error: { code: 'password_rejected', request_id: REQUEST_ID, reason } });
    }
    for (const reason of ['weak', 'TOO_SHORT', '', null]) {
      expect(
        accepts(apiErrorSchema, {
          error: { code: 'password_rejected', request_id: REQUEST_ID, reason },
        }),
        String(reason),
      ).toBe(false);
    }
    expect(
      accepts(apiErrorSchema, { error: { code: 'password_rejected', request_id: REQUEST_ID } }),
    ).toBe(false);
    expect(
      accepts(apiErrorSchema, {
        error: { code: 'invalid_link', request_id: REQUEST_ID, reason: 'too_short' },
      }),
    ).toBe(false);
  });

  it('no admite un mensaje, una traza ni otros campos', () => {
    for (const extra of [{ message: 'detalle' }, { stack: 'Error: …' }, { status: 500 }]) {
      expect(
        accepts(apiErrorSchema, { error: { code: 'internal', request_id: REQUEST_ID, ...extra } }),
      ).toBe(false);
    }
    expect(
      accepts(apiErrorSchema, {
        error: { code: 'internal', request_id: REQUEST_ID },
        message: 'detalle',
      }),
    ).toBe(false);
  });

  it('exige un UUID como identificador de la petición', () => {
    for (const requestId of ['1', 'req-1', '', REQUEST_ID.toUpperCase().replace('4000', 'G000')]) {
      expect(accepts(apiErrorSchema, { error: { code: 'internal', request_id: requestId } })).toBe(
        false,
      );
    }
  });
});

describe('ApiHealth', () => {
  it('solo acepta { status: "ok" }', () => {
    expect(apiHealthSchema.parse({ status: 'ok' })).toEqual({ status: 'ok' });
    for (const value of [{ status: 'healthy' }, { status: 'ok', version: '1' }, {}, null]) {
      expect(accepts(apiHealthSchema, value)).toBe(false);
    }
  });
});

describe('nombre de usuario', () => {
  it('de 3 a 32 caracteres: minúsculas sin acentos, cifras, - y _', () => {
    for (const name of ['abc', 'pedro', 'pedro_perez-2', 'a'.repeat(32), '0-_']) {
      expect(accepts(usernameSchema, name), name).toBe(true);
    }
    for (const name of ['ab', 'a'.repeat(33), 'Pedro', 'pédro', 'pedro perez', 'pedro.perez', '']) {
      expect(accepts(usernameSchema, name), name).toBe(false);
    }
  });
});

describe('POST /api/v1/enlace/secreto', () => {
  it('la petición solo lleva el token del enlace, 32 bytes en base64url canónico', () => {
    expect(linkSecretRequestSchema.parse({ token: TOKEN })).toEqual({ token: TOKEN });
    for (const token of ['w', 'A', '0', '4']) {
      expect(accepts(linkSecretRequestSchema, { token: `${TOKEN.slice(0, 42)}${token}` })).toBe(
        true,
      );
    }
    for (const token of [
      // El último de 43 caracteres lleva 4 bits y dos ceros: B (1), 9 (61) o _ (63) no son de 32 bytes.
      `${TOKEN.slice(0, 42)}B`,
      `${TOKEN.slice(0, 42)}9`,
      `${TOKEN.slice(0, 42)}_`,
      TOKEN.slice(0, 42),
      `${TOKEN}A`,
      `${TOKEN.slice(0, 41)}+A`,
      `${TOKEN}=`,
      '',
    ]) {
      expect(accepts(linkSecretRequestSchema, { token }), token).toBe(false);
    }
    expect(accepts(linkSecretRequestSchema, { token: TOKEN, password: 'x' })).toBe(false);
  });

  it('la respuesta lleva el propósito, el usuario, el vencimiento y el secreto TOTP con su URI', () => {
    const secret = {
      purpose: 'enrollment',
      username: 'pedro',
      expires_at_utc: '2026-11-03T12:15:00.000Z',
      totp: { secret: TOTP_SECRET, uri: TOTP_URI },
    };
    expect(linkSecretSchema.parse(secret)).toEqual(secret);
    expect(accepts(linkSecretSchema, { ...secret, purpose: 'reset' })).toBe(true);
    for (const purpose of ['login', 'Enrollment', '']) {
      expect(accepts(linkSecretSchema, { ...secret, purpose })).toBe(false);
    }
    expect(accepts(linkSecretSchema, { ...secret, expires_at_utc: '2026-11-03T12:15:00Z' })).toBe(
      false,
    );
    expect(accepts(linkSecretSchema, { ...secret, extra: 1 })).toBe(false);
  });

  it('el secreto son 32 caracteres de base32 y la URI repite exactamente el usuario y el secreto', () => {
    const base = {
      purpose: 'enrollment',
      username: 'pedro',
      expires_at_utc: '2026-11-03T12:15:00.000Z',
    };
    for (const totp of [
      {
        secret: TOTP_SECRET.toLowerCase(),
        uri: TOTP_URI.replace(TOTP_SECRET, TOTP_SECRET.toLowerCase()),
      },
      {
        secret: `${TOTP_SECRET.slice(0, 31)}1`,
        uri: TOTP_URI.replace(TOTP_SECRET, `${TOTP_SECRET.slice(0, 31)}1`),
      },
      {
        secret: TOTP_SECRET.slice(0, 31),
        uri: TOTP_URI.replace(TOTP_SECRET, TOTP_SECRET.slice(0, 31)),
      },
      { secret: TOTP_SECRET, uri: TOTP_URI.replace('buoh:pedro', 'buoh:otro') },
      { secret: TOTP_SECRET, uri: TOTP_URI.replace(TOTP_SECRET, 'A'.repeat(32)) },
      { secret: TOTP_SECRET, uri: TOTP_URI.replace('digits=6', 'digits=8') },
      { secret: TOTP_SECRET, uri: TOTP_URI.replace('SHA1', 'SHA256') },
      { secret: TOTP_SECRET, uri: `${TOTP_URI}&extra=1` },
      { secret: TOTP_SECRET, uri: TOTP_URI.replace('otpauth://totp/', 'otpauth://hotp/') },
    ]) {
      expect(accepts(linkSecretSchema, { ...base, totp }), JSON.stringify(totp)).toBe(false);
    }
  });
});

describe('POST /api/v1/enlace', () => {
  const use = { token: TOKEN, password: 'una contraseña larga de prueba', code: '012345' };

  it('la petición lleva el token, la contraseña nueva y un código de 6 cifras', () => {
    expect(linkUseRequestSchema.parse(use)).toEqual(use);
    for (const code of ['12345', '1234567', '12345a', '١٢٣٤٥٦', ' 12345', '']) {
      expect(accepts(linkUseRequestSchema, { ...use, code }), code).toBe(false);
    }
    expect(accepts(linkUseRequestSchema, { ...use, password: '' })).toBe(false);
    // Un sustituto suelto no es texto Unicode: en UTF-8 se convertiría en otro carácter.
    for (const password of [
      'contraseña larga \ud800 de prueba',
      'contraseña larga \udfff de prueba',
    ]) {
      expect(accepts(linkUseRequestSchema, { ...use, password })).toBe(false);
    }
    expect(
      accepts(linkUseRequestSchema, { ...use, password: 'contraseña larga 🦉 de prueba' }),
    ).toBe(true);
    expect(accepts(linkUseRequestSchema, { ...use, password: 'x'.repeat(1024) })).toBe(true);
    expect(accepts(linkUseRequestSchema, { ...use, password: 'x'.repeat(1025) })).toBe(false);
    expect(accepts(linkUseRequestSchema, { ...use, username: 'pedro' })).toBe(false);
  });

  it('la respuesta dice si dio de alta la cuenta o restableció la credencial', () => {
    for (const result of ['account_enrolled', 'credential_reset'] as const) {
      expect(linkUseSchema.parse({ result })).toEqual({ result });
    }
    for (const value of [{ result: 'session_started' }, {}, { result: 'account_enrolled', x: 1 }]) {
      expect(accepts(linkUseSchema, value)).toBe(false);
    }
  });
});

describe('POST /api/v1/sesion y GET /api/v1/sesion (ADR-0019 §1 y §2)', () => {
  const login = { username: 'pedro', password: 'una contraseña larga de prueba', code: '012345' };
  const CSRF = 'a'.repeat(64);

  it('el inicio de sesión lleva el nombre, la contraseña y un código de 6 cifras', () => {
    expect(sessionLoginRequestSchema.parse(login)).toEqual(login);
    for (const code of ['12345', '1234567', '12345a', '١٢٣٤٥٦', '']) {
      expect(accepts(sessionLoginRequestSchema, { ...login, code }), code).toBe(false);
    }
    for (const username of ['ab', 'Pedro', 'pedro perez', '']) {
      expect(accepts(sessionLoginRequestSchema, { ...login, username }), username).toBe(false);
    }
    expect(accepts(sessionLoginRequestSchema, { ...login, password: '' })).toBe(false);
    expect(accepts(sessionLoginRequestSchema, { ...login, password: 'x'.repeat(1025) })).toBe(
      false,
    );
    expect(accepts(sessionLoginRequestSchema, { ...login, password: 'x \ud800 y' })).toBe(false);
    expect(accepts(sessionLoginRequestSchema, { ...login, token: 'x' })).toBe(false);
  });

  it('la respuesta lleva solo el token CSRF, 64 hexadecimales en minúscula', () => {
    expect(sessionInfoSchema.parse({ csrf_token: CSRF })).toEqual({ csrf_token: CSRF });
    for (const token of [
      CSRF.toUpperCase(),
      CSRF.slice(0, 63),
      `${CSRF}a`,
      `${CSRF.slice(0, 62)}zz`,
      '',
    ]) {
      expect(accepts(sessionInfoSchema, { csrf_token: token }), token).toBe(false);
    }
    expect(accepts(sessionInfoSchema, { csrf_token: CSRF, extra: 1 })).toBe(false);
    expect(accepts(sessionInfoSchema, {})).toBe(false);
  });

  it('el cuerpo de un cierre es un objeto vacío, y su respuesta dice cuántas se cerraron', () => {
    expect(emptyRequestSchema.parse({})).toEqual({});
    expect(accepts(emptyRequestSchema, { x: 1 })).toBe(false);
    for (const closed of [0, 1, 9, 1000]) {
      expect(sessionsClosedResultSchema.parse({ closed })).toEqual({ closed });
    }
    for (const closed of [-1, 1.5, 1001, '1', null]) {
      expect(accepts(sessionsClosedResultSchema, { closed }), String(closed)).toBe(false);
    }
  });
});

describe('GET /api/v1/auditoria (ADR-0019 §5)', () => {
  const event = {
    schema_version: '1.0.0',
    audit_event_id: '01900000-0000-7000-8000-000000000001',
    occurred_at_utc: '2026-11-03T12:00:00.000Z',
    account_id: '01900000-0000-7000-8000-00000000a001',
    actor: 'account',
    action: 'session_started',
    reason: 'password_and_totp',
    objects: [{ kind: 'session', id: '01900000-0000-7000-8000-00000000b001' }],
    request_id: REQUEST_ID,
  };

  it('es una lista de entradas de auditoría', () => {
    expect(auditEventsResponseSchema.parse({ events: [event] })).toEqual({ events: [event] });
    expect(auditEventsResponseSchema.parse({ events: [] })).toEqual({ events: [] });
    expect(accepts(auditEventsResponseSchema, { events: [{ ...event, action: 'otra' }] })).toBe(
      false,
    );
    expect(accepts(auditEventsResponseSchema, { events: event })).toBe(false);
    expect(accepts(auditEventsResponseSchema, { events: [event], extra: 1 })).toBe(false);
  });
});

describe('GET /api/v1/datos/salud (ADR-0019 §8)', () => {
  const OBSERVED = '2026-11-04T12:55:31.204Z';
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
  const completed = { status: 'completed', observed_at_utc: OBSERVED, report, alerts: [] };
  const failed = {
    status: 'failed',
    observed_at_utc: OBSERVED,
    reason: 'child_timeout',
    code: null,
  };

  it('el log activo y su última observación: terminada con su HealthReport, fallida con su motivo, o ninguna', () => {
    for (const value of [
      { log: 2, observation: completed },
      { log: 2, observation: { ...completed, report: { ...report, service_health: 'paused' } } },
      { log: 2, observation: failed },
      { log: 2, observation: { ...failed, reason: '57P01' } },
      {
        log: 2,
        observation: {
          ...completed,
          report: {
            ...report,
            connection_state: 'disconnected',
            last_event_time_utc: null,
            last_observation_id: null,
            last_received_at_utc: null,
            service_health: 'paused',
          },
          alerts: [
            { event: 'data_health_storage_unavailable', reason: null },
            { event: 'checkpoint_rejected', reason: 'checkpoint_link_mismatch' },
          ],
        },
      },
      {
        log: 2,
        observation: { ...failed, reason: 'health_command_failed', code: 'ConfigError' },
      },
      { log: 3, observation: null },
      { log: null, observation: null },
    ]) {
      expect(dataHealthSchema.parse(value)).toEqual(value);
    }
  });

  it('sin log activo no hay observación', () => {
    expect(accepts(dataHealthSchema, { log: null, observation: completed })).toBe(false);
    expect(accepts(dataHealthSchema, { log: null, observation: failed })).toBe(false);
  });

  it('el log es un número de 1 a 999 999', () => {
    for (const log of [0, -1, 1.5, 1_000_000, '2']) {
      expect(accepts(dataHealthSchema, { log, observation: null }), String(log)).toBe(false);
    }
    expect(accepts(dataHealthSchema, { log: 999_999, observation: null })).toBe(true);
  });

  it('cada estado lleva solo lo suyo, con la hora UTC con milisegundos, y un motivo saneado', () => {
    for (const observation of [
      { ...completed, reason: 'child_timeout' },
      { status: 'completed', observed_at_utc: OBSERVED },
      { ...failed, report },
      { status: 'failed', observed_at_utc: OBSERVED },
      { ...failed, reason: 'connect ECONNREFUSED 10.0.0.5:5432' },
      { ...failed, reason: '' },
      { ...failed, observed_at_utc: '2026-11-04T12:55:31Z' },
      { ...completed, report: { ...report, extra: 1 } },
      // Un HealthReport que no cumple sus reglas: healthy con una condición abierta.
      { ...completed, report: { ...report, open_condition_types: ['connection_lost'] } },
      { ...completed, extra: 1 },
      { ...completed, status: 'pending' },
      // Las alertas y el código: siempre, saneados, y cada uno en su estado.
      { status: 'completed', observed_at_utc: OBSERVED, report },
      { ...completed, alerts: [{ event: 'data_health_failed' }] },
      { ...completed, alerts: [{ event: 'con espacios', reason: null }] },
      { ...completed, alerts: [{ event: 'x', reason: 'connect ECONNREFUSED 10.0.0.5' }] },
      { ...completed, alerts: [{ event: 'x', reason: null, extra: 1 }] },
      { ...completed, code: null },
      { status: 'failed', observed_at_utc: OBSERVED, reason: 'child_timeout' },
      { ...failed, code: 'Configuración inválida' },
      { ...failed, alerts: [] },
    ]) {
      expect(accepts(dataHealthSchema, { log: 2, observation }), JSON.stringify(observation)).toBe(
        false,
      );
    }
    expect(accepts(dataHealthSchema, { log: 2, observation: null, extra: 1 })).toBe(false);
  });
});

describe('DataChartQuery', () => {
  it(`las horas son un entero de 1 a ${String(DATA_CHART_MAX_HOURS)}, escrito sin ceros delante`, () => {
    for (let hours = 1; hours <= DATA_CHART_MAX_HOURS; hours += 1) {
      expect(dataChartQuerySchema.parse({ hours: String(hours) })).toEqual({
        hours: String(hours),
        symbol: 'R_100',
      });
    }
    for (const hours of ['0', String(DATA_CHART_MAX_HOURS + 1), '01', '6.0', '', ' 6', 'x', 6]) {
      expect(accepts(dataChartQuerySchema, { hours }), String(hours)).toBe(false);
    }
    expect(accepts(dataChartQuerySchema, {})).toBe(false);
    expect(accepts(dataChartQuerySchema, { hours: '6', extra: '1' })).toBe(false);
  });

  it('el símbolo es R_100, por defecto, o el oro, que llega a 12 horas (ADR-0021 §5)', () => {
    expect(DATA_CHART_SYMBOLS).toEqual(['R_100', 'frxXAUUSD']);
    expect(DATA_CHART_SYMBOL_MAX_HOURS).toEqual({ R_100: 24, frxXAUUSD: 12 });
    for (let hours = 1; hours <= 12; hours += 1) {
      const query = { hours: String(hours), symbol: 'frxXAUUSD' };
      expect(dataChartQuerySchema.parse(query)).toEqual(query);
    }
    expect(dataChartQuerySchema.parse({ hours: '24', symbol: 'R_100' })).toEqual({
      hours: '24',
      symbol: 'R_100',
    });
    for (const query of [
      { hours: '13', symbol: 'frxXAUUSD' },
      { hours: '24', symbol: 'frxXAUUSD' },
      { hours: '6', symbol: 'frxxauusd' },
      { hours: '6', symbol: 'R_10' },
      { hours: '6', symbol: '' },
      { hours: '6', symbol: ['R_100'] },
      { symbol: 'frxXAUUSD' },
    ]) {
      expect(accepts(dataChartQuerySchema, query), JSON.stringify(query)).toBe(false);
    }
  });
});

describe('DataChart', () => {
  const FROM = '2026-11-08T06:00:00.000Z';
  const TO = '2026-11-08T12:00:00.000Z';
  const empty = {
    log: 3,
    source: 'deriv_options',
    symbol: 'R_100',
    from_utc: FROM,
    to_utc: TO,
    log_started_at_utc: '2026-11-08T00:00:04.646Z',
    ticks: { offsets_ms: [], quotes: [] },
    gaps: [],
  };
  const recovered = {
    from_utc: '2026-11-08T07:00:00.001Z',
    to_utc: '2026-11-08T07:00:05.999Z',
    cause: 'connection_lost',
    history: 'recovered',
    reason: null,
    recovered_ticks: 2,
  };
  const chart = {
    ...empty,
    ticks: { offsets_ms: [0, 2000, 6 * 3_600_000], quotes: ['1234.56', '1234.60', '1201.08'] },
    gaps: [
      // Empezó antes de la ventana: la toca.
      {
        from_utc: '2026-11-08T05:58:00.001Z',
        to_utc: '2026-11-08T06:00:01.999Z',
        cause: 'capture_stopped',
        history: 'not_requested',
        reason: null,
        recovered_ticks: null,
      },
      recovered,
      {
        ...recovered,
        from_utc: '2026-11-08T08:00:00.001Z',
        to_utc: '2026-11-08T08:00:09.999Z',
        history: 'partial',
        reason: 'history_page_limit',
        recovered_ticks: 3,
      },
      {
        ...recovered,
        from_utc: '2026-11-08T09:00:00.001Z',
        to_utc: '2026-11-08T09:00:09.999Z',
        history: 'unavailable',
        reason: 'history_timeout',
        recovered_ticks: null,
      },
      {
        ...recovered,
        from_utc: '2026-11-08T11:59:00.001Z',
        to_utc: null,
        history: 'pending',
        recovered_ticks: null,
      },
    ],
  };

  it('el gráfico del log activo, con un tick por instante y cada clase de hueco, o vacío', () => {
    for (const value of [
      chart,
      empty,
      { ...empty, log: null, log_started_at_utc: null },
      { ...empty, log_started_at_utc: null },
      {
        ...empty,
        from_utc: '2026-11-07T12:00:00.000Z',
        ticks: { offsets_ms: [24 * 3_600_000], quotes: ['1.5'] },
      },
      { ...empty, from_utc: '2026-11-08T11:00:00.000Z' },
    ]) {
      expect(dataChartSchema.parse(value)).toEqual(value);
    }
  });

  it('la ventana dura horas enteras, de 1 a la máxima, y termina después de empezar', () => {
    for (const from_utc of [
      TO,
      '2026-11-08T12:00:00.001Z',
      '2026-11-08T06:00:00.001Z',
      '2026-11-07T11:00:00.000Z',
    ]) {
      expect(accepts(dataChartSchema, { ...empty, from_utc }), from_utc).toBe(false);
    }
  });

  it('la del oro llega a 12 horas, y la de un símbolo que no es del gráfico, a la máxima', () => {
    const gold = { ...empty, symbol: 'frxXAUUSD', from_utc: '2026-11-08T00:00:00.000Z' };
    expect(dataChartSchema.parse(gold)).toEqual(gold);
    expect(dataChartMaxHours('frxXAUUSD')).toBe(12);
    expect(dataChartMaxHours('R_100')).toBe(DATA_CHART_MAX_HOURS);
    expect(dataChartMaxHours('R_50')).toBe(DATA_CHART_MAX_HOURS);
    expect(accepts(dataChartSchema, { ...gold, from_utc: '2026-11-07T23:00:00.000Z' })).toBe(false);
    expect(
      accepts(dataChartSchema, { ...empty, symbol: 'R_50', from_utc: '2026-11-07T12:00:00.000Z' }),
    ).toBe(true);
  });

  it('cada tick tiene su hora dentro de la ventana, en orden y sin repetir, y su cotización decimal', () => {
    for (const ticks of [
      { offsets_ms: [0, 2000], quotes: ['1.5'] },
      { offsets_ms: [2000, 0], quotes: ['1.5', '1.6'] },
      { offsets_ms: [2000, 2000], quotes: ['1.5', '1.6'] },
      { offsets_ms: [6 * 3_600_000 + 1], quotes: ['1.5'] },
      { offsets_ms: [-1], quotes: ['1.5'] },
      { offsets_ms: [1.5], quotes: ['1.5'] },
      { offsets_ms: [0], quotes: ['1e3'] },
      { offsets_ms: [0], quotes: [1.5] },
      { offsets_ms: [0], quotes: ['1.5'], extra: [] },
    ]) {
      expect(accepts(dataChartSchema, { ...empty, ticks }), JSON.stringify(ticks)).toBe(false);
    }
  });

  it('sin log activo no hay ticks, huecos ni inicio del log', () => {
    const none = { ...empty, log: null, log_started_at_utc: null };
    expect(accepts(dataChartSchema, { ...none, ticks: chart.ticks })).toBe(false);
    expect(accepts(dataChartSchema, { ...none, gaps: [recovered] })).toBe(false);
    expect(accepts(dataChartSchema, { ...none, log_started_at_utc: FROM })).toBe(false);
  });

  it('una parada pedida lleva lo que dijo su historia, como una conexión perdida, o not_requested (ADR-0031 §7)', () => {
    for (const gap of [
      { ...recovered, cause: 'capture_stopped' },
      { ...recovered, cause: 'capture_stopped', history: 'partial', reason: 'history_page_limit' },
      {
        ...recovered,
        cause: 'capture_stopped',
        history: 'unavailable',
        reason: 'history_timeout',
        recovered_ticks: null,
      },
      { ...recovered, cause: 'capture_stopped', history: 'pending', recovered_ticks: null },
      {
        ...recovered,
        cause: 'capture_stopped',
        history: 'pending',
        recovered_ticks: null,
        to_utc: null,
      },
      { ...recovered, cause: 'capture_stopped', history: 'not_requested', recovered_ticks: null },
    ]) {
      expect(accepts(dataChartSchema, { ...empty, gaps: [gap] }), JSON.stringify(gap)).toBe(true);
    }
  });

  it('cada hueco lleva lo de su clase, toca la ventana y van en orden de inicio', () => {
    for (const gap of [
      // Solo una parada pedida puede no pedir la historia.
      { ...recovered, history: 'not_requested', recovered_ticks: null },
      // Solo un hueco sin resolver lleva motivo.
      { ...recovered, reason: 'history_page_limit' },
      { ...recovered, history: 'partial', recovered_ticks: 3 },
      { ...recovered, history: 'unavailable', recovered_ticks: null },
      // Solo la historia que trajo ticks los cuenta.
      { ...recovered, recovered_ticks: null },
      { ...recovered, history: 'pending' },
      { ...recovered, history: 'unavailable', reason: 'history_timeout' },
      // Sin fin, solo uno que sigue: la historia ya tiene el rango, con su fin.
      { ...recovered, to_utc: null },
      {
        ...recovered,
        to_utc: null,
        history: 'partial',
        reason: 'history_page_limit',
        recovered_ticks: 3,
      },
      {
        ...recovered,
        to_utc: null,
        history: 'unavailable',
        reason: 'history_timeout',
        recovered_ticks: null,
      },
      { ...recovered, to_utc: '2026-11-08T07:00:00.000Z' },
      // Un motivo saneado, nunca un mensaje.
      {
        ...recovered,
        history: 'partial',
        reason: 'la historia no llegó',
        recovered_ticks: 0,
      },
      { ...recovered, cause: 'other' },
      { ...recovered, recovered_ticks: -1 },
      { ...recovered, extra: 1 },
      // Fuera de la ventana.
      { ...recovered, from_utc: '2026-11-08T12:00:00.001Z', to_utc: '2026-11-08T12:00:05.999Z' },
      { ...recovered, from_utc: '2026-11-08T05:00:00.001Z', to_utc: '2026-11-08T05:59:59.999Z' },
    ]) {
      expect(accepts(dataChartSchema, { ...empty, gaps: [gap] }), JSON.stringify(gap)).toBe(false);
    }
    const [first, second] = chart.gaps;
    expect(accepts(dataChartSchema, { ...empty, gaps: [second, first] })).toBe(false);
  });

  it('no admite campos de más', () => {
    expect(accepts(dataChartSchema, { ...empty, extra: 1 })).toBe(false);
    expect(accepts(dataChartSchema, { ...empty, symbol: '' })).toBe(false);
  });
});

describe('DataCatalog', () => {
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
  const catalog = {
    source: 'deriv_options',
    version: 26,
    received_at_utc: '2026-11-05T04:30:51.999Z',
    source_schema_release: 'deriv-api-2026-10-20',
    content_sha256: 'a'.repeat(64),
    entries: [{ ...entry, underlying_symbol: 'R_10' }, entry],
  };

  it('la última versión del log activo, con su número, su hora y sus entradas, o ninguna', () => {
    for (const value of [
      { log: 2, catalog },
      { log: 3, catalog: null },
      { log: null, catalog: null },
    ]) {
      expect(dataCatalogSchema.parse(value)).toEqual(value);
    }
  });

  it('sus entradas son las de SourceCatalogSnapshot 2.0.0, sin `underlying_symbol_type`', () => {
    expect(
      accepts(dataCatalogSchema, {
        log: 2,
        catalog: { ...catalog, entries: [{ ...entry, underlying_symbol_type: 'stockindex' }] },
      }),
    ).toBe(false);
  });

  it('sin log activo no hay catálogo, y sus entradas van en orden de símbolo, sin repetir', () => {
    expect(accepts(dataCatalogSchema, { log: null, catalog })).toBe(false);
    expect(
      accepts(dataCatalogSchema, { log: 2, catalog: { ...catalog, entries: [entry, entry] } }),
    ).toBe(false);
    expect(
      accepts(dataCatalogSchema, {
        log: 2,
        catalog: { ...catalog, entries: [...catalog.entries].reverse() },
      }),
    ).toBe(false);
    expect(accepts(dataCatalogSchema, { log: 2, catalog: { ...catalog, entries: [] } })).toBe(
      false,
    );
  });

  it('cada entrada tiene los nueve campos oficiales, y la versión cuenta desde 1', () => {
    for (const value of [
      { ...catalog, version: 0 },
      { ...catalog, content_sha256: 'x' },
      { ...catalog, received_at_utc: '2026-11-05T04:30:51Z' },
      { ...catalog, entries: [{ ...entry, trade_count: 7 }] },
      { ...catalog, entries: [{ ...entry, pip_size: 0.01 }] },
      { ...catalog, extra: 1 },
    ]) {
      expect(accepts(dataCatalogSchema, { log: 2, catalog: value }), JSON.stringify(value)).toBe(
        false,
      );
    }
  });
});

describe('DataEvents (ADR-0019 §5 y §8)', () => {
  const hex = (digit: string) => digit.repeat(64);
  const base = { log: 3, source: 'deriv_options' };
  const resolved = {
    ...base,
    kind: 'condition',
    at_utc: '2026-11-09T14:00:20.511Z',
    condition_event_id: `sha256:${hex('c')}`,
    condition_key: `persistence_unavailable:sha256:${hex('d')}`,
    condition_type: 'persistence_unavailable',
    symbol: null,
    action: 'resolved',
    resolution_reason: 'persistence_restored',
  };
  const opened = {
    ...resolved,
    at_utc: '2026-11-09T14:00:00.124Z',
    condition_event_id: `sha256:${hex('b')}`,
    action: 'opened',
    resolution_reason: null,
  };
  const incident = {
    ...base,
    kind: 'incident',
    at_utc: '2026-11-09T14:00:00.124Z',
    incident_id: `sha256:${hex('a')}`,
    incident_type: 'persistence_unavailable',
    severity: 'critical',
    symbol: null,
    evidence: { stage: 'raw_object_write', reason: 'ServiceUnavailable' },
  };
  const limit = {
    ...incident,
    at_utc: '2026-11-09T10:00:00.000Z',
    incident_type: 'source_limit_exceeded',
    symbol: 'R_100',
    evidence: {
      resource: 'websocket_frame',
      unit: 'bytes',
      observed_value: 2_000_000,
      maximum_value: 1_048_576,
    },
  };
  const response = {
    ...incident,
    at_utc: '2026-11-09T09:00:00.500Z',
    incident_type: 'invalid_source_frame',
    severity: 'error',
    evidence: { reason: 'catalog_empty', raw_payload_sha256: hex('7') },
  };
  const catalog = {
    ...base,
    kind: 'catalog_version',
    at_utc: '2026-11-09T00:00:06.105Z',
    version: 1,
    snapshot_id: `sha256:${hex('6')}`,
    content_sha256: hex('5'),
    entry_count: 89,
  };
  const publication = {
    kind: 'publication',
    log: 2,
    source: 'deriv_options',
    at_utc: '2026-11-07T00:00:00.000Z',
    dataset_id: `sha256:${hex('4')}`,
    publication_id: '01900000-0000-7000-8000-000000000042',
    state: 'active',
  };
  const events = {
    logs: [4, 3, 2],
    events: [resolved, opened, incident, limit, response, catalog, publication],
    truncated: false,
  };
  // Las reglas de cada secuencia, con la de R_100 como única secuencia (ADR-0021 §5).
  const accepts = (schema: typeof dataEventsSchema, value: Record<string, unknown>) =>
    acceptsValue(schema, { sequences: [{ sequence: 'R_100', ...value }] });

  it('agrupa por secuencia: sin repetir, por su nombre, y cada una con algún log o algún evento (ADR-0021 §5)', () => {
    const batch = {
      sequence: 'lotes_velas',
      logs: [],
      events: [{ ...publication, log: 1 }],
      truncated: false,
    };
    const r100 = { sequence: 'R_100', ...events };
    expect(acceptsValue(dataEventsSchema, { sequences: [] })).toBe(true);
    expect(acceptsValue(dataEventsSchema, { sequences: [r100, batch] })).toBe(true);
    for (const value of [
      { sequences: [batch, r100] },
      { sequences: [r100, r100] },
      { sequences: [{ ...batch, events: [] }] },
      { sequences: [{ ...batch, sequence: 'lotes-velas' }] },
      { sequences: [{ ...batch, sequence: '' }] },
      { sequences: [{ ...batch, extra: 1 }] },
      { ...events },
      { sequences: [r100], logs: [] },
    ]) {
      expect(acceptsValue(dataEventsSchema, value), JSON.stringify(value).slice(0, 300)).toBe(
        false,
      );
    }
  });

  it('acepta las cuatro clases de evento, del más nuevo al más viejo, y las listas vacías', () => {
    expect(accepts(dataEventsSchema, events)).toBe(true);
    expect(accepts(dataEventsSchema, { logs: [4], events: [], truncated: false })).toBe(true);
    const full = Array.from({ length: DATA_EVENTS_LIMIT }, () => catalog);
    expect(accepts(dataEventsSchema, { logs: [3], events: full, truncated: true })).toBe(true);
  });

  it('una publicación es de un dataset de buoh_datasets, que no vence: su log puede no estar entre los leídos (ADR-0020 §10)', () => {
    expect(
      accepts(dataEventsSchema, {
        logs: [4],
        events: [{ ...publication, log: 1 }],
        truncated: false,
      }),
    ).toBe(true);
    expect(
      accepts(dataEventsSchema, {
        logs: [],
        events: [{ ...publication, log: 1 }],
        truncated: false,
      }),
    ).toBe(true);
    // Las demás clases, no: siguen en su log y se borran con él.
    for (const event of [catalog, incident, opened]) {
      expect(
        accepts(dataEventsSchema, { logs: [4], events: [{ ...event, log: 1 }], truncated: false }),
        event.kind,
      ).toBe(false);
    }
  });

  it('rechaza el orden, los logs, el corte y las condiciones que no cumplen sus reglas', () => {
    const full = Array.from({ length: DATA_EVENTS_LIMIT }, () => catalog);
    for (const value of [
      { ...events, events: [...events.events].reverse() },
      { ...events, logs: [4] },
      { ...events, logs: [2, 3, 4] },
      { ...events, logs: [4, 4, 3, 2] },
      { ...events, truncated: true },
      { logs: [3], events: [...full, catalog], truncated: true },
      { logs: [3], events: [...full, catalog], truncated: false },
      { ...events, events: [{ ...opened, resolution_reason: 'persistence_restored' }] },
      { ...events, events: [{ ...resolved, resolution_reason: null }] },
      {
        ...events,
        events: [{ ...opened, condition_key: `source_limit_exceeded:sha256:${hex('d')}` }],
      },
    ]) {
      expect(accepts(dataEventsSchema, value), JSON.stringify(value).slice(0, 300)).toBe(false);
    }
  });

  it('cada incidencia lleva la evidencia de su tipo, con motivos que son códigos', () => {
    for (const value of [
      { ...incident, incident_type: 'duplicate_exact' },
      { ...incident, evidence: { stage: 'raw_object_write' } },
      { ...incident, evidence: { stage: 'otra', reason: 'ServiceUnavailable' } },
      { ...incident, evidence: { stage: 'raw_object_write', reason: 'con un mensaje' } },
      { ...limit, evidence: { ...limit.evidence, unit: 'kilos' } },
      { ...limit, evidence: { ...limit.evidence, observed_value: -1 } },
      { ...response, evidence: { reason: 'catalog_empty' } },
      { ...incident, severity: 'grave' },
      { ...incident, symbol: '' },
      { ...catalog, version: 0 },
      { ...catalog, snapshot_id: hex('6') },
      { ...publication, publication_id: '00000000-0000-4000-8000-000000000042' },
      { ...publication, state: 'retired' },
      { ...catalog, kind: 'otra' },
      { ...catalog, extra: 1 },
    ]) {
      expect(
        accepts(dataEventsSchema, { logs: [3, 2], events: [value], truncated: false }),
        JSON.stringify(value),
      ).toBe(false);
    }
  });
});

describe('AccountPreferences y PreferencesRequest (ADR-0019 §7)', () => {
  it('solo el tema, night o day, en un objeto estricto', () => {
    for (const schema of [accountPreferencesSchema, preferencesRequestSchema]) {
      expect(accepts(schema, { theme: 'night' })).toBe(true);
      expect(accepts(schema, { theme: 'day' })).toBe(true);
      for (const value of [
        { theme: 'noche' },
        { theme: 'dia' },
        { theme: 'Day' },
        { theme: '' },
        { theme: null },
        {},
        { theme: 'day', extra: 1 },
        'day',
        null,
      ]) {
        expect(accepts(schema, value), JSON.stringify(value)).toBe(false);
      }
    }
  });
});

describe('DataDatasetsPage y DataDatasetSummaries (ADR-0020 §10; ADR-0032 §2)', () => {
  const hex = (digit: string) => digit.repeat(64);
  const verification = {
    status: 'passed',
    verified_at_utc: '2026-11-14T12:21:33.759Z',
    error_code: null,
  };
  const dataset = {
    dataset_id: `sha256:${hex('1')}`,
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
    incident_count: 3,
    condition_event_count: 2,
    quality_rule_version: '3.0.0',
    quality_profile_id: 'deriv_options-publication-v1-R_100',
    clean: true,
    pending_continuity_symbols: [],
    open_condition_types: [],
    incidents: [
      { incident_type: 'connection_lost', severity: 'warning', count: 1 },
      { incident_type: 'duplicate_exact', severity: 'info', count: 2 },
    ],
    verifications: {
      verify_only: verification,
      recompute: { ...verification, verified_at_utc: '2026-11-14T12:21:46.868Z' },
    },
    batch: null,
  };
  const older = {
    ...dataset,
    dataset_id: `sha256:${hex('2')}`,
    publication_id: '019b76da-a800-7000-8000-000000000041',
    published_at_utc: '2026-11-14T12:16:00.000Z',
    first_segment: 72,
    last_segment: 142,
    // Sin ticks: el período es null; sin terminar limpio, con lo que dejó abierto.
    event_time_from_utc: null,
    event_time_to_utc: null,
    normalized_tick_count: 0,
    incident_count: 0,
    clean: false,
    pending_continuity_symbols: ['R_100'],
    open_condition_types: ['connection_lost'],
    incidents: [],
    verifications: {
      verify_only: {
        status: 'failed',
        verified_at_utc: verification.verified_at_utc,
        error_code: 'CONTENT_MISMATCH',
      },
      recompute: null,
    },
  };
  const response = { datasets: [dataset, older] };
  // Una página entera de R_100: la 1 de 1, con los datasets que se le dan, salvo lo que se cambia.
  const accepts = (value: Record<string, unknown>) => {
    const datasets = value['datasets'] as unknown[];
    return acceptsValue(dataDatasetsPageSchema, {
      sequence: 'R_100',
      page: 1,
      page_count: 1,
      dataset_count: datasets.length,
      ...value,
    });
  };
  // Un día de velas de los lotes, con su horario y una vela que falta (core 1.1.0).
  const candles = {
    ...dataset,
    dataset_id: `sha256:${hex('3')}`,
    publication_id: '019b76da-a800-7000-8000-000000000043',
    symbols: ['frxEURUSD', 'frxXAUUSD'],
    log: 1,
    first_segment: 0,
    last_segment: 0,
    event_time_from_utc: null,
    event_time_to_utc: null,
    source_event_count: 19,
    raw_frame_count: 15,
    normalized_tick_count: 0,
    incident_count: 3,
    condition_event_count: 0,
    quality_rule_version: '4.0.0',
    quality_profile_id: 'deriv_options-lotes-v1-velas',
    incidents: [
      { incident_type: 'candle_missing', severity: 'error', count: 1 },
      { incident_type: 'candle_repeated', severity: 'warning', count: 1 },
      { incident_type: 'contract_rejected', severity: 'warning', count: 1 },
    ],
    batch: {
      candle_time_from_utc: '2026-11-26T00:00:00.000Z',
      candle_time_to_utc: '2026-11-26T23:59:00.000Z',
      market_candle_count: 2879,
      trading_session_count: 2,
      contract_offer_count: 0,
      contract_quote_count: 0,
    },
  };

  it('el resumen: las secuencias por su nombre y sin repetir, con sus conteos que cuadran (ADR-0032 §2)', () => {
    const r100 = {
      sequence: 'R_100',
      dataset_count: 3,
      latest_published_at_utc: dataset.published_at_utc,
      verified_count: 1,
      failed_count: 1,
      pending_count: 1,
      with_incidents_count: 3,
    };
    const batch = { ...r100, sequence: 'lotes_velas', failed_count: 0, pending_count: 2 };
    expect(acceptsValue(dataDatasetSummariesSchema, { sequences: [] })).toBe(true);
    expect(acceptsValue(dataDatasetSummariesSchema, { sequences: [r100, batch] })).toBe(true);
    for (const value of [
      { sequences: [batch, r100] },
      { sequences: [batch, batch] },
      // Una secuencia del resumen tiene algún dataset, y sus conteos suman los que tiene.
      {
        sequences: [
          { ...r100, dataset_count: 0, verified_count: 0, failed_count: 0, pending_count: 0 },
        ],
      },
      { sequences: [{ ...r100, pending_count: 2 }] },
      { sequences: [{ ...r100, with_incidents_count: 4 }] },
      { sequences: [{ ...r100, failed_count: -1, pending_count: 3 }] },
      { sequences: [{ ...r100, latest_published_at_utc: '2026-11-14' }] },
      { sequences: [{ ...r100, sequence: 'lotes velas' }] },
      { sequences: [{ ...r100, extra: 1 }] },
      { sequences: [{ ...r100, datasets: [] }] },
    ]) {
      expect(
        acceptsValue(dataDatasetSummariesSchema, value),
        JSON.stringify(value).slice(0, 300),
      ).toBe(false);
    }
  });

  it('las páginas de 20: la primera, la última, una después de la última y una secuencia de 20 justas (ADR-0032 §2)', () => {
    const ranked = (index: number) => ({
      ...dataset,
      dataset_id: `sha256:${index.toString(16).padStart(64, '0')}`,
      // Del más nuevo al más viejo: la misma hora, con la publication_id de mayor a menor.
      publication_id: `019b76da-a800-7000-8000-${(999 - index).toString().padStart(12, '0')}`,
    });
    const page = (number: number, count: number) => {
      const from = (number - 1) * DATA_DATASETS_PAGE_SIZE;
      const to = Math.min(count, from + DATA_DATASETS_PAGE_SIZE);
      return {
        sequence: 'R_100',
        page: number,
        page_count: Math.max(1, Math.ceil(count / DATA_DATASETS_PAGE_SIZE)),
        dataset_count: count,
        datasets: Array.from({ length: Math.max(0, to - from) }, (_, at) => ranked(from + at)),
      };
    };
    for (const value of [
      page(1, DATA_DATASETS_PAGE_SIZE),
      page(1, DATA_DATASETS_PAGE_SIZE + 1),
      page(2, DATA_DATASETS_PAGE_SIZE + 1),
      page(3, DATA_DATASETS_PAGE_SIZE + 1),
      page(2, DATA_DATASETS_PAGE_SIZE),
    ]) {
      expect(acceptsValue(dataDatasetsPageSchema, value), String(value.page)).toBe(true);
    }
    const full = page(1, DATA_DATASETS_PAGE_SIZE + 1);
    for (const value of [
      // Una página que no tiene los que le tocan, o con más de 20.
      { ...full, datasets: full.datasets.slice(1) },
      { ...page(2, DATA_DATASETS_PAGE_SIZE + 1), datasets: [] },
      { ...page(2, DATA_DATASETS_PAGE_SIZE), datasets: [ranked(0)] },
      { ...full, dataset_count: 41, page_count: 3, datasets: [...full.datasets, ranked(20)] },
      // Las páginas son las de dataset_count, que tiene uno como mínimo.
      { ...full, page_count: 1 },
      { ...page(2, 1), dataset_count: 0 },
      { ...full, page: 0 },
      { ...full, page: 100_000 },
      // A igual hora, por publication_id de mayor a menor.
      { ...full, datasets: [full.datasets[1], full.datasets[0], ...full.datasets.slice(2)] },
      { ...full, sequence: 'lotes velas' },
      { ...full, truncated: false },
    ]) {
      expect(acceptsValue(dataDatasetsPageSchema, value), JSON.stringify(value).slice(0, 200)).toBe(
        false,
      );
    }
  });

  it('un dataset de los lotes: los tipos de incidencia de los lotes y el período de sus velas, null exactamente sin velas', () => {
    const one = (value: Record<string, unknown>) => ({ datasets: [value] });
    expect(accepts(one(candles))).toBe(true);
    const quotes = {
      ...candles,
      incident_count: 0,
      incidents: [],
      batch: {
        candle_time_from_utc: null,
        candle_time_to_utc: null,
        market_candle_count: 0,
        trading_session_count: 0,
        contract_offer_count: 0,
        contract_quote_count: 763,
      },
    };
    expect(accepts(one(quotes))).toBe(true);
    for (const value of [
      { ...quotes, batch: { ...quotes.batch, market_candle_count: 1 } },
      { ...candles, batch: { ...candles.batch, candle_time_to_utc: null } },
      {
        ...candles,
        batch: {
          ...candles.batch,
          candle_time_from_utc: candles.batch.candle_time_to_utc,
          candle_time_to_utc: candles.batch.candle_time_from_utc,
        },
      },
      { ...candles, batch: { ...candles.batch, contract_quote_count: -1 } },
      { ...candles, batch: { ...candles.batch, extra: 1 } },
      { ...candles, batch: undefined },
    ]) {
      expect(accepts(one(value)), JSON.stringify(value.batch)).toBe(false);
    }
  });

  it('acepta los datasets del más nuevo al más viejo y las verificaciones incompletas', () => {
    expect(accepts(response)).toBe(true);
    // Una verificación incompleta lleva el código de su última ejecución, si lo tiene.
    for (const error_code of ['CHILD_TIMEOUT', null]) {
      expect(
        accepts({
          datasets: [
            {
              ...dataset,
              verifications: {
                verify_only: {
                  status: 'incomplete',
                  verified_at_utc: verification.verified_at_utc,
                  error_code,
                },
                recompute: null,
              },
            },
          ],
        }),
      ).toBe(true);
    }
  });

  it('rechaza el orden, un dataset repetido y lo que no cuadra dentro de cada dataset', () => {
    const one = (value: Record<string, unknown>) => ({ datasets: [value] });
    for (const [index, value] of [
      { ...response, datasets: [older, dataset] },
      { datasets: [dataset, dataset] },
      one({ ...dataset, last_segment: -1 }),
      one({ ...dataset, first_segment: 72, last_segment: 71 }),
      // El período es null exactamente cuando no hay ticks, y va en orden.
      one({ ...dataset, event_time_to_utc: null }),
      one({ ...dataset, normalized_tick_count: 0 }),
      one({
        ...dataset,
        event_time_from_utc: dataset.event_time_to_utc,
        event_time_to_utc: dataset.event_time_from_utc,
      }),
      one({ ...dataset, raw_frame_count: dataset.source_event_count + 1 }),
      // Las incidencias por tipo y gravedad suman `incident_count`, sin repetirse y en orden.
      one({ ...dataset, incident_count: 4 }),
      one({ ...dataset, incidents: [...dataset.incidents].reverse() }),
      one({
        ...dataset,
        incident_count: 2,
        incidents: [
          { incident_type: 'duplicate_exact', severity: 'info', count: 1 },
          { incident_type: 'duplicate_exact', severity: 'info', count: 1 },
        ],
      }),
      one({ ...dataset, incidents: [{ incident_type: 'otra', severity: 'info', count: 3 }] }),
      one({
        ...dataset,
        incident_count: 0,
        incidents: [{ incident_type: 'duplicate_exact', severity: 'info', count: 0 }],
      }),
      // Limpio es sin continuidad pendiente ni connection_lost abierta.
      one({ ...dataset, pending_continuity_symbols: ['R_100'] }),
      one({ ...dataset, open_condition_types: ['connection_lost'] }),
      one({ ...older, clean: true }),
      one({ ...older, clean: false, pending_continuity_symbols: [], open_condition_types: [] }),
      one({ ...older, open_condition_types: ['connection_lost', 'connection_lost'] }),
      one({ ...dataset, symbols: [] }),
      one({ ...dataset, symbols: ['R_50', 'R_100'] }),
      // Una verificación que pasó no lleva código; una que falló, sí.
      one({
        ...dataset,
        verifications: {
          ...dataset.verifications,
          verify_only: { ...verification, error_code: 'X' },
        },
      }),
      one({
        ...dataset,
        verifications: {
          ...dataset.verifications,
          verify_only: { ...verification, status: 'failed' },
        },
      }),
      one({
        ...dataset,
        verifications: {
          ...dataset.verifications,
          verify_only: { ...verification, error_code: 'con un mensaje', status: 'failed' },
        },
      }),
      one({ ...dataset, verifications: { verify_only: verification } }),
      one({ ...dataset, quality_rule_version: '3' }),
      one({ ...dataset, publication_id: '00000000-0000-4000-8000-000000000001' }),
      one({ ...dataset, extra: 1 }),
    ].entries()) {
      expect(accepts(value), `caso ${String(index)}`).toBe(false);
    }
  });
});

// Las rutas del motor de investigación (PR 3b de ADR-0023 §14; contratos de dominio, «Mensajes de
// la API»).
describe('los mensajes del motor de investigación', () => {
  const spec = researchFixtures.spec as ResearchSearchSpec;
  const set = {
    schema_version: '1.0.0' as const,
    series: [
      { sequence: 'R_100', dataset_ids: [`sha256:${'1'.repeat(64)}`] },
      { sequence: 'lotes_horarios', dataset_ids: [`sha256:${'2'.repeat(64)}`] },
    ],
  };
  const manifest = (id: string, sequence = 'R_100') => ({
    dataset_id: id,
    sequence,
    log_number: 1,
    first_segment: 0,
    last_segment: 2,
    manifest_key: `datasets/manifests/${id}/0190/${'a'.repeat(64)}.json`,
    manifest_document_sha256: 'b'.repeat(64),
    manifest_object_bytes_sha256: 'c'.repeat(64),
  });
  const registration = {
    search_id: deriveResearchSearchId(spec),
    registered_at_utc: '2026-11-29T12:00:00.000Z',
    dataset_set_id: deriveResearchDatasetSetId(set),
    dataset_set: set,
    datasets: [
      manifest(`sha256:${'1'.repeat(64)}`),
      manifest(`sha256:${'2'.repeat(64)}`, 'lotes_horarios'),
    ],
  };

  it('search_rejected lleva siempre uno de sus motivos, y limit_reached ninguno', () => {
    expect(RESEARCH_SEARCH_REJECTIONS).toEqual([
      'datasets_not_covered',
      'sequence_mismatch',
      'sequence_unknown',
      'too_many_datasets',
    ]);
    for (const reason of RESEARCH_SEARCH_REJECTIONS) {
      expect(
        accepts(apiErrorSchema, {
          error: { code: 'search_rejected', request_id: REQUEST_ID, reason },
        }),
      ).toBe(true);
    }
    for (const error of [
      { code: 'search_rejected', request_id: REQUEST_ID },
      { code: 'search_rejected', request_id: REQUEST_ID, reason: 'other' },
      { code: 'limit_reached', request_id: REQUEST_ID, reason: 'too_many_datasets' },
      { code: 'limit_reached', request_id: REQUEST_ID, retry_after_seconds: 60 },
    ]) {
      expect(accepts(apiErrorSchema, { error }), JSON.stringify(error)).toBe(false);
    }
  });

  it('summary_rejected lleva siempre uno de sus motivos (PR 3c)', () => {
    expect(RESEARCH_SUMMARY_REJECTIONS).toEqual([
      'already_summarized',
      'list_invalid',
      'list_mismatch',
      'list_missing',
      'part_missing',
      'summary_mismatch',
    ]);
    for (const reason of RESEARCH_SUMMARY_REJECTIONS) {
      expect(
        accepts(apiErrorSchema, {
          error: { code: 'summary_rejected', request_id: REQUEST_ID, reason },
        }),
      ).toBe(true);
    }
    for (const error of [
      { code: 'summary_rejected', request_id: REQUEST_ID },
      { code: 'summary_rejected', request_id: REQUEST_ID, reason: 'too_many_datasets' },
      { code: 'search_rejected', request_id: REQUEST_ID, reason: 'list_missing' },
    ]) {
      expect(accepts(apiErrorSchema, { error }), JSON.stringify(error)).toBe(false);
    }
  });

  it('backtest_rejected lleva siempre uno de sus motivos (PR 5a de ADR-0024)', () => {
    expect(RESEARCH_BACKTEST_REJECTIONS).toEqual([
      'already_registered',
      'confirmation_not_summarized',
      'execution_mismatch',
      'not_a_finalist',
      'parity_invalid',
      'part_missing',
      'result_invalid',
      'result_mismatch',
      'result_missing',
      'search_not_summarized',
      'series_mismatch',
      'spec_invalid',
      'spec_missing',
      'window_mismatch',
    ]);
    for (const reason of RESEARCH_BACKTEST_REJECTIONS) {
      expect(
        accepts(apiErrorSchema, {
          error: { code: 'backtest_rejected', request_id: REQUEST_ID, reason },
        }),
      ).toBe(true);
    }
    for (const error of [
      { code: 'backtest_rejected', request_id: REQUEST_ID },
      { code: 'backtest_rejected', request_id: REQUEST_ID, reason: 'list_missing' },
      { code: 'summary_rejected', request_id: REQUEST_ID, reason: 'spec_missing' },
    ]) {
      expect(accepts(apiErrorSchema, { error }), JSON.stringify(error)).toBe(false);
    }
  });

  it('el registro de una repetición nombra sus objetos por su hash y devuelve su ventana, su variante y su paridad (PR 5a de ADR-0024)', () => {
    expect(RESEARCH_BACKTEST_VARIANTS).toEqual([
      'cost_scale_1.5',
      'cost_scale_2',
      'latency_0',
      'latency_2000',
    ]);
    expect(RESEARCH_BACKTEST_PARITIES).toEqual(['match', 'mismatch', 'not_compared']);
    const body = {
      search_id: deriveResearchSearchId(spec),
      backtest_id: `sha256:${'d'.repeat(64)}`,
      result_sha256: 'e'.repeat(64),
      parity: 'match',
    };
    expect(researchBacktestSchema.parse(body)).toEqual(body);
    // La de una versión en ticks cita su confirmación (PR 3b2 de ADR-0033).
    const confirmed = { ...body, confirmation_id: `sha256:${'c'.repeat(64)}` };
    expect(researchBacktestSchema.parse(confirmed)).toEqual(confirmed);
    for (const value of [
      { ...body, confirmation_id: 'c'.repeat(64) },
      { ...body, confirmation_id: null },
      { ...body, backtest_id: 'd'.repeat(64) },
      { ...body, result_sha256: `sha256:${'e'.repeat(64)}` },
      { ...body, parity: 'equal' },
      { ...body, spec: {} },
      { search_id: body.search_id, backtest_id: body.backtest_id, parity: 'match' },
    ]) {
      expect(accepts(researchBacktestSchema, value), JSON.stringify(value)).toBe(false);
    }
    const registration = {
      search_id: body.search_id,
      backtest_id: body.backtest_id,
      result_sha256: body.result_sha256,
      window: 'validation',
      variant: 'cost_scale_1.5',
      status: 'completed',
      parity: 'not_compared',
      registered_at_utc: '2026-12-04T12:00:00.000Z',
    };
    expect(researchBacktestRegistrationSchema.parse(registration)).toEqual(registration);
    expect(
      researchBacktestRegistrationSchema.parse({ ...registration, variant: null, window: 'train' }),
    ).toEqual({ ...registration, variant: null, window: 'train' });
    const confirmedRegistration = { ...registration, confirmation_id: confirmed.confirmation_id };
    expect(researchBacktestRegistrationSchema.parse(confirmedRegistration)).toEqual(
      confirmedRegistration,
    );
    for (const value of [
      { ...registration, confirmation_id: null },
      { ...registration, window: 'test' },
      { ...registration, variant: 'cost_scale_3' },
      { ...registration, status: 'interrupted' },
      { ...registration, registered_at_utc: '2026-12-04T12:00:00Z' },
    ]) {
      expect(accepts(researchBacktestRegistrationSchema, value), JSON.stringify(value)).toBe(false);
    }
  });

  it('confirmation_rejected lleva siempre uno de sus motivos (PR 3b1 de ADR-0033)', () => {
    expect(RESEARCH_CONFIRMATION_REJECTIONS).toEqual([
      'already_confirmed',
      'already_summarized',
      'confirmation_mismatch',
      'definition_invalid',
      'definition_missing',
      'finalists_mismatch',
      'list_invalid',
      'list_mismatch',
      'list_missing',
      'not_confirmable',
      'part_missing',
      'search_not_summarized',
      'summary_mismatch',
      'version_mismatch',
    ]);
    for (const reason of RESEARCH_CONFIRMATION_REJECTIONS) {
      expect(
        accepts(apiErrorSchema, {
          error: { code: 'confirmation_rejected', request_id: REQUEST_ID, reason },
        }),
        reason,
      ).toBe(true);
    }
    for (const error of [
      { code: 'confirmation_rejected', request_id: REQUEST_ID },
      { code: 'confirmation_rejected', request_id: REQUEST_ID, reason: 'datasets_not_covered' },
      { code: 'confirmation_rejected', request_id: REQUEST_ID, reason: 'already_registered' },
      { code: 'summary_rejected', request_id: REQUEST_ID, reason: 'version_mismatch' },
    ]) {
      expect(accepts(apiErrorSchema, { error }), JSON.stringify(error)).toBe(false);
    }
  });

  it('el registro de una confirmación es el de una búsqueda con la confirmación, y el de su resumen dice cómo quedaron sus estadísticos (PR 3b1 de ADR-0033)', () => {
    const confirmation = {
      ...registration,
      confirmation_id: `sha256:${'c'.repeat(64)}`,
    };
    expect(researchConfirmationRegistrationSchema.parse(confirmation)).toEqual(confirmation);
    for (const value of [
      { ...confirmation, confirmation_id: 'c'.repeat(64) },
      { ...confirmation, datasets: [...confirmation.datasets].reverse() },
      { ...confirmation, dataset_set_id: `sha256:${'0'.repeat(64)}` },
      registration,
    ]) {
      expect(accepts(researchConfirmationRegistrationSchema, value), JSON.stringify(value)).toBe(
        false,
      );
    }
    const summary = {
      confirmation_id: confirmation.confirmation_id,
      summary_id: `sha256:${'e'.repeat(64)}`,
      summarized_at_utc: '2027-01-05T14:31:00.000Z',
      statistics: 'consistent',
    };
    expect(researchConfirmationSummaryRegistrationSchema.parse(summary)).toEqual(summary);
    expect(
      accepts(researchConfirmationSummaryRegistrationSchema, {
        ...summary,
        statistics: 'inconsistent',
      }),
    ).toBe(true);
    for (const value of [
      { ...summary, statistics: 'pending' },
      { ...summary, summary_id: 'e'.repeat(64) },
      { ...summary, search_id: confirmation.search_id },
      { confirmation_id: summary.confirmation_id, summary_id: summary.summary_id },
    ]) {
      expect(
        accepts(researchConfirmationSummaryRegistrationSchema, value),
        JSON.stringify(value),
      ).toBe(false);
    }
    expect(researchConfirmationParamsSchema.parse({ id: summary.confirmation_id })).toEqual({
      id: summary.confirmation_id,
    });
    expect(accepts(researchConfirmationParamsSchema, { id: 'c'.repeat(64) })).toBe(false);
  });

  it('el registro de un resumen lleva la búsqueda, la identidad del resumen y su hora (PR 3c)', () => {
    const summary = {
      search_id: deriveResearchSearchId(spec),
      summary_id: `sha256:${'e'.repeat(64)}`,
      summarized_at_utc: '2026-11-30T12:00:00.000Z',
    };
    expect(researchSearchSummaryRegistrationSchema.parse(summary)).toEqual(summary);
    for (const value of [
      { ...summary, summary_id: 'e'.repeat(64) },
      { ...summary, summarized_at_utc: '2026-11-30T12:00:00Z' },
      { ...summary, outcome: 'completed' },
      { search_id: summary.search_id, summary_id: summary.summary_id },
    ]) {
      expect(accepts(researchSearchSummaryRegistrationSchema, value), JSON.stringify(value)).toBe(
        false,
      );
    }
  });

  it('el registro lleva los manifiestos del conjunto, en su orden, y la identidad del conjunto', () => {
    expect(researchSearchRegistrationSchema.parse(registration)).toEqual(registration);
    expect(
      accepts(researchSearchRegistrationSchema, {
        ...registration,
        datasets: [...registration.datasets].reverse(),
      }),
    ).toBe(false);
    expect(
      accepts(researchSearchRegistrationSchema, {
        ...registration,
        datasets: registration.datasets.slice(1),
      }),
    ).toBe(false);
    expect(
      accepts(researchSearchRegistrationSchema, {
        ...registration,
        dataset_set_id: `sha256:${'0'.repeat(64)}`,
      }),
    ).toBe(false);
    for (const key of ['/datasets/x.json', 'datasets//x.json', 'datasets/x y.json', '']) {
      expect(
        accepts(researchSearchRegistrationSchema, {
          ...registration,
          datasets: [
            { ...manifest(`sha256:${'1'.repeat(64)}`), manifest_key: key },
            manifest(`sha256:${'2'.repeat(64)}`, 'lotes_horarios'),
          ],
        }),
        key,
      ).toBe(false);
    }
  });

  it('la selección pide unas series con su mercado y su período, y da el conjunto con sus manifiestos, sin búsqueda (PR 1a de ADR-0033 §9)', () => {
    const query = {
      market: { symbol: 'frxXAUUSD', data: 'ticks' },
      period: { from_utc: '2025-12-26T00:00:00.000Z', to_utc: '2026-12-28T00:00:00.000Z' },
      series: [
        {
          symbol: 'frxXAUUSD',
          sequences: [
            'frxXAUUSD',
            'lotes_cotizaciones',
            'lotes_historia_frxxauusd',
            'lotes_horarios',
          ],
        },
      ],
    };
    expect(researchDatasetQuerySchema.parse(query)).toEqual(query);
    const [series] = query.series as [(typeof query.series)[number]];
    for (const [name, value] of [
      [
        'secuencias fuera de orden',
        { ...query, series: [{ ...series, sequences: [...series.sequences].reverse() }] },
      ],
      [
        'secuencia repetida',
        { ...query, series: [{ ...series, sequences: ['frxXAUUSD', 'frxXAUUSD'] }] },
      ],
      ['sin secuencias', { ...query, series: [{ ...series, sequences: [] }] }],
      ['sin series', { ...query, series: [] }],
      ['cuatro series', { ...query, series: [series, series, series, series] }],
      [
        'período vacío',
        { ...query, period: { from_utc: query.period.to_utc, to_utc: query.period.to_utc } },
      ],
      [
        'período al revés',
        { ...query, period: { from_utc: query.period.to_utc, to_utc: query.period.from_utc } },
      ],
      ['R_100 sin velas', { ...query, market: { symbol: 'R_100', data: 'deriv_candles' } }],
      ['plata sin ticks', { ...query, market: { symbol: 'frxXAGUSD', data: 'ticks' } }],
      ['un campo de más', { ...query, schema_version: '1.0.0' }],
      ['un símbolo que no es de buoh', { ...query, series: [{ ...series, symbol: 'XAU' }] }],
      ['una serie de otro mercado', { ...query, series: [{ ...series, symbol: 'frxXAGUSD' }] }],
      [
        'R_100 en velas',
        {
          ...query,
          market: { symbol: 'frxEURUSD', data: 'deriv_candles' },
          series: [
            { symbol: 'R_100', sequences: ['lotes_cotizaciones', 'lotes_horarios', 'lotes_velas'] },
          ],
        },
      ],
      [
        'el oro como control de R_100',
        { ...query, market: { symbol: 'R_100', data: 'ticks' }, series: [series] },
      ],
      [
        'R_100 con el oro en velas',
        {
          ...query,
          market: { symbol: 'frxXAUUSD', data: 'deriv_candles' },
          series: [
            { symbol: 'R_100', sequences: ['lotes_cotizaciones', 'lotes_horarios', 'lotes_velas'] },
          ],
        },
      ],
    ] as const) {
      expect(accepts(researchDatasetQuerySchema, value), name).toBe(false);
    }
    expect(
      accepts(researchDatasetQuerySchema, {
        ...query,
        market: { symbol: 'frxXAUUSD', data: 'deriv_candles' },
      }),
    ).toBe(true);
    // El control de R_100 de una búsqueda del oro en ticks.
    expect(
      accepts(researchDatasetQuerySchema, {
        ...query,
        series: [
          series,
          {
            symbol: 'R_100',
            sequences: ['R_100', 'lotes_cotizaciones', 'lotes_historia_r_100', 'lotes_horarios'],
          },
        ],
      }),
    ).toBe(true);

    const selection = {
      dataset_set_id: registration.dataset_set_id,
      dataset_set: registration.dataset_set,
      datasets: registration.datasets,
    };
    expect(researchDatasetSelectionSchema.parse(selection)).toEqual(selection);
    expect(accepts(researchDatasetSelectionSchema, registration)).toBe(false);
    expect(
      accepts(researchDatasetSelectionSchema, {
        ...selection,
        datasets: [...selection.datasets].reverse(),
      }),
    ).toBe(false);
    expect(
      accepts(researchDatasetSelectionSchema, {
        ...selection,
        dataset_set_id: `sha256:${'0'.repeat(64)}`,
      }),
    ).toBe(false);
  });

  it('cada manifiesto lleva su lugar en dataset_log_ranges, de la secuencia de su serie (PR 4d2)', () => {
    const [first, second] = registration.datasets as [
      ReturnType<typeof manifest>,
      ReturnType<typeof manifest>,
    ];
    for (const edit of [
      { sequence: 'lotes_horarios' },
      { first_segment: 3 },
      { log_number: 0 },
      { first_segment: -1 },
      { last_segment: 1.5 },
      { sequence: 'R 100' },
    ]) {
      expect(
        accepts(researchSearchRegistrationSchema, {
          ...registration,
          datasets: [{ ...first, ...edit }, second],
        }),
        JSON.stringify(edit),
      ).toBe(false);
    }
    for (const field of ['sequence', 'log_number', 'first_segment', 'last_segment']) {
      const rest = Object.fromEntries(Object.entries(first).filter(([key]) => key !== field));
      expect(
        accepts(researchSearchRegistrationSchema, { ...registration, datasets: [rest, second] }),
        field,
      ).toBe(false);
    }
    expect(
      accepts(researchSearchRegistrationSchema, {
        ...registration,
        datasets: [{ ...first, first_segment: 2 }, second],
      }),
    ).toBe(true);
  });

  it('la búsqueda guardada lleva su especificación, cuya identidad es search_id', () => {
    expect(researchSearchSchema.parse({ ...registration, spec })).toEqual({
      ...registration,
      spec,
    });
    expect(accepts(researchSearchSchema, { ...registration, spec: { ...spec, seed: '1' } })).toBe(
      false,
    );
    expect(accepts(researchSearchParamsSchema, { id: registration.search_id })).toBe(true);
    for (const id of [
      'sha256:abc',
      registration.search_id.slice(7),
      `${registration.search_id}0`,
    ]) {
      expect(accepts(researchSearchParamsSchema, { id }), id).toBe(false);
    }
  });

  it('los tramos van por sus logs, sin solaparse, con sus dos instantes o ninguno, y sin ellos en los registros', () => {
    const interval = {
      first_log: 1,
      last_log: 2,
      dataset_count: 3,
      from_utc: '2026-01-01T00:00:00.000Z',
      to_utc: '2026-01-02T00:00:00.000Z',
    };
    const value = {
      sequences: [
        {
          sequence: 'R_100',
          data: 'ticks',
          intervals: [interval, { ...interval, first_log: 4, last_log: 4 }],
        },
        {
          sequence: 'lotes_horarios',
          data: 'records',
          intervals: [{ ...interval, from_utc: null, to_utc: null }],
        },
      ],
    };
    expect(researchDatasetsSchema.parse(value)).toEqual(value);
    const [ticks, records] = value.sequences as [
      (typeof value.sequences)[number],
      (typeof value.sequences)[number],
    ];
    for (const broken of [
      { sequences: [records, ticks] },
      { sequences: [ticks, ticks] },
      { sequences: [{ ...ticks, intervals: [interval, interval] }] },
      { sequences: [{ ...ticks, intervals: [{ ...interval, last_log: 0 }] }] },
      { sequences: [{ ...ticks, intervals: [{ ...interval, to_utc: null }] }] },
      {
        sequences: [{ ...ticks, intervals: [{ ...interval, to_utc: '2025-12-31T00:00:00.000Z' }] }],
      },
      { sequences: [{ ...records, intervals: [interval] }] },
      { sequences: [{ ...ticks, data: 'quotes' }] },
    ]) {
      expect(accepts(researchDatasetsSchema, broken), JSON.stringify(broken)).toBe(false);
    }
  });

  it('la cobertura de la versión 2 suma, de cada secuencia, si su último dataset está en un tramo y cuándo se publicó', () => {
    const interval = {
      first_log: 1,
      last_log: 2,
      dataset_count: 3,
      from_utc: null,
      to_utc: null,
    };
    const records = {
      sequence: 'lotes_horarios',
      data: 'records',
      intervals: [interval],
      last_in_interval: true,
      last_published_at_utc: '2026-01-12T00:30:56.000Z',
    };
    const ticks = {
      sequence: 'R_100',
      data: 'ticks',
      intervals: [],
      last_in_interval: false,
      last_published_at_utc: '2026-01-12T00:00:00.000Z',
    };
    const value = { sequences: [ticks, records] };
    expect(researchDatasetCoverageSchema.parse(value)).toEqual(value);
    // La versión 1 no admite los campos nuevos, y la 2 los exige.
    expect(accepts(researchDatasetsSchema, value)).toBe(false);
    const without = (key: string) =>
      Object.fromEntries(Object.entries(records).filter(([name]) => name !== key));
    const withoutIn = without('last_in_interval');
    const withoutAt = without('last_published_at_utc');
    for (const broken of [
      { sequences: [records, ticks] },
      { sequences: [{ ...ticks, last_in_interval: true }] },
      { sequences: [withoutIn] },
      { sequences: [withoutAt] },
      { sequences: [{ ...records, last_published_at_utc: '2026-01-12T00:30:56Z' }] },
      {
        sequences: [
          {
            ...records,
            intervals: [
              {
                ...interval,
                from_utc: '2026-01-01T00:00:00.000Z',
                to_utc: '2026-01-02T00:00:00.000Z',
              },
            ],
          },
        ],
      },
    ]) {
      expect(accepts(researchDatasetCoverageSchema, broken), JSON.stringify(broken)).toBe(false);
    }
  });
});

describe('el registro de estrategias (ADR-0022 §10)', () => {
  // Las versiones de los vectores de StrategyDefinition, con su identificador calculado fuera de
  // packages/contracts: la congelada y su promoción a shadow.
  const valid = JSON.parse(
    readFileSync(
      new URL('../../../test-vectors/strategy-definition/v1/valid.json', import.meta.url),
      'utf8',
    ),
  ) as readonly { name: string; definition: StrategyDefinition; version_id: string }[];
  const frozen = valid.find((item) => item.name === 'multup-r100-ticks');
  const promoted = valid.find((item) => item.name === 'multup-r100-shadow');
  if (frozen === undefined || promoted === undefined) {
    throw new TypeError('Faltan los vectores de la versión congelada y de su promoción.');
  }
  const event = (id: number, state: string, actor: string, at: string) => ({
    event_id: `01934f3a-7b2c-7d4e-8f60-${id.toString(16).padStart(12, '0')}`,
    state,
    actor,
    reason: 'synthetic_reason',
    recorded_at_utc: at,
    audit_event_id: `01934f3a-7b2c-7d4e-8f61-${id.toString(16).padStart(12, '0')}`,
  });
  const drafted = event(1, 'draft', 'research_engine', '2026-11-29T10:00:00.000Z');
  const reviewed = event(2, 'reviewed', 'system', '2026-11-29T11:00:00.000Z');
  const active = event(3, 'active', 'account', '2026-11-29T12:00:00.000Z');
  const entry = (item: typeof frozen, state: ReturnType<typeof event>, demonstration = false) => ({
    version_id: item.version_id,
    registered_at_utc: '2026-11-29T10:00:00.000Z',
    definition: item.definition,
    state,
    demonstration,
  });

  it('StrategyLifecycleEvent: los cinco estados, los tres autores y un motivo en minúsculas', () => {
    expect(strategyLifecycleEventSchema.safeParse(drafted).success).toBe(true);
    for (const bad of [
      { ...drafted, state: 'shadow' },
      { ...drafted, actor: 'operator' },
      { ...drafted, reason: 'Frozen' },
      { ...drafted, reason: 'a'.repeat(65) },
      { ...drafted, text: 'un texto' },
      { ...drafted, audit_event_id: undefined },
    ]) {
      expect(strategyLifecycleEventSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('StrategyVersions: cada versión con su identidad, un estado de su modo y si es de demostración, sin repetirse', () => {
    const ok = {
      versions: [entry(promoted, active), entry(frozen, reviewed)],
      truncated: false,
    };
    expect(strategyVersionsSchema.parse(ok)).toEqual(ok);
    // Una de demostración y la de shadow que sale de ella (ADR-0025 §11).
    const demonstration = {
      versions: [entry(promoted, active, true), entry(frozen, reviewed, true)],
      truncated: false,
    };
    expect(strategyVersionsSchema.parse(demonstration)).toEqual(demonstration);
    expect(strategyVersionsSchema.safeParse({ versions: [], truncated: true }).success).toBe(true);
    const withoutMark: Partial<ReturnType<typeof entry>> = entry(frozen, reviewed);
    delete withoutMark.demonstration;
    for (const versions of [
      // Sin la marca, o con otra cosa que un booleano.
      [withoutMark],
      [{ ...entry(frozen, reviewed), demonstration: null }],
      [{ ...entry(frozen, reviewed), demonstration: 'true' }],
      [{ ...entry(frozen, reviewed), version_id: promoted.version_id }],
      [entry(frozen, active)],
      [entry(promoted, reviewed)],
      [entry(frozen, drafted), entry(frozen, reviewed)],
      Array.from({ length: STRATEGY_VERSIONS_MAX + 1 }, () => entry(frozen, drafted)),
    ]) {
      expect(strategyVersionsSchema.safeParse({ versions, truncated: false }).success).toBe(false);
    }
  });

  it('StrategyVersion: sus eventos, de 1 al tope, del más nuevo al más viejo y de su modo', () => {
    const base = {
      version_id: frozen.version_id,
      registered_at_utc: '2026-11-29T10:00:00.000Z',
      definition: frozen.definition,
      truncated: false,
    };
    expect(
      strategyVersionSchema.safeParse({ ...base, lifecycle: [reviewed, drafted] }).success,
    ).toBe(true);
    for (const lifecycle of [
      [],
      [drafted, reviewed],
      [active],
      Array.from({ length: STRATEGY_LIFECYCLE_EVENTS_MAX + 1 }, () => drafted),
    ]) {
      expect(strategyVersionSchema.safeParse({ ...base, lifecycle }).success).toBe(false);
    }
    expect(strategyVersionParamsSchema.safeParse({ id: frozen.version_id }).success).toBe(true);
    expect(strategyVersionParamsSchema.safeParse({ id: frozen.version_id.slice(7) }).success).toBe(
      false,
    );
  });

  // Una definición con la forma mal no tiene identidad: su JCS no admite un sustituto UTF-16 suelto
  // (RFC 8785), así que las reglas de la versión solo corren con la forma correcta.
  it('StrategyVersions y StrategyVersion rechazan sin lanzar una definición con la forma mal', () => {
    const definition = { ...frozen.definition, description: 'a\uD800b' };
    const versions = [{ ...entry(frozen, reviewed), definition }];
    const detail = {
      version_id: frozen.version_id,
      registered_at_utc: '2026-11-29T10:00:00.000Z',
      definition,
      lifecycle: [reviewed, drafted],
      truncated: false,
    };
    const list = strategyVersionsSchema.safeParse({ versions, truncated: false });
    const one = strategyVersionSchema.safeParse(detail);
    for (const parsed of [list, one]) {
      expect(parsed.success).toBe(false);
      expect((parsed.error?.issues ?? []).map((issue) => issue.code)).toEqual(['invalid_format']);
    }
  });
});

describe('el Laboratorio del motor (PR 6a de ADR-0023 §14)', () => {
  // Los SHA-256 de los JCS de los ejemplos se calcularon fuera de packages/contracts, con Python
  // (`hashlib` y `json.dumps` con `sort_keys` y sin espacios), como los de research.test.ts.
  const fixtures = researchFixtures as {
    spec: ResearchSearchSpec;
    status: unknown;
    note: unknown;
    report: unknown;
    summary: { search_id: string };
    search_id: string;
  };
  const STATUS_SHA256 = 'ba2ee57f5d64eb40f8d4a0bb68c032e79059d35b69e0c8af14cff20ca1160c8e';
  const NOTE_SHA256 = '075bd5ec5161b409d0712651fe1699b3dec8da3130ba4da0b6db2c55e2417064';
  const REPORT_SHA256 = '5b4a8a47970859ce1714e9abcd6dbfd1726cb2ac7533e0336d9c371b45c03c91';
  const SUMMARY_ID = 'sha256:afd5a43d4e6adee5ac4592861ac84edfa7ae7dafc256ae3fe158ff4a058279f1';
  const READ = '2026-11-24T12:30:00.000Z';

  it('LaboratoryEngine: la nota o el estado de cada hora con su nombre, uno ilegible o ninguno', () => {
    const latest = {
      source: 'status',
      object_sha256: STATUS_SHA256,
      stored_at_utc: '2026-11-24T12:00:01.000Z',
      status: fixtures.status,
    };
    const engine = {
      read_at_utc: READ,
      latest,
      too_many_objects: false,
      future_notes: false,
      datasets: null,
    };
    expect(accepts(laboratoryEngineSchema, engine)).toBe(true);
    expect(
      accepts(laboratoryEngineSchema, { ...engine, latest: { ...latest, status: null } }),
    ).toBe(true);
    expect(accepts(laboratoryEngineSchema, { ...engine, latest: null })).toBe(true);
    expect(
      accepts(laboratoryEngineSchema, { ...engine, latest: null, too_many_objects: true }),
    ).toBe(true);
    expect(accepts(laboratoryEngineSchema, { ...engine, future_notes: true })).toBe(true);
    // La nota, con la carpeta de su hora.
    const note = {
      source: 'note',
      hour: '2026-11-24T12',
      object_sha256: NOTE_SHA256,
      stored_at_utc: '2026-11-24T12:00:01.000Z',
      note: fixtures.note,
    };
    expect(accepts(laboratoryEngineSchema, { ...engine, latest: note })).toBe(true);
    expect(accepts(laboratoryEngineSchema, { ...engine, latest: { ...note, note: null } })).toBe(
      true,
    );
    // Cada fuente con su documento: un estado no es una nota, ni al revés.
    expect(
      accepts(laboratoryEngineSchema, {
        ...engine,
        latest: { ...note, object_sha256: STATUS_SHA256, note: fixtures.status },
      }),
    ).toBe(false);
    expect(
      accepts(laboratoryEngineSchema, {
        ...engine,
        latest: { ...latest, object_sha256: NOTE_SHA256, status: fixtures.note },
      }),
    ).toBe(false);
    expect(
      accepts(laboratoryEngineSchema, { ...engine, latest: { ...latest, hour: '2026-11-24T12' } }),
    ).toBe(false);
    // La carpeta es una hora UTC que existe.
    for (const hour of ['2026-11-24T24', '2026-02-30T12', '2026-11-24', '2026-11-24T12:00']) {
      expect(accepts(laboratoryEngineSchema, { ...engine, latest: { ...note, hour } }), hour).toBe(
        false,
      );
    }
    // El nombre es el SHA-256 del JCS del documento.
    for (const item of [latest, note]) {
      expect(
        accepts(laboratoryEngineSchema, {
          ...engine,
          latest: { ...item, object_sha256: 'a'.repeat(64) },
        }),
      ).toBe(false);
    }
    // Con too_many_objects no hay último documento; uno que no cumple su contrato no entra.
    expect(accepts(laboratoryEngineSchema, { ...engine, too_many_objects: true })).toBe(false);
    const status = structuredClone(fixtures.status) as { disk: { used_bytes: number } };
    status.disk.used_bytes = 10 ** 12;
    expect(accepts(laboratoryEngineSchema, { ...engine, latest: { ...latest, status } })).toBe(
      false,
    );
    const badNote = structuredClone(fixtures.note) as { disk: { used_bytes: number } };
    badNote.disk.used_bytes = 10 ** 12;
    expect(accepts(laboratoryEngineSchema, { ...engine, latest: { ...note, note: badNote } })).toBe(
      false,
    );
    expect(accepts(laboratoryEngineSchema, { ...engine, extra: 1 })).toBe(false);
    const withoutFuture: Partial<typeof engine> = { ...engine };
    delete withoutFuture.future_notes;
    expect(accepts(laboratoryEngineSchema, withoutFuture)).toBe(false);
  });

  it('LaboratoryEngine: los datos del motor, por secuencia, con lo publicado y sus tramos verificados (PR 2b de ADR-0027)', () => {
    const tramo = (
      first_log: number,
      last_log: number,
      dataset_count: number,
      from_utc: string | null,
      to_utc: string | null,
    ) => ({ first_log, last_log, dataset_count, from_utc, to_utc });
    const FROM = '2025-11-01T00:00:00.000Z';
    const TO = '2026-11-01T00:06:08.000Z';
    const history = {
      sequence: 'lotes_historia_r_100',
      data: 'ticks',
      dataset_count: 4,
      from_utc: FROM,
      to_utc: TO,
      intervals: [
        tramo(1, 1, 2, FROM, '2026-05-25T00:00:00.000Z'),
        tramo(2, 3, 1, '2026-06-01T00:00:00.000Z', TO),
      ],
    };
    const records = {
      sequence: 'lotes_horarios',
      data: 'records',
      dataset_count: 1,
      from_utc: null,
      to_utc: null,
      intervals: [tramo(1, 1, 1, null, null)],
    };
    const empty = {
      sequence: 'lotes_velas',
      data: 'candles',
      dataset_count: 0,
      from_utc: null,
      to_utc: null,
      intervals: [],
    };
    const withDatasets = (sequences: unknown[]) => ({
      read_at_utc: READ,
      latest: null,
      too_many_objects: false,
      future_notes: false,
      datasets: { read_at_utc: READ, sequences },
    });
    const withIntervals = (intervals: unknown[]) => withDatasets([{ ...history, intervals }]);
    expect(accepts(laboratoryEngineSchema, withDatasets([history, records, empty]))).toBe(true);
    expect(accepts(laboratoryEngineSchema, withDatasets([]))).toBe(true);
    // Sin tramos verificados; uno sin instantes en una secuencia que los tiene; todo verificado.
    for (const intervals of [[], [tramo(1, 1, 1, null, null)], [tramo(1, 3, 4, FROM, TO)]]) {
      expect(accepts(laboratoryEngineSchema, withIntervals(intervals))).toBe(true);
    }
    const rejected: unknown[][] = [
      // Por su nombre, sin repetir.
      [records, history],
      [history, history],
      // Los instantes, los dos o ninguno, en orden; sin ellos en los registros o sin datasets.
      [{ ...history, to_utc: null, intervals: [] }],
      [{ ...history, to_utc: '2025-10-31T00:00:00.000Z', intervals: [] }],
      [{ ...records, from_utc: FROM, to_utc: TO }],
      [{ ...empty, from_utc: FROM, to_utc: TO }],
      // Lo verificado no pasa de lo publicado, y cada tramo cae dentro de la secuencia.
      [{ ...history, intervals: [tramo(1, 3, 5, FROM, TO)] }],
      [{ ...empty, intervals: [tramo(1, 1, 1, null, null)] }],
      [{ ...history, intervals: [tramo(1, 1, 1, FROM, '2026-11-02T00:00:00.000Z')] }],
      [{ ...history, intervals: [tramo(1, 1, 1, '2025-10-31T00:00:00.000Z', TO)] }],
      [{ ...records, intervals: [tramo(1, 1, 1, FROM, TO)] }],
      [{ ...history, from_utc: null, to_utc: null }],
      // Los tramos, por sus logs y sin solaparse, con sus instantes los dos o ninguno y en orden.
      [{ ...history, intervals: [...history.intervals].reverse() }],
      [{ ...history, intervals: [tramo(1, 2, 1, FROM, FROM), tramo(2, 3, 1, TO, TO)] }],
      [{ ...history, intervals: [tramo(2, 1, 1, FROM, TO)] }],
      [{ ...history, intervals: [tramo(1, 1, 1, FROM, null)] }],
      [{ ...history, intervals: [tramo(1, 1, 1, TO, FROM)] }],
      // Formas.
      [{ ...history, data: 'velas' }],
      [{ ...history, sequence: 'lotes historia' }],
      [{ ...history, dataset_count: -1 }],
      [{ ...history, extra: 1 }],
      [{ ...history, intervals: [{ ...tramo(1, 1, 1, null, null), extra: 1 }] }],
      [{ ...history, intervals: [tramo(1, 1, 0, null, null)] }],
      [{ ...history, intervals: [tramo(0, 1, 1, null, null)] }],
      Array.from({ length: LABORATORY_DATASETS_SEQUENCES_MAX + 1 }, (_, index) => ({
        ...empty,
        sequence: `s${String(index).padStart(3, '0')}`,
      })),
    ];
    for (const sequences of rejected) {
      expect(
        accepts(laboratoryEngineSchema, withDatasets(sequences)),
        JSON.stringify(sequences),
      ).toBe(false);
    }
    const engine = withDatasets([history]);
    expect(accepts(laboratoryEngineSchema, { ...engine, datasets: { sequences: [history] } })).toBe(
      false,
    );
    const withoutDatasets: Partial<typeof engine> = { ...engine };
    delete withoutDatasets.datasets;
    expect(accepts(laboratoryEngineSchema, withoutDatasets)).toBe(false);
  });

  it('LaboratorySearches: de la más nueva a la más vieja, cada una una vez, con su resumen o sin él', () => {
    const entry = (id: string, at: string, summarized: boolean) => ({
      search_id: `sha256:${id.repeat(64)}`,
      registered_at_utc: at,
      market: fixtures.spec.market,
      windows: fixtures.spec.windows,
      summary: summarized
        ? {
            summary_id: SUMMARY_ID,
            summarized_at_utc: '2026-11-25T00:00:00.000Z',
            outcome: 'completed',
            finalists: 3,
          }
        : null,
    });
    const newer = entry('1', '2026-11-24T00:00:00.000Z', true);
    const older = entry('2', '2026-11-23T00:00:00.000Z', false);
    expect(accepts(laboratorySearchesSchema, { searches: [newer, older], truncated: false })).toBe(
      true,
    );
    expect(accepts(laboratorySearchesSchema, { searches: [], truncated: false })).toBe(true);
    expect(accepts(laboratorySearchesSchema, { searches: [older, newer], truncated: false })).toBe(
      false,
    );
    expect(accepts(laboratorySearchesSchema, { searches: [newer, newer], truncated: false })).toBe(
      false,
    );
    expect(
      accepts(laboratorySearchesSchema, {
        searches: Array.from({ length: LABORATORY_SEARCHES_MAX + 1 }, () =>
          entry('0', '2026-11-24T00:00:00.000Z', false),
        ).map((item, index) => ({
          ...item,
          search_id: `sha256:${index.toString(16).padStart(64, '0')}`,
        })),
        truncated: true,
      }),
    ).toBe(false);
    expect(
      accepts(laboratorySearchesSchema, {
        searches: [{ ...newer, summary: { ...newer.summary, outcome: 'failed' } }],
        truncated: false,
      }),
    ).toBe(false);
  });

  it('LaboratorySearch: su especificación por su identidad y su resumen por la suya', () => {
    const search = {
      search_id: fixtures.search_id,
      registered_at_utc: '2026-11-23T00:00:00.000Z',
      spec: fixtures.spec,
      summary: {
        summary_id: SUMMARY_ID,
        summarized_at_utc: '2026-11-25T00:00:00.000Z',
        summary: fixtures.summary,
      },
    };
    expect(accepts(laboratorySearchSchema, search)).toBe(true);
    expect(accepts(laboratorySearchSchema, { ...search, summary: null })).toBe(true);
    expect(
      accepts(laboratorySearchSchema, { ...search, search_id: `sha256:${'0'.repeat(64)}` }),
    ).toBe(false);
    expect(
      accepts(laboratorySearchSchema, {
        ...search,
        summary: { ...search.summary, summary_id: `sha256:${'0'.repeat(64)}` },
      }),
    ).toBe(false);
    expect(
      accepts(laboratorySearchSchema, {
        ...search,
        summary: {
          ...search.summary,
          summary: { ...fixtures.summary, search_id: `sha256:${'0'.repeat(64)}` },
        },
      }),
    ).toBe(false);
    expect(accepts(laboratorySearchParamsSchema, { id: fixtures.search_id })).toBe(true);
    expect(accepts(laboratorySearchParamsSchema, { id: 'a'.repeat(64) })).toBe(false);
  });

  it('LaboratoryReports y LaboratoryReport: los nombres del más nuevo al más viejo, y un informe por el suyo', () => {
    const item = (name: string, at: string) => ({
      object_sha256: name.repeat(64),
      stored_at_utc: at,
    });
    const reports = {
      reports: [item('b', '2026-11-30T00:00:05.000Z'), item('a', '2026-11-23T00:00:05.000Z')],
      truncated: false,
      too_many_objects: false,
    };
    expect(accepts(laboratoryReportsSchema, reports)).toBe(true);
    expect(
      accepts(laboratoryReportsSchema, { ...reports, reports: [...reports.reports].reverse() }),
    ).toBe(false);
    expect(
      accepts(laboratoryReportsSchema, {
        ...reports,
        reports: [item('a', '2026-11-30T00:00:05.000Z'), item('a', '2026-11-23T00:00:05.000Z')],
      }),
    ).toBe(false);
    expect(accepts(laboratoryReportsSchema, { ...reports, too_many_objects: true })).toBe(false);
    expect(
      accepts(laboratoryReportsSchema, { reports: [], truncated: false, too_many_objects: true }),
    ).toBe(true);
    expect(LABORATORY_REPORTS_MAX).toBe(104);

    const report = { object_sha256: REPORT_SHA256, report: fixtures.report };
    expect(accepts(laboratoryReportSchema, report)).toBe(true);
    expect(accepts(laboratoryReportSchema, { ...report, report: null })).toBe(true);
    expect(accepts(laboratoryReportSchema, { ...report, object_sha256: 'c'.repeat(64) })).toBe(
      false,
    );
    expect(accepts(laboratoryReportParamsSchema, { id: REPORT_SHA256 })).toBe(true);
    expect(accepts(laboratoryReportParamsSchema, { id: `sha256:${REPORT_SHA256}` })).toBe(false);
  });
});

describe('la confirmación en ticks en el Laboratorio (PR 3d2 de ADR-0033 §9)', () => {
  const confirmationFixtures = JSON.parse(
    readFileSync(
      new URL('./fixtures/research-confirmation-contracts.json', import.meta.url),
      'utf8',
    ),
  ) as { spec: { search_id: string }; summary: { confirmation_id: string } };
  const spec = confirmationFixtures.spec;
  const SEARCH = spec.search_id;
  const CONFIRMATION = deriveResearchConfirmationId(spec as never);
  const summary = { ...confirmationFixtures.summary, confirmation_id: CONFIRMATION };
  const body = {
    search_id: SEARCH,
    confirmation: {
      confirmation_id: CONFIRMATION,
      registered_at_utc: '2026-12-29T01:00:00.000Z',
      spec,
      summary: {
        summary_id: `sha256:${researchDocumentSha256(summary)}`,
        summarized_at_utc: '2026-12-29T12:00:00.000Z',
        statistics: 'consistent',
        summary,
      },
    },
  };
  const withConfirmation = (change: (copy: typeof body) => void) => {
    const copy = structuredClone(body);
    change(copy);
    return copy;
  };

  it('LaboratorySearchConfirmation: la de la búsqueda, por su identidad, con su resumen por la suya, o null', () => {
    expect(accepts(laboratorySearchConfirmationSchema, body)).toBe(true);
    expect(
      accepts(laboratorySearchConfirmationSchema, { search_id: SEARCH, confirmation: null }),
    ).toBe(true);
    const unsummarized = { ...body, confirmation: { ...body.confirmation, summary: null } };
    expect(accepts(laboratorySearchConfirmationSchema, unsummarized)).toBe(true);
    for (const broken of [
      { ...body, search_id: `sha256:${'6'.repeat(64)}` },
      withConfirmation((copy) => {
        copy.confirmation.confirmation_id = `sha256:${'6'.repeat(64)}`;
      }),
      withConfirmation((copy) => {
        copy.confirmation.summary.summary_id = `sha256:${'6'.repeat(64)}`;
      }),
      withConfirmation((copy) => {
        copy.confirmation.summary.summary.confirmation_id = `sha256:${'6'.repeat(64)}`;
      }),
      withConfirmation((copy) => {
        copy.confirmation.summary.statistics = 'unknown';
      }),
    ]) {
      expect(accepts(laboratorySearchConfirmationSchema, broken)).toBe(false);
    }
  });

  it('LaboratoryConfirmationBacktests: las de la confirmación, y sin confirmación, vacía', () => {
    const entry = {
      backtest_id: `sha256:${'1'.repeat(64)}`,
      search_id: SEARCH,
      confirmation_id: CONFIRMATION,
      strategy_version_id: `sha256:${'2'.repeat(64)}`,
      window: 'train',
      variant: null,
      status: 'completed',
      error_code: null,
      parity: 'match',
      result_sha256: 'a'.repeat(64),
      registered_at_utc: '2026-12-30T10:00:00.000Z',
    };
    const page = (backtests: readonly unknown[], confirmation: string | null = CONFIRMATION) => ({
      search_id: SEARCH,
      confirmation_id: confirmation,
      page: 1,
      page_count: 1,
      backtest_count: backtests.length,
      backtests,
    });
    expect(accepts(laboratoryConfirmationBacktestsSchema, page([entry]))).toBe(true);
    expect(accepts(laboratoryConfirmationBacktestsSchema, page([], null))).toBe(true);
    expect(accepts(laboratoryConfirmationBacktestsSchema, page([entry], null))).toBe(false);
    expect(
      accepts(laboratoryConfirmationBacktestsSchema, page([{ ...entry, confirmation_id: null }])),
    ).toBe(false);
    expect(
      accepts(
        laboratoryConfirmationBacktestsSchema,
        page([{ ...entry, confirmation_id: `sha256:${'6'.repeat(64)}` }]),
      ),
    ).toBe(false);
    // En la página de la búsqueda no van las de su confirmación.
    const searchPage = {
      search_id: SEARCH,
      page: 1,
      page_count: 1,
      backtest_count: 1,
      backtests: [entry],
    };
    expect(accepts(laboratorySearchBacktestsSchema, searchPage)).toBe(false);
    expect(
      accepts(laboratorySearchBacktestsSchema, {
        ...searchPage,
        backtests: [{ ...entry, confirmation_id: null }],
      }),
    ).toBe(true);
  });
});

describe('los backtests del Laboratorio (PR 6a de ADR-0024 §12)', () => {
  // Los SHA-256 de los JCS del BacktestSpec y de los dos resultados del ejemplo se calcularon fuera de
  // packages/contracts, con Python (`hashlib` y `json.dumps` con `sort_keys` y sin espacios).
  const backtestFixtures = JSON.parse(
    readFileSync(new URL('./fixtures/backtest-contracts.json', import.meta.url), 'utf8'),
  ) as { spec: { strategy_version_id: string }; result: unknown; failed: unknown };
  const BACKTEST_ID = 'sha256:19bf111b6df1e98eccd4746ee46e23d67a66af01b14edf38f221642e518c1b55';
  const RESULT_SHA256 = '08c6c8184500aca90a204dec2edb0f005a7b126902cffca27e438b50848efb9e';
  const FAILED_ID = 'sha256:c035e3c09b03c2778474337b47a260858b21d388c4fe98937dcc629bb280a454';
  const FAILED_SHA256 = '72a0aa93d42404801afed3f9faff77691ebce8a67f40cc58ef0e7a8e9cd5552e';
  const entry = {
    backtest_id: BACKTEST_ID,
    search_id: `sha256:${'5'.repeat(64)}`,
    confirmation_id: null,
    strategy_version_id: backtestFixtures.spec.strategy_version_id,
    window: 'validation',
    variant: null,
    status: 'completed',
    error_code: null,
    parity: 'match',
    result_sha256: RESULT_SHA256,
    registered_at_utc: '2026-12-05T10:00:00.000Z',
  };
  const failedEntry = {
    ...entry,
    backtest_id: FAILED_ID,
    status: 'failed',
    error_code: 'interrupted',
    parity: 'not_compared',
    result_sha256: FAILED_SHA256,
    registered_at_utc: '2026-12-05T09:00:00.000Z',
  };

  it('LaboratorySearchBacktests: una página de 10, de la más nueva a la más vieja, cada una una vez y de su búsqueda, con las reglas de su tabla', () => {
    const SEARCH = entry.search_id;
    const page = (
      backtests: readonly unknown[],
      { number = 1, count = backtests.length }: { number?: number; count?: number } = {},
    ) => ({
      search_id: SEARCH,
      page: number,
      page_count: laboratoryBacktestsPageCount(count),
      backtest_count: count,
      backtests,
    });
    const many = (length: number, from = 0) =>
      Array.from({ length }, (_, index) => ({
        ...entry,
        backtest_id: `sha256:${(from + index).toString(16).padStart(64, '0')}`,
        registered_at_utc: new Date(
          Date.UTC(2026, 11, 5, 10) - (from + index) * 1000,
        ).toISOString(),
      }));
    expect(LABORATORY_BACKTESTS_PAGE_SIZE).toBe(10);
    expect(accepts(laboratorySearchBacktestsSchema, page([entry, failedEntry]))).toBe(true);
    // Sin repeticiones, una página vacía de una; una después de la última, vacía con sus totales.
    expect(accepts(laboratorySearchBacktestsSchema, page([]))).toBe(true);
    expect(laboratoryBacktestsPageCount(0)).toBe(1);
    expect(accepts(laboratorySearchBacktestsSchema, page([], { number: 2, count: 0 }))).toBe(true);
    expect(accepts(laboratorySearchBacktestsSchema, page([], { number: 4, count: 30 }))).toBe(true);
    expect(accepts(laboratorySearchBacktestsSchema, page([], { number: 3, count: 30 }))).toBe(
      false,
    );
    // 10 justas son una página llena; 20, dos; 21, tres, con una en la última.
    expect(laboratoryBacktestsPageCount(10)).toBe(1);
    expect(laboratoryBacktestsPageCount(11)).toBe(2);
    expect(accepts(laboratorySearchBacktestsSchema, page(many(10)))).toBe(true);
    expect(accepts(laboratorySearchBacktestsSchema, page([], { number: 2, count: 10 }))).toBe(true);
    expect(laboratoryBacktestsPageCount(20)).toBe(2);
    expect(laboratoryBacktestsPageCount(21)).toBe(3);
    expect(accepts(laboratorySearchBacktestsSchema, page(many(10), { number: 2, count: 20 }))).toBe(
      true,
    );
    expect(accepts(laboratorySearchBacktestsSchema, page(many(1), { number: 3, count: 21 }))).toBe(
      true,
    );
    expect(accepts(laboratorySearchBacktestsSchema, page(many(9), { number: 1, count: 21 }))).toBe(
      false,
    );
    expect(accepts(laboratorySearchBacktestsSchema, page(many(2), { number: 3, count: 21 }))).toBe(
      false,
    );
    expect(accepts(laboratorySearchBacktestsSchema, page(many(11), { count: 11 }))).toBe(false);
    expect(
      accepts(laboratorySearchBacktestsSchema, {
        ...page(many(10), { count: 20 }),
        page_count: 3,
      }),
    ).toBe(false);
    expect(
      accepts(
        laboratorySearchBacktestsSchema,
        page([], { number: LABORATORY_BACKTESTS_PAGE_MAX + 1 }),
      ),
    ).toBe(false);
    // El orden, también a igual hora por la identidad; cada una una vez y de su búsqueda.
    expect(accepts(laboratorySearchBacktestsSchema, page([failedEntry, entry]))).toBe(false);
    expect(accepts(laboratorySearchBacktestsSchema, page([entry, entry]))).toBe(false);
    const [high, low] = many(2).map((item) => ({
      ...item,
      registered_at_utc: entry.registered_at_utc,
    }));
    expect(accepts(laboratorySearchBacktestsSchema, page([low, high]))).toBe(true);
    expect(accepts(laboratorySearchBacktestsSchema, page([high, low]))).toBe(false);
    expect(
      accepts(
        laboratorySearchBacktestsSchema,
        page([{ ...entry, search_id: `sha256:${'6'.repeat(64)}` }]),
      ),
    ).toBe(false);
    // Una variante es de la validación, sin paridad comparada.
    const variant = { ...entry, variant: 'latency_2000', parity: 'not_compared' };
    expect(accepts(laboratorySearchBacktestsSchema, page([variant]))).toBe(true);
    for (const broken of [
      { ...entry, error_code: 'timeout' },
      { ...failedEntry, error_code: null },
      { ...failedEntry, error_code: 'job_invalid' },
      { ...failedEntry, parity: 'match' },
      { ...entry, parity: 'not_compared' },
      { ...variant, parity: 'match' },
      { ...variant, window: 'train' },
      { ...entry, result_sha256: `sha256:${RESULT_SHA256}` },
      { ...entry, result_logical_sha256: RESULT_SHA256 },
    ]) {
      expect(accepts(laboratorySearchBacktestsSchema, page([broken])), JSON.stringify(broken)).toBe(
        false,
      );
    }
  });

  it('la consulta de las repeticiones: la página, desde 1 y con cinco cifras como mucho', () => {
    for (const good of ['1', '9', '10', '99999']) {
      expect(accepts(laboratorySearchBacktestsQuerySchema, { page: good }), good).toBe(true);
    }
    for (const bad of ['0', '01', '-1', '1.5', '', '100000', ' 1']) {
      expect(accepts(laboratorySearchBacktestsQuerySchema, { page: bad }), bad).toBe(false);
    }
    expect(accepts(laboratorySearchBacktestsQuerySchema, {})).toBe(false);
    expect(accepts(laboratorySearchBacktestsQuerySchema, { page: '1', size: '20' })).toBe(false);
  });

  it('LaboratoryBacktest: el BacktestSpec y el resultado son del backtest, o null', () => {
    const detail = {
      backtest: entry,
      spec: backtestFixtures.spec,
      result: backtestFixtures.result,
    };
    expect(accepts(laboratoryBacktestSchema, detail)).toBe(true);
    expect(accepts(laboratoryBacktestSchema, { ...detail, spec: null, result: null })).toBe(true);
    expect(
      accepts(laboratoryBacktestSchema, {
        backtest: failedEntry,
        spec: null,
        result: backtestFixtures.failed,
      }),
    ).toBe(true);
    for (const broken of [
      // La identidad del BacktestSpec y su versión de estrategia.
      { ...detail, backtest: { ...entry, backtest_id: FAILED_ID } },
      {
        ...detail,
        backtest: { ...entry, strategy_version_id: `sha256:${'2'.repeat(64)}` },
      },
      // El nombre del resultado, su backtest y su estado.
      { ...detail, backtest: { ...entry, result_sha256: FAILED_SHA256 } },
      { ...detail, spec: null, backtest: { ...entry, backtest_id: FAILED_ID } },
      {
        backtest: { ...failedEntry, error_code: 'timeout' },
        spec: null,
        result: backtestFixtures.failed,
      },
      { ...detail, extra: 1 },
    ]) {
      expect(accepts(laboratoryBacktestSchema, broken)).toBe(false);
    }
    expect(accepts(laboratoryBacktestParamsSchema, { id: BACKTEST_ID })).toBe(true);
    expect(accepts(laboratoryBacktestParamsSchema, { id: RESULT_SHA256 })).toBe(false);
  });
});

describe('las 5 finalistas de cada búsqueda (ADR-0027 §6; PR 5b de su §9)', () => {
  const backtests = JSON.parse(
    readFileSync(new URL('./fixtures/backtest-contracts.json', import.meta.url), 'utf8'),
  ) as { spec: BacktestSpec; result: BacktestResult };
  const job = JSON.parse(
    readFileSync(
      new URL('./fixtures/research-backtest-job-contracts.json', import.meta.url),
      'utf8',
    ),
  ) as { job: { backtests: { definition: StrategyDefinition }[] } };
  const missing = (): never => {
    throw new Error('Faltan los ejemplos.');
  };
  const base = job.job.backtests[0]?.definition ?? missing();
  const metrics = backtests.result.metrics ?? missing();
  const SEARCH_ID = `sha256:${'5'.repeat(64)}`;
  const percent = (cents: number) => {
    const micro = Math.abs(cents) * 1000;
    return `${cents < 0 ? '-' : ''}${String(Math.floor(micro / 1_000_000))}.${String(micro % 1_000_000).padStart(6, '0')}`;
  };

  /** Una finalista que entra, con su definición, su BacktestSpec y un resultado de `trades`. */
  function finalist(n: number, drawdown = '1.000000', net = 450, trades = 40) {
    const definition = { ...base, description: `Finalista ${String(n)}` } as StrategyDefinition;
    const version = `sha256:${sha256Hex(canonicalJson(definition))}`;
    const spec = { ...backtests.spec, strategy_version_id: version };
    const backtestId = deriveBacktestId(spec);
    const result = backtestResultSchema.parse({
      ...backtests.result,
      backtest_id: backtestId,
      parts: backtests.result.parts.map((part) =>
        part.part_class === 'positions' ? { ...part, row_count: trades } : part,
      ),
      metrics: {
        ...metrics,
        trade_count: trades,
        trades_by_close_cause: [
          { cause: 'expiry', count: trades - 1 },
          { cause: 'stop_loss', count: 1 },
        ],
        net_result_cents: net,
        net_result_percent: percent(net),
        wins: {
          ...metrics.wins,
          sum_cents: net + 500,
          mean_cents: net + 500,
          median_cents: net + 500,
          largest_cents: net + 500,
        },
        max_drawdown: { ...metrics.max_drawdown, percent: drawdown },
      },
    });
    return {
      candidate_number: n,
      backtest: {
        backtest_id: backtestId,
        search_id: SEARCH_ID,
        confirmation_id: null,
        strategy_version_id: version,
        window: 'validation',
        variant: null,
        status: 'completed',
        error_code: null,
        parity: 'match',
        result_sha256: researchDocumentSha256(result),
        registered_at_utc: '2026-12-05T10:00:00.000Z',
      },
      result,
      spec,
      definition,
    };
  }
  const none = { not_registered: 0, failed: 0, mismatch: 0, unreadable: 0, few_trades: 0 };
  const response = (shown: readonly unknown[], extra: Record<string, unknown> = {}) => ({
    search_id: SEARCH_ID,
    finalists: shown.length,
    eligible: shown.length,
    excluded: none,
    shown,
    ...extra,
  });

  it('compareLaboratoryFinalists: la menor peor caída, el mayor resultado y el menor número', () => {
    const at = (
      candidate_number: number,
      max_drawdown_percent: string,
      net_result_cents: number,
    ) => ({
      candidate_number,
      max_drawdown_percent,
      net_result_cents,
    });
    // Vectores escritos desde ADR-0027 §6, «El orden»: el decimal se compara como número.
    expect(compareLaboratoryFinalists(at(9, '2.000000', 0), at(1, '10.000000', 9000))).toBeLessThan(
      0,
    );
    expect(compareLaboratoryFinalists(at(9, '0.000001', 0), at(1, '0.000002', 0))).toBeLessThan(0);
    expect(compareLaboratoryFinalists(at(9, '0.500000', 200), at(1, '0.500000', 100))).toBeLessThan(
      0,
    );
    expect(
      compareLaboratoryFinalists(at(9, '0.500000', -100), at(1, '0.500000', -200)),
    ).toBeLessThan(0);
    expect(compareLaboratoryFinalists(at(1, '0.500000', 200), at(9, '0.500000', 200))).toBeLessThan(
      0,
    );
    expect(compareLaboratoryFinalists(at(1, '0.500000', 200), at(1, '0.500000', 200))).toBe(0);
    expect(LABORATORY_FINALISTS_SHOWN).toBe(5);
    expect(LABORATORY_FINALISTS_MIN_TRADES).toBe(30);
  });

  it('LaboratorySearchFinalists: las que entran, en su orden, con sus cuentas', () => {
    const items = [
      finalist(11, '0.250000', -400),
      finalist(6, '0.500000', 200),
      finalist(9, '0.500000', 200),
      finalist(4, '0.500000', 100),
      finalist(1, '1.500000'),
    ];
    expect(accepts(laboratorySearchFinalistsSchema, response(items))).toBe(true);
    expect(
      accepts(
        laboratorySearchFinalistsSchema,
        response(items, {
          finalists: 12,
          eligible: 7,
          excluded: { not_registered: 1, failed: 1, mismatch: 1, unreadable: 1, few_trades: 1 },
        }),
      ),
    ).toBe(true);
    const first = items[0];
    if (first === undefined) {
      throw new Error('Sin finalistas.');
    }
    expect(
      accepts(
        laboratorySearchFinalistsSchema,
        response([{ ...first, spec: null, definition: null }]),
      ),
    ).toBe(true);
    expect(accepts(laboratorySearchFinalistsSchema, response([]))).toBe(true);
    // Dos finalistas con la misma definición, que admite el resumen, comparten su repetición.
    expect(
      accepts(
        laboratorySearchFinalistsSchema,
        response([first, { ...first, candidate_number: 12 }]),
      ),
    ).toBe(true);
    expect(
      accepts(laboratorySearchFinalistsSchema, response([finalist(1, '1.000000', 450, 30)])),
    ).toBe(true);
    const other = finalist(2);
    for (const [name, broken] of [
      ['fuera de orden', response([items[1], items[0]])],
      ['repetida', response([first, first])],
      ['más de 5', response([...items, finalist(20, '9.000000')])],
      ['las cuentas no suman', response(items, { finalists: 6 })],
      ['muestra menos de las que entran', response(items.slice(0, 4), { eligible: 5 })],
      ['29 operaciones', response([finalist(1, '1.000000', 450, 29)])],
      [
        'de otra búsqueda',
        response([
          { ...first, backtest: { ...first.backtest, search_id: `sha256:${'6'.repeat(64)}` } },
        ]),
      ],
      [
        'de su confirmación en ticks',
        response([
          {
            ...first,
            backtest: { ...first.backtest, confirmation_id: `sha256:${'6'.repeat(64)}` },
          },
        ]),
      ],
      [
        'con una variante',
        response([
          {
            ...first,
            backtest: { ...first.backtest, variant: 'latency_0', parity: 'not_compared' },
          },
        ]),
      ],
      [
        'que no coincide',
        response([{ ...first, backtest: { ...first.backtest, parity: 'mismatch' } }]),
      ],
      [
        'de entrenamiento',
        response([{ ...first, backtest: { ...first.backtest, window: 'train' } }]),
      ],
      ['otro resultado', response([{ ...first, result: other.result }])],
      ['otro BacktestSpec', response([{ ...first, spec: other.spec }])],
      ['otra definición', response([{ ...first, definition: other.definition }])],
      ['un campo de más', response(items, { extra: 1 })],
    ] as const) {
      expect(accepts(laboratorySearchFinalistsSchema, broken), name).toBe(false);
    }
    expect(accepts(laboratorySearchFinalistsParamsSchema, { id: SEARCH_ID })).toBe(true);
    expect(accepts(laboratorySearchFinalistsParamsSchema, { id: '5'.repeat(64) })).toBe(false);
  });
});
