import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

import { Ajv2020 } from 'ajv/dist/2020.js';
import type { FormatsPlugin } from 'ajv-formats';
import { describe, expect, it } from 'vitest';

import * as publicContracts from '../src/index.js';
import {
  AUDIT_ACTIONS,
  AUDIT_EVENT_SCHEMA_VERSIONS,
  auditActorSchema,
  auditEventSchema,
  auditObjectKindSchema,
} from '../src/index.js';

// `AuditEvent` (ADR-0019 §5 y §6; contratos de dominio, «AuditEvent»): la entrada de la auditoría
// de la API, con su autor, su hora UTC, su acción, su motivo, sus objetos y su petición. La 1.1.0
// suma las del motor de investigación (ADR-0023 §5), y la 1.2.0, el registro de las repeticiones de
// sus finalistas (ADR-0024 §10).

const require = createRequire(import.meta.url);
const addFormats = require('ajv-formats') as FormatsPlugin;

const ACCOUNT = '01900000-0000-7000-8000-000000000001';
const OTHER_ACCOUNT = '01900000-0000-7000-8000-000000000002';
const CREDENTIAL = '01900000-0000-7000-8000-000000000003';
const LINK = '01900000-0000-7000-8000-000000000004';
const SESSION_A = '01900000-0000-7000-8000-000000000005';
const SESSION_B = '01900000-0000-7000-8000-000000000006';
const RESEARCH_CREDENTIAL = '01900000-0000-7000-8000-000000000007';
const OLD_RESEARCH_CREDENTIAL = '01900000-0000-7000-8000-000000000008';
const SEARCH = `sha256:${'a'.repeat(64)}`;
const DATASET_SET = `sha256:${'b'.repeat(64)}`;
const SUMMARY = `sha256:${'c'.repeat(64)}`;
const BACKTEST = `sha256:${'d'.repeat(64)}`;
const RESULT = `sha256:${'e'.repeat(64)}`;
const STRATEGY_VERSION = `sha256:${'f'.repeat(64)}`;
const EVENT = '01900000-0000-7000-8000-0000000000aa';
const REQUEST = '00000000-0000-4000-8000-000000000001';
const AT = '2026-11-03T10:00:00.000Z';

type Entry = Record<string, unknown>;

