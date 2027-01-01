/**
 * Los eventos de datos en la Auditoría de la web servida por la API (`F2-AUDIT-001` y `F2-UI-001`;
 * concepto de interfaz §12): la forma de la respuesta, contrastada con el esquema de
 * `@buoh/contracts`; sus textos; la vista en cada estado, sin controles para cambiar nada; y la
 * lectura de la API, sin el token CSRF. Los eventos son sintéticos, con la forma de los que guardó
 * producción.
 */
import {
  dataEventsSchema,
  type AuditEvent,
  type DataEvent,
  type DataEvents,
  type DataEventsSequence,
} from '@buoh/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  EventosDeDatosView,
  type DataEventsState,
} from '../src/components/auditoria/EventosDeDatos';
import { dataEventDetail, dataEventTitle, spanishList } from '../src/components/auditoria/eventos';
import { DATA_EVENTS_LIMIT, readDataEvents } from '../src/components/auditoria/respuesta';
import { ACTOR, AuditoriaReal, eventLabel } from '../src/components/AuditoriaReal';
import { api } from '../src/components/auth/api';

const hex = (digit: string) => digit.repeat(64);

const RESOLVED = {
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
} satisfies DataEvent;
const OPENED = {
  ...RESOLVED,
  at_utc: '2026-11-09T14:00:00.124Z',
  condition_event_id: `sha256:${hex('b')}`,
  action: 'opened',
  resolution_reason: null,
} satisfies DataEvent;
const PERSISTENCE = {
  kind: 'incident',
  log: 3,
  at_utc: '2026-11-09T14:00:00.124Z',
  source: 'deriv_options',
  incident_id: `sha256:${hex('a')}`,
  incident_type: 'persistence_unavailable',
  severity: 'critical',
  symbol: null,
  evidence: { stage: 'raw_object_write', reason: 'ServiceUnavailable' },
} satisfies DataEvent;
const LIMIT = {
  kind: 'incident',
  log: 3,
  at_utc: '2026-11-09T10:00:00.000Z',
  source: 'deriv_options',
  incident_id: `sha256:${hex('9')}`,
  incident_type: 'source_limit_exceeded',
  severity: 'error',
  symbol: 'R_100',
  evidence: {
    resource: 'websocket_frame',
    unit: 'bytes',
    observed_value: 2_000_000,
    maximum_value: 1_048_576,
  },
} satisfies DataEvent;
const RESPONSE = {
  kind: 'incident',
  log: 3,
  at_utc: '2026-11-09T09:00:00.500Z',
  source: 'deriv_options',
  incident_id: `sha256:${hex('8')}`,
  incident_type: 'invalid_source_frame',
  severity: 'error',
  symbol: null,
  evidence: { reason: 'catalog_empty', raw_payload_sha256: hex('7') },
} satisfies DataEvent;
const CATALOG = {
  kind: 'catalog_version',
  log: 3,
  at_utc: '2026-11-09T00:00:06.105Z',
  source: 'deriv_options',
  version: 1,
  snapshot_id: `sha256:${hex('6')}`,
  content_sha256: hex('5'),
  entry_count: 89,
} satisfies DataEvent;
const PUBLICATION = {
  kind: 'publication',
  log: 2,
  at_utc: '2026-11-07T00:00:00.000Z',
  source: 'deriv_options',
  dataset_id: `sha256:${hex('4')}`,
  publication_id: '01900000-0000-7000-8000-000000000042',
  state: 'active',
} satisfies DataEvent;

/** Los eventos de R_100, sin el nombre de su secuencia. */
const LIVE = {
  logs: [4, 3, 2],
  events: [RESOLVED, OPENED, PERSISTENCE, LIMIT, RESPONSE, CATALOG, PUBLICATION],
  truncated: false,
} satisfies Omit<DataEventsSequence, 'sequence'>;

/** Solo la secuencia de R_100, con esos logs y eventos (ADR-0021 §5). */
const inR100 = (value: Record<string, unknown>) => ({
  sequences: [{ sequence: 'R_100', ...value }],
});

