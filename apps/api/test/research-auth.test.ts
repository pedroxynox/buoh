import { auditEventSchema, type AuditEvent } from '@buoh/contracts';
import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';

import { createRateLimiter } from '../src/accounts/limits.js';
import { ApiRequestError } from '../src/errors.js';
import { createResearchRejectionBuffer } from '../src/research/rejections.js';
import { createResearchService, type ResearchServiceDeps } from '../src/research/service.js';
import { researchTokenDigest } from '../src/research/token.js';
import { useDeterminismGuards } from './support.js';

// La credencial del motor en cada petición (ADR-0023 §5), sin PostgreSQL: un pool que da la fila
// de un token y anota las entradas de auditoría. Los rechazos se agrupan por motivo y credencial en
// ventanas de 5 minutos, como login_failures.
useDeterminismGuards();

const KEY = Buffer.alloc(32, 3);
const TOKEN = 'buoh_motor_AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
const REVOKED = 'buoh_motor_HyAhIiMkJSYnKCkqKywtLi8wMTIzNDU2Nzg5Ojs8PT4';
const UNKNOWN = 'buoh_motor_QEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFlaW1xdXl8';
const ACCOUNT = '01900000-0000-7000-8000-000000000001';
const CREDENTIAL = '01900000-0000-7000-8000-000000000002';
const REVOKED_CREDENTIAL = '01900000-0000-7000-8000-000000000003';
const VPS = '192.0.2.10';
const START = Date.parse('2026-11-29T12:00:00.000Z');
const digestHex = (token: string) => researchTokenDigest(KEY, token)?.toString('hex') ?? '';

function setup(
  options: {
    readonly addresses?: readonly string[] | null;
    readonly environment?: ResearchServiceDeps['environment'];
  } = {},
) {
  const credentials = new Map<
    string,
    { credential_id: string; account_id: string; revoked: boolean }
  >([
    [digestHex(TOKEN), { credential_id: CREDENTIAL, account_id: ACCOUNT, revoked: false }],
    [digestHex(REVOKED), { credential_id: REVOKED_CREDENTIAL, account_id: ACCOUNT, revoked: true }],
  ]);
  const audit: AuditEvent[] = [];
  const pool = {
    query: (text: string, values: unknown[]) => {
      if (text.includes('FROM buoh_api.research_credentials c') && text.includes('token_hmac')) {
        const row = credentials.get((values[0] as Buffer).toString('hex'));
        return Promise.resolve({ rows: row === undefined ? [] : [row] });
      }
      if (text.includes('INSERT INTO buoh_api.audit_events')) {
        audit.push(auditEventSchema.parse(JSON.parse(values[4] as string)));
        return Promise.resolve({ rows: [] });
      }
      return Promise.reject(new Error(`Consulta inesperada: ${text}`));
    },
  } as unknown as Pool;
  let now = START;
  let id = 0x100;
  const research = createResearchService({
    pool,
    reader: null,
    environment: options.environment ?? 'production',
    keys: { tokenKey: KEY },
    addresses: options.addresses === undefined ? [VPS, '2001:db8::10'] : options.addresses,
    clock: () => now,
    randomBytes: () => {
      throw new Error('Sin azar en esta prueba.');
    },
    newId: () => `01900000-0000-7000-8000-${(id++).toString(16).padStart(12, '0')}`,
    limiter: createRateLimiter(),
    rejections: createResearchRejectionBuffer(),
    objects: null,
  });
  const advance = (ms: number) => {
    now += ms;
  };
  const attempt = async (authorization: string | undefined, address = VPS) => {
    try {
      return await research.authenticate({ authorization, address });
    } catch (error) {
      if (error instanceof ApiRequestError) {
        return error.failure;
      }
      throw error;
    }
  };
  return { research, audit, advance, attempt };
}

const UNAUTHENTICATED = { status: 401, code: 'unauthenticated' };