/** Una entrada de cada acción, válida, con las claves en orden alfabético. */
const ENTRIES: Readonly<Record<(typeof AUDIT_ACTIONS)[number], Entry>> = {
  account_enrolled: {
    account_id: ACCOUNT,
    action: 'account_enrolled',
    actor: 'anonymous',
    audit_event_id: EVENT,
    objects: [
      { id: ACCOUNT, kind: 'account' },
      { id: CREDENTIAL, kind: 'credential' },
      { id: LINK, kind: 'link' },
    ],
    occurred_at_utc: AT,
    reason: 'enrollment_link',
    request_id: REQUEST,
    schema_version: '1.0.0',
  },
  credential_disabled: {
    account_id: ACCOUNT,
    action: 'credential_disabled',
    actor: 'system',
    audit_event_id: EVENT,
    objects: [{ id: CREDENTIAL, kind: 'credential' }],
    occurred_at_utc: AT,
    reason: 'failure_limit',
    request_id: REQUEST,
    schema_version: '1.0.0',
  },
  credential_reset: {
    account_id: ACCOUNT,
    action: 'credential_reset',
    actor: 'anonymous',
    audit_event_id: EVENT,
    objects: [
      { id: CREDENTIAL, kind: 'credential' },
      { id: LINK, kind: 'link' },
    ],
    occurred_at_utc: AT,
    reason: 'reset_link',
    request_id: REQUEST,
    schema_version: '1.0.0',
  },
  link_created: {
    account_id: ACCOUNT,
    action: 'link_created',
    actor: 'operator',
    audit_event_id: EVENT,
    objects: [{ id: LINK, kind: 'link' }],
    occurred_at_utc: AT,
    reason: 'enrollment',
    request_id: null,
    schema_version: '1.0.0',
  },
  link_used: {
    account_id: ACCOUNT,
    action: 'link_used',
    actor: 'anonymous',
    audit_event_id: EVENT,
    objects: [{ id: LINK, kind: 'link' }],
    occurred_at_utc: AT,
    reason: 'reset',
    request_id: REQUEST,
    schema_version: '1.0.0',
  },
  login_failed: {
    account_id: ACCOUNT,
    action: 'login_failed',
    actor: 'anonymous',
    audit_event_id: EVENT,
    objects: [{ id: CREDENTIAL, kind: 'credential' }],
    occurred_at_utc: AT,
    reason: 'invalid_credentials',
    request_id: REQUEST,
    schema_version: '1.0.0',
  },
  login_failures: {
    account_id: null,
    action: 'login_failures',
    actor: 'anonymous',
    audit_event_id: EVENT,
    failure_count: 37,
    objects: [],
    occurred_at_utc: AT,
    reason: 'unknown_username',
    request_id: null,
    schema_version: '1.0.0',
    window_started_at_utc: '2026-11-03T09:55:00.000Z',
  },
  research_backtest_registered: {
    account_id: ACCOUNT,
    action: 'research_backtest_registered',
    actor: 'research_engine',
    audit_event_id: EVENT,
    objects: [
      { id: ACCOUNT, kind: 'account' },
      { id: BACKTEST, kind: 'research_backtest' },
      { id: RESULT, kind: 'research_backtest_result' },
      { id: SEARCH, kind: 'research_search' },
      { id: STRATEGY_VERSION, kind: 'strategy_version' },
    ],
    occurred_at_utc: AT,
    reason: 'completed',
    request_id: REQUEST,
    schema_version: '1.2.0',
  },
  research_credential_created: {
    account_id: ACCOUNT,
    action: 'research_credential_created',
    actor: 'operator',
    audit_event_id: EVENT,
    objects: [
      { id: ACCOUNT, kind: 'account' },
      { id: RESEARCH_CREDENTIAL, kind: 'research_credential' },
    ],
    occurred_at_utc: AT,
    reason: 'created',
    request_id: null,
    schema_version: '1.1.0',
  },
  research_credential_revoked: {
    account_id: ACCOUNT,
    action: 'research_credential_revoked',
    actor: 'operator',
    audit_event_id: EVENT,
    objects: [
      { id: ACCOUNT, kind: 'account' },
      { id: RESEARCH_CREDENTIAL, kind: 'research_credential' },
    ],
    occurred_at_utc: AT,
    reason: 'revoked',
    request_id: null,
    schema_version: '1.1.0',
  },
  research_requests_rejected: {
    account_id: null,
    action: 'research_requests_rejected',
    actor: 'anonymous',
    audit_event_id: EVENT,
    failure_count: 3,
    objects: [],
    occurred_at_utc: AT,
    reason: 'unknown_credential',
    request_id: null,
    schema_version: '1.1.0',
    window_started_at_utc: '2026-11-03T09:55:00.000Z',
  },
  research_search_registered: {
    account_id: ACCOUNT,
    action: 'research_search_registered',
    actor: 'research_engine',
    audit_event_id: EVENT,
    objects: [
      { id: ACCOUNT, kind: 'account' },
      { id: DATASET_SET, kind: 'research_dataset_set' },
      { id: SEARCH, kind: 'research_search' },
    ],
    occurred_at_utc: AT,
    reason: 'registered',
    request_id: REQUEST,
    schema_version: '1.1.0',
  },
  research_search_summarized: {
    account_id: ACCOUNT,
    action: 'research_search_summarized',
    actor: 'research_engine',
    audit_event_id: EVENT,
    objects: [
      { id: ACCOUNT, kind: 'account' },
      { id: SEARCH, kind: 'research_search' },
      { id: SUMMARY, kind: 'research_search_summary' },
    ],
    occurred_at_utc: AT,
    reason: 'interrupted',
    request_id: REQUEST,
    schema_version: '1.1.0',
  },
  session_closed: {
    account_id: ACCOUNT,
    action: 'session_closed',
    actor: 'account',
    audit_event_id: EVENT,
    objects: [{ id: SESSION_A, kind: 'session' }],
    occurred_at_utc: AT,
    reason: 'logout',
    request_id: REQUEST,
    schema_version: '1.0.0',
  },
  session_started: {
    account_id: ACCOUNT,
    action: 'session_started',
    actor: 'account',
    audit_event_id: EVENT,
    objects: [
      { id: CREDENTIAL, kind: 'credential' },
      { id: SESSION_A, kind: 'session' },
    ],
    occurred_at_utc: AT,
    reason: 'password_and_totp',
    request_id: REQUEST,
    schema_version: '1.0.0',
  },
  sessions_closed: {
    account_id: ACCOUNT,
    action: 'sessions_closed',
    actor: 'operator',
    audit_event_id: EVENT,
    objects: [
      { id: SESSION_A, kind: 'session' },
      { id: SESSION_B, kind: 'session' },
    ],
    occurred_at_utc: AT,
    reason: 'operator_command',
    request_id: null,
    schema_version: '1.0.0',
  },
};