/** Con la publicación de un dataset de los lotes, en su secuencia, sin logs leídos. */
const BATCH = {
  sequence: 'lotes_velas',
  logs: [],
  events: [{ ...PUBLICATION, log: 1, at_utc: '2026-11-27T00:05:00.000Z' }],
  truncated: false,
} satisfies DataEventsSequence;
const EVENTS: DataEvents = { sequences: [{ sequence: 'R_100', ...LIVE }, BATCH] };

describe('la respuesta de los eventos de datos, como el contrato', () => {
  const samples: unknown[] = [
    EVENTS,
    { sequences: [] },
    inR100({ logs: [4, 3], events: [], truncated: false }),
    inR100({
      logs: [3],
      events: Array.from({ length: DATA_EVENTS_LIMIT }, () => CATALOG),
      truncated: true,
    }),
    // Una publicación de un log que ya no se lee: los datasets no vencen (ADR-0020 §10).
    inR100({ logs: [4], events: [{ ...PUBLICATION, log: 1 }], truncated: false }),
    inR100({ logs: [], events: [{ ...PUBLICATION, log: 1 }], truncated: false }),
  ];

  it('acepta lo que acepta el esquema', () => {
    for (const sample of samples) {
      expect(dataEventsSchema.safeParse(sample).success).toBe(true);
      expect(readDataEvents(sample)).toEqual(sample);
    }
  });

  it('el mayor número de log es el del contrato', () => {
    for (const log of [999_999, 1_000_000]) {
      const value = inR100({ logs: [log], events: [{ ...CATALOG, log }], truncated: false });
      expect(readDataEvents(value) !== null, String(log)).toBe(
        dataEventsSchema.safeParse(value).success,
      );
    }
    expect(
      readDataEvents(inR100({ logs: [999_999], events: [], truncated: false })),
    ).not.toBeNull();
  });

  it('rechaza, como el esquema, cada regla entre campos', () => {
    const grouped: unknown[] = [
      // Las secuencias por su nombre, sin repetir, cada una con algún log o algún evento.
      { sequences: [...EVENTS.sequences].reverse() },
      { sequences: [BATCH, BATCH] },
      { sequences: [{ ...BATCH, events: [] }] },
      { sequences: [{ ...BATCH, sequence: 'lotes-velas' }] },
      { sequences: [{ ...BATCH, extra: 1 }] },
      { ...EVENTS, extra: 1 },
      // La forma de `/api/v1/`, sin secuencias.
      LIVE,
    ];
    const invalid: unknown[] = [
      // Del más viejo al más nuevo.
      { ...LIVE, events: [...LIVE.events].reverse() },
      // Un evento que no es una publicación, de un log que no se leyó.
      { ...LIVE, logs: [4] },
      { logs: [4], events: [{ ...CATALOG, log: 1 }], truncated: false },
      // Los logs sin orden, o repetidos.
      { ...LIVE, logs: [2, 3, 4] },
      { ...LIVE, logs: [4, 3, 3, 2] },
      // Una lista cortada que no está llena, o más larga que el límite.
      { ...LIVE, truncated: true },
      {
        logs: [3],
        events: Array.from({ length: DATA_EVENTS_LIMIT + 1 }, () => CATALOG),
        truncated: true,
      },
      {
        logs: [3],
        events: Array.from({ length: DATA_EVENTS_LIMIT + 1 }, () => CATALOG),
        truncated: false,
      },
      // Una apertura con motivo, una resolución sin él, o la clave de otro tipo.
      { ...LIVE, events: [{ ...OPENED, resolution_reason: 'persistence_restored' }] },
      { ...LIVE, events: [{ ...RESOLVED, resolution_reason: null }] },
      {
        ...LIVE,
        events: [{ ...OPENED, condition_key: `source_limit_exceeded:sha256:${hex('d')}` }],
      },
      // Un motivo que no es un código, una clase o un tipo que no existen, un campo de más.
      {
        ...LIVE,
        events: [
          { ...PERSISTENCE, evidence: { stage: 'raw_object_write', reason: 'con espacio' } },
        ],
      },
      { ...LIVE, events: [{ ...CATALOG, kind: 'otra' }] },
      { ...LIVE, events: [{ ...PERSISTENCE, incident_type: 'duplicate_exact' }] },
      { ...LIVE, events: [{ ...PUBLICATION, extra: 1 }] },
      { ...LIVE, extra: 1 },
    ];
    for (const value of [
      ...grouped,
      ...(invalid as Record<string, unknown>[]).map((item) => inR100(item)),
    ]) {
      expect(dataEventsSchema.safeParse(value).success, JSON.stringify(value)).toBe(false);
      expect(readDataEvents(value), JSON.stringify(value)).toBeNull();
    }
  });

  function seeded(seed: number) {
    let state = seed >>> 0;
    return () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const POOL: unknown[] = [
    null,
    0,
    -1,
    1,
    2,
    1.5,
    5,
    '',
    'x',
    'R_100',
    true,
    false,
    [],
    {},
    '2026-11-09T14:00:00.124Z',
    '2026-11-10T00:00:00.000Z',
    '2026-11-09T14:00:00Z',
    'deriv_options',
    'opened',
    'resolved',
    'incident',
    'condition',
    'catalog_version',
    'publication',
    'lotes_velas',
    'persistence_unavailable',
    'source_limit_exceeded',
    'invalid_source_frame',
    'connection_lost',
    'raw_object_write',
    'websocket_frame',
    'bytes',
    'critical',
    'active',
    'superseded',
    'persistence_restored',
    `sha256:${hex('e')}`,
    hex('e'),
    `persistence_unavailable:sha256:${hex('e')}`,
    '01900000-0000-7000-8000-000000000099',
    999_999,
    1_000_000,
  ];

  /** Cambia una cosa al azar: borra, añade o reemplaza un campo, o reordena una lista. */
  function mutate(value: unknown, random: () => number): unknown {
    const copy = structuredClone(value);
    const holders: (Record<string, unknown> | unknown[])[] = [];
    const walk = (node: unknown) => {
      if (Array.isArray(node)) {
        holders.push(node);
        node.forEach(walk);
      } else if (typeof node === 'object' && node !== null) {
        holders.push(node as Record<string, unknown>);
        Object.values(node).forEach(walk);
      }
    };
    walk(copy);
    const holder = holders[Math.floor(random() * holders.length)];
    const pick = POOL[Math.floor(random() * POOL.length)];
    if (holder === undefined) {
      return pick;
    }
    if (Array.isArray(holder)) {
      const choice = random();
      if (holder.length > 0 && choice < 0.3) {
        holder.splice(Math.floor(random() * holder.length), 1);
      } else if (holder.length > 0 && choice < 0.6) {
        holder.push(structuredClone(holder[Math.floor(random() * holder.length)]));
      } else if (choice < 0.8) {
        holder.reverse();
      } else {
        holder[Math.floor(random() * Math.max(holder.length, 1))] = pick;
      }
      return copy;
    }
    const keys = Object.keys(holder);
    const choice = random();
    const key = keys[Math.floor(random() * keys.length)];
    if (key !== undefined && choice < 0.2) {
      Reflect.deleteProperty(holder, key);
    } else if (choice < 0.3) {
      holder.extra = pick;
    } else if (key !== undefined) {
      holder[key] = pick;
    }
    return copy;
  }

  it('da lo mismo que el esquema en miles de respuestas cambiadas al azar', () => {
    const random = seeded(2026);
    let accepted = 0;
    for (let round = 0; round < 4000; round += 1) {
      const base = samples[round % samples.length];
      const value = mutate(round % 5 === 0 ? mutate(base, random) : base, random);
      const expected = dataEventsSchema.safeParse(value).success;
      expect(readDataEvents(value) !== null, JSON.stringify(value).slice(0, 2000)).toBe(expected);
      accepted += expected ? 1 : 0;
    }
    // Las mutaciones no son todas inválidas: también prueban lo que se acepta.
    expect(accepted).toBeGreaterThan(100);
    // Con los demás paquetes a la vez, en `verify:pr`, tardó 5,4 s: más que el plazo de 5 s.
  }, 30_000);
});

describe('los textos de cada evento', () => {
  it('dicen qué pasó con los valores del registro', () => {
    expect([dataEventTitle(PERSISTENCE), dataEventDetail(PERSISTENCE)]).toEqual([
      'Persistencia no disponible',
      'No se pudo guardar el mensaje de Deriv en el almacenamiento: ServiceUnavailable',
    ]);
    expect([dataEventTitle(OPENED), dataEventDetail(OPENED)]).toEqual([
      'Condición abierta: Persistencia no disponible',
      'Mientras siga abierta, la salud no es «Saludable»',
    ]);
    expect([dataEventTitle(RESOLVED), dataEventDetail(RESOLVED)]).toEqual([
      'Condición resuelta: Persistencia no disponible',
      'La escritura volvió a confirmarse',
    ]);
    expect([dataEventTitle(LIMIT), dataEventDetail(LIMIT)]).toEqual([
      'Límite de fuente superado',
      'Mensaje de Deriv: 2000000 bytes, con un máximo de 1048576 · R_100',
    ]);
    expect([dataEventTitle(RESPONSE), dataEventDetail(RESPONSE)]).toEqual([
      'Respuesta de Deriv no válida',
      'El catálogo llegó vacío',
    ]);
    expect([dataEventTitle(CATALOG), dataEventDetail(CATALOG)]).toEqual([
      'Versión 1 del catálogo',
      `89 instrumentos · contenido ${hex('5').slice(0, 12)}…`,
    ]);
    expect([dataEventTitle(PUBLICATION), dataEventDetail(PUBLICATION)]).toEqual([
      'Dataset publicado',
      `sha256:${hex('4').slice(0, 12)}… · activo`,
    ]);
  });

  it('un motivo que la web no conoce se muestra con su código', () => {
    expect(
      dataEventDetail({
        ...RESPONSE,
        evidence: { ...RESPONSE.evidence, reason: 'motivo_nuevo' },
      }),
    ).toBe('motivo_nuevo');
    expect(dataEventDetail({ ...RESOLVED, resolution_reason: 'otro_motivo' })).toBe('otro_motivo');
  });

  it('las listas de logs, en español', () => {
    expect([
      spanishList([]),
      spanishList([4]),
      spanishList([4, 3]),
      spanishList([4, 3, 2]),
    ]).toEqual(['', '4', '4 y 3', '4, 3 y 2']);
  });
});

describe('la vista de los eventos de datos', () => {
  const render = (state: DataEventsState) =>
    renderToStaticMarkup(<EventosDeDatosView state={state} />);

  it('con eventos: una fila por evento, la gravedad de las incidencias, los logs leídos y cuánto se guardan', () => {
    const html = render({ kind: 'ready', data: EVENTS });
    // Una tabla por secuencia, cada una con su cabecera.
    expect(html.match(/<table/gu)?.length).toBe(2);
    expect(html.match(/<tr>/gu)?.length).toBe(LIVE.events.length + BATCH.events.length + 2);
    expect(html.indexOf('<h3>Lotes: velas de 1 minuto</h3>')).toBeGreaterThan(
      html.indexOf('<h3>R_100 en vivo</h3>'),
    );
    expect(html).toContain('Sus eventos son las publicaciones de sus datasets.');
    expect(html).toContain('Condición resuelta: Persistencia no disponible');
    expect(html).toContain('ServiceUnavailable');
    expect(html).toContain('9 nov 2026, 14:00:00 UTC');
    expect(html).toContain('Severidad');
    expect(html).toContain('Se leyeron los logs 4, 3 y 2.');
    expect(html).toContain('se borra con él, a los 30 días de su última escritura');
    expect(html).toContain('Las publicaciones de los datasets no vencen');
    expect(html).not.toContain('más recientes');
    // Solo muestra: ningún control para cambiar nada, y ningún dato ficticio.
    expect(html).not.toMatch(/<button|<input|<form/u);
    expect(html).not.toContain('Datos ficticios');
  });

  it('con la lista cortada y solo publicaciones, sin logs leídos, también dice el corte', () => {
    const html = render({
      kind: 'ready',
      data: inR100({
        logs: [],
        events: Array.from({ length: DATA_EVENTS_LIMIT }, () => ({ ...PUBLICATION, log: 1 })),
        truncated: true,
      }) as DataEvents,
    });
    expect(html).toContain(`Se muestran los ${String(DATA_EVENTS_LIMIT)} más recientes`);
    expect(html).not.toContain('Se leyó');
  });

  it('con la lista cortada, lo dice', () => {
    const html = render({
      kind: 'ready',
      data: {
        sequences: [
          {
            sequence: 'R_100',
            logs: [3],
            events: Array.from({ length: DATA_EVENTS_LIMIT }, () => CATALOG),
            truncated: true,
          },
          BATCH,
        ],
      },
    });
    expect(html).toContain('Se leyó el log 3.');
    // Solo en la secuencia cortada.
    expect(html.match(/más recientes: hay otros más viejos/gu)?.length).toBe(1);
  });

  it('vacía, dice por qué: sin logs, o con logs sin eventos', () => {
    expect(render({ kind: 'ready', data: { sequences: [] } })).toContain(
      'Todavía no hay ningún log de la captura.',
    );
    expect(
      render({
        kind: 'ready',
        data: inR100({ logs: [4], events: [], truncated: false }) as DataEvents,
      }),
    ).toContain('Los logs guardados no tienen eventos de datos.');
  });

  it('cargando, y con un fallo, su texto fijo y, sin sesión, el enlace para iniciarla', () => {
    expect(render({ kind: 'loading' })).toContain('Cargando los eventos de datos…');
    const failed = render({
      kind: 'error',
      message: 'El servicio no responde.',
      unauthenticated: false,
    });
    expect(failed).toContain('No se pudieron cargar');
    expect(failed).not.toContain('/acceso');
    expect(
      render({ kind: 'error', message: 'Tu sesión no es válida.', unauthenticated: true }),
    ).toContain('href="/acceso"');
  });

  it('la Auditoría real muestra las dos listas, primero las dos cargando', () => {
    const html = renderToStaticMarkup(<AuditoriaReal />);
    expect(html).toContain('Eventos de la cuenta');
    expect(html).toContain('Eventos de datos');
    expect(html).toContain('Cargando la auditoría…');
    expect(html).toContain('Cargando los eventos de datos…');
  });
});

describe('la lectura de los eventos de datos, sin el token CSRF', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubFetch(status: number, body: unknown) {
    const requests: { readonly path: string; readonly init: RequestInit | undefined }[] = [];
    vi.stubGlobal('fetch', (path: string, init?: RequestInit) => {
      requests.push({ path, init });
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        }),
      );
    });
    return requests;
  }

  it('GET al mismo origen, sin cuerpo ni token; sin la forma del contrato, «unexpected»', async () => {
    const requests = stubFetch(200, EVENTS);
    await expect(api.dataEvents()).resolves.toEqual(EVENTS);
    expect(requests[0]?.path).toBe('/api/v2/datos/eventos');
    expect(requests[0]?.init?.method).toBe('GET');
    expect(requests[0]?.init?.credentials).toBe('same-origin');
    expect(JSON.stringify(requests[0]?.init?.headers ?? {})).not.toMatch(/csrf/iu);
    expect(requests[0]?.init?.body).toBeUndefined();
    stubFetch(200, inR100({ ...LIVE, logs: [4] }));
    await expect(api.dataEvents()).rejects.toMatchObject({ failure: { code: 'unexpected' } });
  });

  it('un error llega con su código', async () => {
    stubFetch(401, {
      error: { code: 'unauthenticated', request_id: '7c2a4f9e-1f5b-4c3d-9a8e-2b6d0f1e3a5c' },
    });
    await expect(api.dataEvents()).rejects.toMatchObject({
      failure: { code: 'unauthenticated' },
    });
  });
});