describe('la credencial del motor en cada petición', () => {
  it('un token vigente desde el VPS da su cuenta y su credencial, sin entrada de auditoría', async () => {
    const { attempt, audit } = setup();
    expect(await attempt(`Bearer ${TOKEN}`)).toEqual({
      accountId: ACCOUNT,
      credentialId: CREDENTIAL,
    });
    // La IPv6 de la lista, también escrita de otra forma.
    expect(await attempt(`Bearer ${TOKEN}`, '2001:0db8:0:0:0:0:0:10')).toEqual({
      accountId: ACCOUNT,
      credentialId: CREDENTIAL,
    });
    expect(audit).toEqual([]);
  });

  it('sin token, con uno que no existe, anulado o desde otra dirección, unauthenticated sin decir por qué', async () => {
    const { attempt } = setup();
    for (const [authorization, address] of [
      [undefined, VPS],
      ['Basic x', VPS],
      [`Bearer ${UNKNOWN}`, VPS],
      [`Bearer ${REVOKED}`, VPS],
      [`Bearer ${TOKEN}`, '192.0.2.11'],
      [`Bearer ${TOKEN}`, '2001:db8::11'],
    ] as const) {
      expect(await attempt(authorization, address), `${String(authorization)} ${address}`).toEqual(
        UNAUTHENTICATED,
      );
    }
  });

  it('sin BUOH_API_MOTOR_IPS, en production ningún token vale; fuera de production, desde cualquier dirección', async () => {
    expect(await setup({ addresses: null }).attempt(`Bearer ${TOKEN}`)).toEqual(UNAUTHENTICATED);
    expect(
      await setup({ addresses: null, environment: 'development' }).attempt(
        `Bearer ${TOKEN}`,
        '198.51.100.7',
      ),
    ).toEqual({ accountId: ACCOUNT, credentialId: CREDENTIAL });
  });

  it('cada token que no existe cuenta en el límite por dirección; en él, rate_limited también con el bueno', async () => {
    const { attempt, audit, research } = setup();
    for (let index = 0; index < 10; index += 1) {
      expect(await attempt(`Bearer ${UNKNOWN}`)).toEqual(UNAUTHENTICATED);
    }
    expect(await attempt(`Bearer ${UNKNOWN}`)).toEqual({
      status: 429,
      code: 'rate_limited',
      retryAfterSeconds: 900,
    });
    expect(await attempt(`Bearer ${TOKEN}`)).toMatchObject({ status: 429, code: 'rate_limited' });
    // En el límite, un token que no existe sigue siendo unknown_credential, sin cuenta, y el bueno,
    // rate_limited de su credencial.
    await research.flushPendingRejections();
    expect(
      audit.map((event) => [
        event.reason,
        event.account_id,
        'failure_count' in event ? event.failure_count : null,
      ]),
    ).toEqual([
      ['unknown_credential', null, 11],
      ['rate_limited', ACCOUNT, 1],
    ]);
    // Otra dirección no cuenta: un token anulado no suma fallos por dirección.
    const other = setup();
    for (let index = 0; index < 12; index += 1) {
      expect(await other.attempt(`Bearer ${REVOKED}`)).toEqual(UNAUTHENTICATED);
    }
    expect(await other.attempt(`Bearer ${TOKEN}`)).toMatchObject({ accountId: ACCOUNT });
  });

  it('como mucho 60 peticiones por minuto de cada credencial', async () => {
    const { attempt, advance } = setup();
    for (let index = 0; index < 60; index += 1) {
      expect(await attempt(`Bearer ${TOKEN}`)).toMatchObject({ accountId: ACCOUNT });
    }
    advance(20_000);
    expect(await attempt(`Bearer ${TOKEN}`)).toEqual({
      status: 429,
      code: 'rate_limited',
      retryAfterSeconds: 40,
    });
    advance(40_000);
    expect(await attempt(`Bearer ${TOKEN}`)).toMatchObject({ accountId: ACCOUNT });
  });

  it('los rechazos quedan en research_requests_rejected, por motivo y credencial, cada 5 minutos', async () => {
    const { attempt, advance, audit, research } = setup();
    await attempt(`Bearer ${UNKNOWN}`);
    await attempt(undefined);
    await attempt(`Bearer ${REVOKED}`);
    await attempt(`Bearer ${TOKEN}`, '192.0.2.99');
    await attempt(`Bearer ${TOKEN}`, '192.0.2.98');
    expect(audit).toEqual([]);
    advance(5 * 60_000);
    // Una petición buena escribe las ventanas que ya cerraron.
    await attempt(`Bearer ${TOKEN}`);
    const window = '2026-11-29T12:00:00.000Z';
    const occurred = '2026-11-29T12:05:00.000Z';
    const base = {
      schema_version: '1.1.0',
      occurred_at_utc: occurred,
      actor: 'anonymous',
      action: 'research_requests_rejected',
      request_id: null,
      window_started_at_utc: window,
    };
    expect(
      audit.map((event) =>
        Object.fromEntries(Object.entries(event).filter(([key]) => key !== 'audit_event_id')),
      ),
    ).toEqual([
      { ...base, account_id: null, reason: 'unknown_credential', objects: [], failure_count: 2 },
      {
        ...base,
        account_id: ACCOUNT,
        reason: 'revoked_credential',
        objects: [
          { kind: 'account', id: ACCOUNT },
          { kind: 'research_credential', id: REVOKED_CREDENTIAL },
        ],
        failure_count: 1,
      },
      {
        ...base,
        account_id: ACCOUNT,
        reason: 'address_not_allowed',
        objects: [
          { kind: 'account', id: ACCOUNT },
          { kind: 'research_credential', id: CREDENTIAL },
        ],
        failure_count: 2,
      },
    ]);
    await attempt(`Bearer ${REVOKED}`);
    await research.flushPendingRejections();
    expect(audit.at(-1)).toMatchObject({
      reason: 'revoked_credential',
      failure_count: 1,
      window_started_at_utc: occurred,
    });
  });

  it('el límite por minuto y el de la dirección quedan como rate_limited de su credencial', async () => {
    const { attempt, research, audit } = setup();
    for (let index = 0; index < 61; index += 1) {
      await attempt(`Bearer ${TOKEN}`);
    }
    await research.flushPendingRejections();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      account_id: ACCOUNT,
      reason: 'rate_limited',
      failure_count: 1,
    });
  });
});