function entry(action: (typeof AUDIT_ACTIONS)[number], changes: Entry = {}): Entry {
  return { ...ENTRIES[action], ...changes };
}

const accepts = (value: unknown): boolean => auditEventSchema.safeParse(value).success;

/** Los caminos de las incidencias con que se rechaza `value`. */
function rejectedPaths(value: unknown): string[] {
  const result = auditEventSchema.safeParse(value);
  expect(result.success).toBe(false);
  return result.success ? [] : result.error.issues.map((issue) => issue.path.join('.'));
}

describe('AuditEvent', () => {
  it('cierra la lista de acciones, sus autores, las clases de objetos y las versiones', () => {
    expect(AUDIT_ACTIONS).toEqual([
      'account_enrolled',
      'credential_disabled',
      'credential_reset',
      'link_created',
      'link_used',
      'login_failed',
      'login_failures',
      'research_backtest_registered',
      'research_credential_created',
      'research_credential_revoked',
      'research_requests_rejected',
      'research_search_registered',
      'research_search_summarized',
      'session_closed',
      'session_started',
      'sessions_closed',
    ]);
    expect(auditActorSchema.options).toEqual([
      'account',
      'operator',
      'system',
      'anonymous',
      'research_engine',
    ]);
    expect(auditObjectKindSchema.options).toEqual([
      'account',
      'credential',
      'link',
      'research_credential',
      'session',
      'research_backtest',
      'research_backtest_result',
      'research_dataset_set',
      'research_search',
      'research_search_summary',
      'strategy_version',
    ]);
    expect(AUDIT_EVENT_SCHEMA_VERSIONS).toEqual(['1.0.0', '1.1.0', '1.2.0']);
    expect(Object.keys(ENTRIES).sort()).toEqual([...AUDIT_ACTIONS]);
  });

  it.each(AUDIT_ACTIONS)('acepta una entrada %s y la devuelve igual', (action) => {
    expect(auditEventSchema.parse(ENTRIES[action])).toEqual(ENTRIES[action]);
  });

  it('no tiene ningún campo para un secreto, una dirección, el navegador o el nombre escrito', () => {
    const allowed = new Set([
      'account_id',
      'action',
      'actor',
      'audit_event_id',
      'failure_count',
      'objects',
      'occurred_at_utc',
      'reason',
      'request_id',
      'schema_version',
      'window_started_at_utc',
    ]);
    for (const action of AUDIT_ACTIONS) {
      expect(
        Object.keys(ENTRIES[action]).every((key) => allowed.has(key)),
        action,
      ).toBe(true);
      for (const field of ['username', 'ip_address', 'user_agent', 'password', 'token', 'extra']) {
        expect(accepts(entry(action, { [field]: 'x' })), `${action} ${field}`).toBe(false);
      }
      expect(accepts(entry(action, { objects: [{ id: LINK, kind: 'link', token: 'x' }] }))).toBe(
        false,
      );
    }
  });

  it('rechaza una acción, un autor, un motivo o una clase de objeto que no son suyos', () => {
    expect(accepts(entry('session_started', { action: 'session_renewed' }))).toBe(false);
    expect(accepts(entry('session_started', { actor: 'anonymous' }))).toBe(false);
    expect(accepts(entry('link_created', { actor: 'account' }))).toBe(false);
    expect(accepts(entry('credential_disabled', { actor: 'operator' }))).toBe(false);
    expect(accepts(entry('login_failed', { reason: 'unknown_username' }))).toBe(false);
    expect(accepts(entry('session_closed', { reason: 'expired' }))).toBe(false);
    expect(accepts(entry('login_failed', { objects: [{ id: LINK, kind: 'username' }] }))).toBe(
      false,
    );
    expect(accepts(entry('session_started', { schema_version: '1.1.0' }))).toBe(true);
    expect(accepts(entry('session_started', { schema_version: '1.2.0' }))).toBe(true);
    expect(accepts(entry('session_started', { schema_version: '1.3.0' }))).toBe(false);
    expect(accepts(entry('session_started', { audit_event_id: REQUEST }))).toBe(false);
    expect(accepts(entry('session_started', { occurred_at_utc: '2026-11-03T10:00:00Z' }))).toBe(
      false,
    );
  });

  it('solo una entrada de intentos agrupados puede no ser de ninguna cuenta', () => {
    // Lo rechaza la forma de cada acción, antes que la regla de los objetos sin cuenta.
    const grouped = ['login_failures', 'research_requests_rejected'];
    for (const action of AUDIT_ACTIONS.filter((name) => !grouped.includes(name))) {
      expect(rejectedPaths(entry(action, { account_id: null })), action).toEqual(['account_id']);
    }
    expect(accepts(ENTRIES.login_failures)).toBe(true);
  });

  it('lleva la petición que la causó, salvo con la orden cuenta y en los intentos agrupados', () => {
    for (const action of [
      'account_enrolled',
      'credential_disabled',
      'credential_reset',
      'link_used',
      'login_failed',
      'session_closed',
      'session_started',
    ] as const) {
      expect(accepts(entry(action, { request_id: null })), action).toBe(false);
      expect(accepts(entry(action, { request_id: 'no-es-un-uuid' })), action).toBe(false);
    }
    expect(accepts(entry('link_created', { request_id: REQUEST }))).toBe(false);
    expect(accepts(entry('login_failures', { request_id: REQUEST }))).toBe(false);
    expect(rejectedPaths(entry('sessions_closed', { request_id: REQUEST }))).toEqual([
      'request_id',
    ]);
    const byAccount = { actor: 'account', reason: 'other_sessions' };
    expect(accepts(entry('sessions_closed', { ...byAccount, request_id: REQUEST }))).toBe(true);
    expect(rejectedPaths(entry('sessions_closed', { ...byAccount }))).toEqual(['request_id']);
  });

  it('pide los objetos únicos, en orden por clase e id, y al menos uno salvo en los agrupados', () => {
    const started = ENTRIES.session_started;
    const objects = started['objects'] as Entry[];
    expect(rejectedPaths({ ...started, objects: [...objects].reverse() })).toEqual(['objects']);
    expect(rejectedPaths({ ...started, objects: [objects[0], objects[0]] })).toEqual(['objects']);
    expect(rejectedPaths(entry('session_closed', { objects: [] }))).toEqual(['objects']);
    expect(accepts(entry('login_failures', { objects: [] }))).toBe(true);
  });

  it('solo nombra la cuenta de su account_id, para que ninguna cuenta vea otra', () => {
    expect(
      rejectedPaths(
        entry('account_enrolled', {
          objects: [
            { id: OTHER_ACCOUNT, kind: 'account' },
            { id: CREDENTIAL, kind: 'credential' },
          ],
        }),
      ),
    ).toEqual(['objects']);
    expect(
      rejectedPaths(
        entry('login_failures', {
          account_id: ACCOUNT,
          objects: [{ id: OTHER_ACCOUNT, kind: 'account' }],
          reason: 'rate_limited',
        }),
      ),
    ).toEqual(['objects']);
  });

  it('una entrada sin cuenta no nombra ningún objeto, con cualquier motivo, porque ninguna cuenta la ve', () => {
    const ids = {
      account: ACCOUNT,
      credential: CREDENTIAL,
      link: LINK,
      research_backtest: BACKTEST,
      research_backtest_result: RESULT,
      research_credential: RESEARCH_CREDENTIAL,
      research_dataset_set: DATASET_SET,
      research_search: SEARCH,
      research_search_summary: SUMMARY,
      session: SESSION_A,
      strategy_version: STRATEGY_VERSION,
    };
    for (const reason of ['unknown_username', 'rate_limited']) {
      for (const kind of auditObjectKindSchema.options) {
        expect(
          [
            ...new Set(
              rejectedPaths(
                entry('login_failures', {
                  objects: [{ id: ids[kind], kind }],
                  reason,
                  schema_version: '1.2.0',
                }),
              ),
            ),
          ],
          `${reason} ${kind}`,
        ).toEqual(['objects']);
      }
    }
    // Con su cuenta, los agrupados sí pueden nombrar su credencial.
    for (const reason of ['disabled_credential', 'rate_limited']) {
      const objects = [{ id: CREDENTIAL, kind: 'credential' }];
      expect(
        accepts(entry('login_failures', { account_id: ACCOUNT, objects, reason })),
        reason,
      ).toBe(true);
    }
  });

  it('en los cierres de sesión, cada motivo con su autor', () => {
    expect(accepts(entry('session_closed', { actor: 'system', reason: 'session_limit' }))).toBe(
      true,
    );
    expect(rejectedPaths(entry('session_closed', { actor: 'system' }))).toEqual(['actor']);
    expect(rejectedPaths(entry('session_closed', { reason: 'session_limit' }))).toEqual(['actor']);
    expect(
      accepts(
        entry('sessions_closed', {
          actor: 'system',
          reason: 'credential_reset',
          request_id: REQUEST,
        }),
      ),
    ).toBe(true);
    expect(
      rejectedPaths(
        entry('sessions_closed', {
          actor: 'account',
          reason: 'credential_reset',
          request_id: REQUEST,
        }),
      ),
    ).toEqual(['actor']);
    expect(rejectedPaths(entry('sessions_closed', { reason: 'other_sessions' }))).toEqual([
      'actor',
    ]);
  });

  it('agrupa los intentos con su número y su ventana, sin cuenta para un nombre que no existe', () => {
    const grouped = (changes: Entry) => entry('login_failures', changes);
    expect(accepts(grouped({ account_id: ACCOUNT, reason: 'disabled_credential' }))).toBe(true);
    expect(accepts(grouped({ account_id: ACCOUNT, reason: 'rate_limited' }))).toBe(true);
    expect(accepts(grouped({ reason: 'rate_limited' }))).toBe(true);
    expect(rejectedPaths(grouped({ account_id: ACCOUNT }))).toEqual(['account_id']);
    expect(rejectedPaths(grouped({ objects: [{ id: CREDENTIAL, kind: 'credential' }] }))).toEqual([
      'objects',
    ]);
    expect(rejectedPaths(grouped({ reason: 'disabled_credential' }))).toEqual(['account_id']);
    expect(rejectedPaths(grouped({ window_started_at_utc: '2026-11-03T10:00:00.001Z' }))).toEqual([
      'window_started_at_utc',
    ]);
    expect(accepts(grouped({ window_started_at_utc: AT }))).toBe(true);
    for (const failure_count of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(accepts(grouped({ failure_count })), String(failure_count)).toBe(false);
    }
    expect(accepts({ ...ENTRIES.login_failed, failure_count: 1 })).toBe(false);
  });

  it('lo del motor de investigación solo existe desde la 1.1.0, y lo de F2.7, en la 1.2.0', () => {
    for (const action of AUDIT_ACTIONS.filter((name) => name.startsWith('research_'))) {
      const paths = rejectedPaths(entry(action, { schema_version: '1.0.0' }));
      expect([...new Set(paths)], action).toEqual(['schema_version']);
      if (action !== 'research_backtest_registered') {
        expect(accepts(entry(action, { schema_version: '1.2.0' })), action).toBe(true);
      }
    }
    expect(
      rejectedPaths(entry('research_backtest_registered', { schema_version: '1.1.0' })),
    ).toEqual(['schema_version']);
    // Una clase de la 1.2.0 tampoco cabe en una acción del motor de la 1.1.0.
    const summarized = ENTRIES.research_search_summarized['objects'] as Entry[];
    expect(
      rejectedPaths(
        entry('research_search_summarized', {
          objects: [...summarized, { id: STRATEGY_VERSION, kind: 'strategy_version' }],
        }),
      ),
    ).toEqual(['schema_version', 'objects']);
    // Un objeto del motor tampoco cabe en una entrada 1.0.0 de otra acción.
    const objects = [
      { id: CREDENTIAL, kind: 'credential' },
      { id: RESEARCH_CREDENTIAL, kind: 'research_credential' },
    ];
    expect(rejectedPaths(entry('login_failed', { objects }))).toEqual([
      'schema_version',
      'objects',
    ]);
    // Ni en una 1.1.0: sus clases solo van en sus acciones.
    expect(rejectedPaths(entry('login_failed', { objects, schema_version: '1.1.0' }))).toEqual([
      'objects',
    ]);
    // La versión de la estrategia, tampoco, mientras no la nombre otra acción.
    const version = [
      { id: CREDENTIAL, kind: 'credential' },
      { id: STRATEGY_VERSION, kind: 'strategy_version' },
    ];
    expect(
      rejectedPaths(entry('login_failed', { objects: version, schema_version: '1.2.0' })),
    ).toEqual(['objects']);
  });

  it('cada acción del motor nombra la cuenta y exactamente sus objetos', () => {
    const credentials = [
      { id: ACCOUNT, kind: 'account' },
      { id: RESEARCH_CREDENTIAL, kind: 'research_credential' },
      { id: OLD_RESEARCH_CREDENTIAL, kind: 'research_credential' },
    ];
    expect(
      accepts(entry('research_credential_created', { objects: credentials, reason: 'replaced' })),
    ).toBe(true);
    expect(rejectedPaths(entry('research_credential_created', { objects: credentials }))).toEqual([
      'objects',
    ]);
    expect(rejectedPaths(entry('research_credential_created', { reason: 'replaced' }))).toEqual([
      'objects',
    ]);
    expect(
      rejectedPaths(entry('research_credential_revoked', { objects: credentials.slice(1, 2) })),
    ).toEqual(['objects']);
    const registered = ENTRIES.research_search_registered['objects'] as Entry[];
    expect(
      rejectedPaths(entry('research_search_registered', { objects: registered.slice(0, 2) })),
    ).toEqual(['objects']);
    expect(
      rejectedPaths(
        entry('research_search_summarized', {
          objects: [...registered.slice(0, 1), { id: SEARCH, kind: 'research_search' }],
        }),
      ),
    ).toEqual(['objects']);
    const backtest = ENTRIES.research_backtest_registered['objects'] as Entry[];
    for (let index = 1; index < backtest.length; index += 1) {
      expect(
        rejectedPaths(
          entry('research_backtest_registered', { objects: backtest.toSpliced(index, 1) }),
        ),
        String(index),
      ).toEqual(['objects']);
    }
    expect(accepts(entry('research_backtest_registered', { reason: 'failed' }))).toBe(true);
    expect(accepts(entry('research_backtest_registered', { reason: 'registered' }))).toBe(false);
    // Un objeto con hash no lleva un UUID, ni al revés.
    expect(
      accepts(
        entry('research_search_registered', {
          objects: [registered[0], { id: SESSION_A, kind: 'research_dataset_set' }, registered[2]],
        }),
      ),
    ).toBe(false);
    expect(
      accepts(
        entry('research_credential_revoked', {
          objects: [credentials[0], { id: SEARCH, kind: 'research_credential' }],
        }),
      ),
    ).toBe(false);
  });

  it('el motor lleva su petición y la orden cuenta no', () => {
    for (const action of [
      'research_backtest_registered',
      'research_search_registered',
      'research_search_summarized',
    ] as const) {
      expect(accepts(entry(action, { request_id: null })), action).toBe(false);
      expect(accepts(entry(action, { actor: 'account' })), action).toBe(false);
    }
    for (const action of ['research_credential_created', 'research_credential_revoked'] as const) {
      expect(accepts(entry(action, { request_id: REQUEST })), action).toBe(false);
      expect(accepts(entry(action, { actor: 'research_engine' })), action).toBe(false);
    }
  });

  it('agrupa los rechazos del motor, sin cuenta solo con un token que no existe', () => {
    const rejected = (changes: Entry) => entry('research_requests_rejected', changes);
    const withCredential = {
      account_id: ACCOUNT,
      objects: [
        { id: ACCOUNT, kind: 'account' },
        { id: RESEARCH_CREDENTIAL, kind: 'research_credential' },
      ],
    };
    for (const reason of [
      'address_not_allowed',
      'limit_reached',
      'rate_limited',
      'revoked_credential',
    ]) {
      expect(accepts(rejected({ ...withCredential, reason })), reason).toBe(true);
      expect(rejectedPaths(rejected({ reason })), reason).toEqual(['account_id']);
      expect(
        rejectedPaths(
          rejected({ ...withCredential, objects: withCredential.objects.slice(0, 1), reason }),
        ),
        reason,
      ).toEqual(['objects']);
    }
    expect(rejectedPaths(rejected(withCredential))).toEqual(['account_id']);
    expect(rejectedPaths(rejected({ window_started_at_utc: '2026-11-03T10:00:00.001Z' }))).toEqual([
      'window_started_at_utc',
    ]);
    expect(accepts(rejected({ request_id: REQUEST }))).toBe(false);
    expect(accepts(rejected({ failure_count: 0 }))).toBe(false);
    expect(accepts(rejected({ reason: 'unknown_username' }))).toBe(false);
  });

  it('su JSON Schema exportado acepta lo que acepta el runtime, y el esquema estructural no es público', () => {
    const url = import.meta.resolve('@buoh/contracts/json-schema/audit-event');
    const ajv = new Ajv2020({ allErrors: true, strict: true });
    addFormats(ajv);
    const validate = ajv.compile(JSON.parse(readFileSync(new URL(url), 'utf8')) as object);
    for (const action of AUDIT_ACTIONS) {
      expect(validate(ENTRIES[action]), action).toBe(true);
      expect(validate(entry(action, { extra: 1 })), action).toBe(false);
    }
    expect('auditEventStructuralSchema' in publicContracts).toBe(false);
  });
});