describe('las frases de las entradas del motor de investigación (ADR-0023 §5)', () => {
  const base = {
    audit_event_id: '01900000-0000-7000-8000-0000000000aa',
    occurred_at_utc: '2026-11-28T10:00:00.000Z',
    schema_version: '1.1.0',
  } as const;
  const account = '01900000-0000-7000-8000-000000000001';

  it('dicen qué pasó, con el número de los rechazos agrupados', () => {
    expect(
      eventLabel({
        ...base,
        account_id: account,
        action: 'research_credential_created',
        actor: 'operator',
        objects: [],
        reason: 'replaced',
        request_id: null,
      }),
    ).toBe('Credencial del motor creada; la anterior quedó anulada');
    expect(
      eventLabel({
        ...base,
        account_id: account,
        action: 'research_search_summarized',
        actor: 'research_engine',
        objects: [],
        reason: 'interrupted',
        request_id: '00000000-0000-4000-8000-000000000001',
      }),
    ).toBe('Resumen de una búsqueda interrumpida a las 48 horas');
    expect(
      eventLabel({
        ...base,
        account_id: account,
        action: 'research_requests_rejected',
        actor: 'anonymous',
        failure_count: 3,
        objects: [],
        reason: 'address_not_allowed',
        request_id: null,
        window_started_at_utc: '2026-11-28T09:55:00.000Z',
      }),
    ).toBe('Peticiones del motor desde una dirección que no es la del VPS (3)');
  });

  it('cubren cada acción y cada motivo, y el autor del motor', () => {
    const request = '00000000-0000-4000-8000-000000000001';
    const engine = {
      ...base,
      account_id: account,
      actor: 'research_engine',
      objects: [] as AuditEvent['objects'],
    } as const;
    const operator = {
      ...base,
      account_id: account,
      actor: 'operator',
      objects: [] as AuditEvent['objects'],
    } as const;
    expect(ACTOR.research_engine).toBe('Motor de investigación');
    expect(
      eventLabel({
        ...operator,
        action: 'research_credential_created',
        reason: 'created',
        request_id: null,
      }),
    ).toBe('Credencial del motor creada');
    expect(
      eventLabel({
        ...operator,
        action: 'research_credential_revoked',
        reason: 'revoked',
        request_id: null,
      }),
    ).toBe('Credencial del motor anulada');
    expect(
      eventLabel({
        ...engine,
        action: 'research_search_registered',
        reason: 'registered',
        request_id: request,
      }),
    ).toBe('Búsqueda del motor registrada');
    expect(
      eventLabel({
        ...engine,
        action: 'research_search_summarized',
        reason: 'completed',
        request_id: request,
      }),
    ).toBe('Resumen de una búsqueda terminada');
    expect(
      eventLabel({
        ...engine,
        action: 'research_confirmation_registered',
        reason: 'registered',
        request_id: request,
      }),
    ).toBe('Confirmación en ticks de una búsqueda en velas registrada');
    expect(
      (['completed', 'interrupted'] as const).map((reason) =>
        eventLabel({
          ...engine,
          action: 'research_confirmation_summarized',
          reason,
          request_id: request,
        }),
      ),
    ).toEqual([
      'Resumen de una confirmación en ticks terminada',
      'Resumen de una confirmación en ticks interrumpida a las 12 horas',
    ]);
    expect(
      (['completed', 'failed'] as const).map((reason) =>
        eventLabel({
          ...engine,
          action: 'research_backtest_registered',
          reason,
          request_id: request,
        }),
      ),
    ).toEqual([
      'Repetición de una finalista registrada',
      'Repetición fallida de una finalista registrada',
    ]);
    const rejected = {
      ...base,
      account_id: null,
      action: 'research_requests_rejected',
      actor: 'anonymous',
      failure_count: 1,
      objects: [] as AuditEvent['objects'],
      request_id: null,
      window_started_at_utc: '2026-11-28T09:55:00.000Z',
    } as const;
    expect(
      (['limit_reached', 'rate_limited', 'revoked_credential', 'unknown_credential'] as const).map(
        (reason) => eventLabel({ ...rejected, reason }),
      ),
    ).toEqual([
      'Peticiones del motor sobre su límite diario o semanal (1)',
      'Peticiones del motor sobre su límite por minuto (1)',
      'Peticiones con una credencial del motor anulada (1)',
      'Peticiones con una credencial del motor que no existe (1)',
    ]);
  });
});

describe('las frases de las entradas de la evaluación (ADR-0025 §12)', () => {
  const base = {
    account_id: '01900000-0000-7000-8000-000000000001',
    audit_event_id: '01900000-0000-7000-8000-0000000000aa',
    objects: [],
    occurred_at_utc: '2026-12-23T10:00:00.000Z',
    schema_version: '1.3.0' as const,
  };
  const request = '00000000-0000-4000-8000-000000000001';

  it('dicen qué pasó, con el código de un fallo y el texto del propietario', () => {
    const system = { ...base, actor: 'system' as const, request_id: null };
    const engine = { ...base, actor: 'research_engine' as const, request_id: request };
    const owner = { ...base, actor: 'account' as const, request_id: request };
    expect([
      eventLabel({
        ...system,
        action: 'research_family_computed',
        reason: 'consistent',
        code: null,
      }),
      eventLabel({
        ...system,
        action: 'research_family_computed',
        reason: 'inconsistent',
        code: null,
      }),
      eventLabel({
        ...system,
        action: 'research_family_computed',
        reason: 'failed',
        code: 'timeout',
      }),
      eventLabel({ ...engine, action: 'research_candidate_frozen', reason: 'frozen' }),
      eventLabel({ ...engine, action: 'research_candidate_frozen', reason: 'demonstration' }),
      eventLabel({ ...engine, action: 'research_freeze_rejected', reason: 'already_frozen' }),
      eventLabel({ ...engine, action: 'research_freeze_rejected', reason: 'too_many_open' }),
      eventLabel({ ...system, action: 'strategy_reviewed', reason: 'passed', code: null }),
      eventLabel({
        ...system,
        action: 'strategy_reviewed',
        reason: 'failed',
        code: 'hash_mismatch',
      }),
      eventLabel({ ...system, action: 'oos_test_completed', reason: 'passed', code: null }),
      eventLabel({
        ...system,
        action: 'oos_test_completed',
        reason: 'not_validated',
        code: 'insufficient_sample',
      }),
      eventLabel({ ...owner, action: 'strategy_promoted', reason: 'approved', text: null }),
      eventLabel({
        ...owner,
        action: 'strategy_rejected',
        reason: 'rejected',
        text: 'Demasiado riesgo',
      }),
    ]).toEqual([
      'Estadísticos de una búsqueda comprobados',
      'Estadísticos de una búsqueda inconsistentes con su resumen',
      'Falló el cálculo de los estadísticos de una búsqueda (timeout)',
      'Candidata congelada; empieza su prueba fuera de muestra',
      'Candidata de demostración congelada, sin ventaja demostrada',
      'Congelación rechazada: esas reglas ya se congelaron',
      'Congelación rechazada: el mercado ya tiene 10 versiones con su prueba abierta',
      'Revisión técnica superada',
      'Revisión técnica fallida; la versión queda retirada (hash_mismatch)',
      'Prueba fuera de muestra superada',
      'Prueba fuera de muestra terminada: no validada (insufficient_sample)',
      'Versión aprobada para shadow',
      'Versión rechazada: «Demasiado riesgo»',
    ]);
  });
});

describe('las frases de la pausa por deriva (ADR-0025 §9 y §12; PR 7b de ADR-0026 §13)', () => {
  it('dicen que el sistema pausó la versión de shadow, y por cuál de las dos pruebas', () => {
    const drift = {
      account_id: '01900000-0000-7000-8000-000000000001',
      action: 'strategy_drift_detected' as const,
      actor: 'system' as const,
      audit_event_id: '01900000-0000-7000-8000-0000000000ab',
      objects: [],
      occurred_at_utc: '2027-01-20T00:01:00.000Z',
      request_id: null,
      schema_version: '1.5.0' as const,
    };
    expect([
      eventLabel({ ...drift, reason: 'frequency' }),
      eventLabel({ ...drift, reason: 'result' }),
    ]).toEqual([
      'Versión de shadow pausada por deriva: opera con otra frecuencia que en sus pruebas',
      'Versión de shadow pausada por deriva: gana menos que en sus pruebas',
    ]);
  });
});
