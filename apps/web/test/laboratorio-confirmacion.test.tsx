/**
 * La confirmación en ticks de una búsqueda del oro en velas en el Laboratorio (ADR-0033 §1 a §4; PR
 * 3d2 de su §9; concepto de interfaz §17): la comprobación en el navegador de
 * `GET /api/v1/laboratorio/busquedas/{id}/confirmacion` y de su página de repeticiones, contrastada
 * con sus esquemas de `@buoh/contracts`, y su vista en la fila abierta de la búsqueda. `apps/web`
 * prueba sin DOM, así que la vista se prueba en el marcado de cada estado.
 */
import { readFileSync } from 'node:fs';

import {
  deriveResearchConfirmationId,
  laboratoryConfirmationBacktestsSchema,
  laboratorySearchConfirmationSchema,
  researchDocumentSha256,
  type LaboratoryConfirmationBacktests,
  type LaboratorySearchConfirmation,
  type LaboratorySearches,
  type ResearchConfirmationSpec,
  type ResearchConfirmationSummary,
} from '@buoh/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { api } from '../src/components/auth/api';
import { BacktestView } from '../src/components/laboratorio/Backtests';
import {
  ConfirmacionView,
  measurementText,
  type ConfirmationState,
} from '../src/components/laboratorio/Confirmacion';
import { confirmable, RepeticionesView } from '../src/components/laboratorio/Repeticiones';
import { readLaboratoryConfirmationBacktests } from '../src/components/laboratorio/respuesta-backtests';
import { readLaboratorySearchConfirmation } from '../src/components/laboratorio/respuesta-motor';
import { microsText } from '../src/components/laboratorio/textos-backtests';

type Json = Record<string, unknown>;
const FIXTURE = JSON.parse(
  readFileSync(
    new URL(
      '../../../packages/contracts/test/fixtures/research-confirmation-contracts.json',
      import.meta.url,
    ),
    'utf8',
  ),
) as { spec: ResearchConfirmationSpec; summary: ResearchConfirmationSummary };
const SEARCHES_FIXTURE = JSON.parse(
  readFileSync(
    new URL('../../../packages/contracts/test/fixtures/research-contracts.json', import.meta.url),
    'utf8',
  ),
) as { spec: { market: Json; windows: unknown } };

const SEARCH_ID = FIXTURE.spec.search_id;
const CONFIRMATION_ID = deriveResearchConfirmationId(FIXTURE.spec);
const READ_AT = '2027-01-02T09:00:00.000Z';
/** El resumen del ejemplo, de la confirmación del ejemplo. */
const SUMMARY = { ...FIXTURE.summary, confirmation_id: CONFIRMATION_ID };
const CONFIRMATION = {
  search_id: SEARCH_ID,
  confirmation: {
    confirmation_id: CONFIRMATION_ID,
    registered_at_utc: '2026-12-29T01:00:00.000Z',
    spec: FIXTURE.spec,
    summary: {
      summary_id: `sha256:${researchDocumentSha256(SUMMARY)}`,
      summarized_at_utc: '2026-12-29T12:00:00.000Z',
      statistics: 'consistent',
      summary: SUMMARY,
    },
  },
} as unknown as LaboratorySearchConfirmation;
const ENTRY = {
  backtest_id: `sha256:${'1'.repeat(64)}`,
  search_id: SEARCH_ID,
  confirmation_id: CONFIRMATION_ID,
  strategy_version_id: FIXTURE.summary.finalists[0]?.strategy_version_id,
  window: 'train',
  variant: null,
  status: 'completed',
  error_code: null,
  parity: 'match',
  result_sha256: 'a'.repeat(64),
  registered_at_utc: '2026-12-30T10:00:00.000Z',
} as const;
const PAGE = {
  search_id: SEARCH_ID,
  confirmation_id: CONFIRMATION_ID,
  page: 1,
  page_count: 1,
  backtest_count: 1,
  backtests: [ENTRY],
} as unknown as LaboratoryConfirmationBacktests;
const EMPTY_PAGE = {
  search_id: SEARCH_ID,
  confirmation_id: null,
  page: 1,
  page_count: 1,
  backtest_count: 0,
  backtests: [],
} as unknown as LaboratoryConfirmationBacktests;

const edit = (value: unknown, change: (copy: Json) => void): unknown => {
  const copy = structuredClone(value) as Json;
  change(copy);
  return copy;
};
const confirmationOf = (copy: Json) => copy.confirmation as Json;
const summaryOf = (copy: Json) => confirmationOf(copy).summary as Json;

describe('la confirmación y su página, como el contrato', () => {
  it('los ejemplos cumplen el esquema y la web los acepta tal cual', () => {
    for (const sample of [
      CONFIRMATION,
      { search_id: SEARCH_ID, confirmation: null },
      edit(CONFIRMATION, (copy) => {
        confirmationOf(copy).summary = null;
      }),
    ]) {
      expect(laboratorySearchConfirmationSchema.safeParse(sample).success).toBe(true);
      expect(readLaboratorySearchConfirmation(sample, SEARCH_ID)).toEqual(sample);
    }
    for (const sample of [PAGE, EMPTY_PAGE]) {
      expect(laboratoryConfirmationBacktestsSchema.safeParse(sample).success).toBe(true);
      expect(readLaboratoryConfirmationBacktests(sample, SEARCH_ID, 1)).toEqual(sample);
    }
  });

  it('rechaza lo que rechaza el esquema: claves de más, otra búsqueda, otra confirmación, formatos y topes', () => {
    const confirmations = [
      edit(CONFIRMATION, (copy) => {
        copy.extra = true;
      }),
      edit(CONFIRMATION, (copy) => {
        (confirmationOf(copy).spec as Json).search_id = `sha256:${'8'.repeat(64)}`;
      }),
      edit(CONFIRMATION, (copy) => {
        (summaryOf(copy).summary as Json).confirmation_id = `sha256:${'8'.repeat(64)}`;
      }),
      edit(CONFIRMATION, (copy) => {
        summaryOf(copy).statistics = 'unknown';
      }),
      edit(CONFIRMATION, (copy) => {
        ((confirmationOf(copy).spec as Json).market as Json).data = 'deriv_candles';
      }),
      edit(CONFIRMATION, (copy) => {
        ((confirmationOf(copy).spec as Json).execution as Json).latency_ms = 5001;
      }),
      edit(CONFIRMATION, (copy) => {
        const [row] = (summaryOf(copy).summary as Json).finalists as Json[];
        if (row !== undefined) {
          row.train = { metric_micros: 1.5, trade_count: 1, decisions_fingerprint: '' };
        }
      }),
      edit(CONFIRMATION, (copy) => {
        (summaryOf(copy).summary as Json).finalists = [];
      }),
    ];
    for (const sample of confirmations) {
      expect(laboratorySearchConfirmationSchema.safeParse(sample).success).toBe(false);
      expect(readLaboratorySearchConfirmation(sample, SEARCH_ID)).toBeNull();
    }
    // La pedida es otra búsqueda.
    expect(readLaboratorySearchConfirmation(CONFIRMATION, `sha256:${'8'.repeat(64)}`)).toBeNull();
    const pages = [
      // Sin confirmación no hay repeticiones de ella.
      { ...EMPTY_PAGE, backtest_count: 1, backtests: [{ ...ENTRY, confirmation_id: null }] },
      // Una de las finalistas de la búsqueda no va en la página de su confirmación.
      { ...PAGE, backtests: [{ ...ENTRY, confirmation_id: null }] },
      { ...PAGE, backtests: [{ ...ENTRY, confirmation_id: `sha256:${'8'.repeat(64)}` }] },
      { ...PAGE, confirmation_id: 'sha256:x' },
      { ...PAGE, extra: true },
    ];
    for (const sample of pages) {
      expect(laboratoryConfirmationBacktestsSchema.safeParse(sample).success).toBe(false);
      expect(readLaboratoryConfirmationBacktests(sample, SEARCH_ID, 1)).toBeNull();
    }
    expect(readLaboratoryConfirmationBacktests(PAGE, SEARCH_ID, 2)).toBeNull();
  });

  /** Un generador determinista, como el de los backtests. */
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
    1,
    -1,
    1.5,
    5001,
    '',
    'x',
    '1',
    true,
    [],
    {},
    'ticks',
    'deriv_candles',
    'frxXAUUSD',
    'R_100',
    'market',
    'shuffled',
    'permanente',
    'temporal',
    'completed',
    'interrupted',
    'consistent',
    'inconsistent',
    '1.0.0',
    '2026-12-29T01:00:00.000Z',
    '2026-12-29T01:00:00Z',
    'a'.repeat(64),
    `sha256:${'e'.repeat(64)}`,
  ];

  /** Cambia una cosa al azar: borra, añade o reemplaza un campo, o reordena una lista. */
  function mutate(value: unknown, random: () => number): unknown {
    const copy = structuredClone(value);
    const holders: (Json | unknown[])[] = [];
    const walk = (node: unknown) => {
      if (Array.isArray(node)) {
        holders.push(node);
        node.forEach(walk);
      } else if (typeof node === 'object' && node !== null) {
        holders.push(node as Json);
        Object.values(node).forEach(walk);
      }
    };
    walk(copy);
    const holder = holders[Math.floor(random() * holders.length)];
    const pick = structuredClone(POOL[Math.floor(random() * POOL.length)]);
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

  /**
   * Pone las identidades que la web no comprueba, la de la confirmación desde su especificación y
   * la de su resumen, para que un hash no sea la única diferencia con el esquema. Un resumen que era
   * de la confirmación pasa a la identidad nueva.
   */
  function withIds(value: unknown): unknown {
    const confirmation = (value as Json | null)?.confirmation as Json | null | undefined;
    if (typeof confirmation !== 'object' || confirmation === null) {
      return value;
    }
    const summary = (confirmation.summary as Json | null | undefined)?.summary as
      Json | null | undefined;
    try {
      const id = deriveResearchConfirmationId(confirmation.spec as ResearchConfirmationSpec);
      if (
        typeof summary === 'object' &&
        summary !== null &&
        summary.confirmation_id === confirmation.confirmation_id
      ) {
        summary.confirmation_id = id;
      }
      confirmation.confirmation_id = id;
    } catch {
      // Sin JCS no es una especificación: se queda con la identidad que tenía.
    }
    if (typeof summary === 'object' && summary !== null) {
      try {
        (confirmation.summary as Json).summary_id =
          `sha256:${researchDocumentSha256(summary as never)}`;
      } catch {
        // Sin JCS no es un resumen.
      }
    }
    return value;
  }

  /**
   * Lo que el esquema rechaza y la web acepta solo pueden ser las reglas entre los campos de la
   * especificación y del resumen, que comprueba la API al registrarlos y no la web.
   */
  function onlyRulesInsideDocuments(
    issues: readonly { readonly code: string; readonly path: readonly PropertyKey[] }[],
  ) {
    const inside = (path: readonly PropertyKey[]) =>
      path[0] === 'confirmation' &&
      ((path[1] === 'spec' && path.length > 2) ||
        (path[1] === 'summary' && path[2] === 'summary' && path.length > 3));
    return (
      issues.length > 0 && issues.every((issue) => issue.code === 'custom' && inside(issue.path))
    );
  }

  it('da lo mismo que el esquema en miles de respuestas cambiadas al azar, salvo las reglas dentro de los documentos', () => {
    const random = seeded(2027_01_02);
    const cases = [
      {
        read: (value: unknown) => {
          const id = (value as Json | null)?.search_id;
          return (
            readLaboratorySearchConfirmation(value, typeof id === 'string' ? id : SEARCH_ID) !==
            null
          );
        },
        schema: laboratorySearchConfirmationSchema,
        base: CONFIRMATION as unknown,
      },
      {
        read: (value: unknown) => {
          const record = (value ?? {}) as Json;
          return (
            readLaboratoryConfirmationBacktests(
              value,
              typeof record.search_id === 'string' ? record.search_id : SEARCH_ID,
              typeof record.page === 'number' ? record.page : 1,
            ) !== null
          );
        },
        schema: laboratoryConfirmationBacktestsSchema,
        base: PAGE as unknown,
      },
    ];
    let accepted = 0;
    for (let round = 0; round < 3000; round += 1) {
      const current = cases[round % cases.length];
      if (current === undefined) {
        continue;
      }
      const value = withIds(
        mutate(round % 7 === 0 ? mutate(current.base, random) : current.base, random),
      );
      const web = current.read(value);
      const label = JSON.stringify(value).slice(0, 1500);
      const parsed = current.schema.safeParse(value);
      if (parsed.success) {
        expect(web, label).toBe(true);
        accepted += 1;
      } else if (web) {
        expect(onlyRulesInsideDocuments(parsed.error.issues), label).toBe(true);
      }
    }
    // Las mutaciones no son todas inválidas: también prueban lo que se acepta.
    expect(accepted).toBeGreaterThan(100);
  }, 120_000);
});

describe('la confirmación en la fila de su búsqueda', () => {
  const ready = (data: LaboratorySearchConfirmation): ConfirmationState => ({
    kind: 'ready',
    data,
    readAtUtc: READ_AT,
  });
  const render = (state: ConfirmationState) =>
    renderToStaticMarkup(
      <ConfirmacionView
        state={state}
        backtests={{ kind: 'ready', data: PAGE, readAtUtc: READ_AT }}
      />,
    );

  it('las cifras en millonésimas y cada medición en palabras', () => {
    expect(microsText(1_234_567)).toBe('1,234567');
    expect(microsText(-500_000)).toBe('−0,5');
    expect(microsText(0)).toBe('0');
    expect(measurementText(null)).toBe('Sin medir');
    expect(measurementText({ metric_micros: 450_000, trade_count: 1 })).toBe(
      'Sharpe diario 0,45; 1 operación',
    );
  });

  it('con resumen: marcada «No es evidencia», su registro, una fila por finalista y sus repeticiones en ticks', () => {
    const html = render(ready(CONFIRMATION));
    expect(html).toContain('Confirmación en ticks');
    expect(html).toContain('No es evidencia');
    expect(html).toContain(CONFIRMATION_ID);
    expect(html).toContain('Cuadran con sus filas');
    expect(html).toContain('Completa');
    for (const row of SUMMARY.finalists) {
      expect(html).toContain(`>${String(row.candidate_number)}<`);
    }
    expect(html.match(/<tr>/gu)?.length).toBeGreaterThanOrEqual(SUMMARY.finalists.length);
    expect(html).toContain('Sus repeticiones en ticks');
    expect(html).toContain('para la confirmación en ticks de esta búsqueda');
    expect(html).not.toContain('Sus estadísticos no cuadran');
  });

  it('sin resumen, inconsistente, interrumpida, sin confirmación, cargando y error', () => {
    expect(
      render(
        ready(
          edit(CONFIRMATION, (copy) => {
            confirmationOf(copy).summary = null;
          }) as LaboratorySearchConfirmation,
        ),
      ),
    ).toContain('Todavía no tiene resumen');
    expect(
      render(
        ready(
          edit(CONFIRMATION, (copy) => {
            summaryOf(copy).statistics = 'inconsistent';
          }) as LaboratorySearchConfirmation,
        ),
      ),
    ).toContain('Sus estadísticos no cuadran');
    expect(
      render(
        ready(
          edit(CONFIRMATION, (copy) => {
            (summaryOf(copy).summary as Json).outcome = 'interrupted';
          }) as LaboratorySearchConfirmation,
        ),
      ),
    ).toMatch(/Interrumpida en el tope de 12 h[\s\S]*Llegó a su tope de 12 horas/u);
    expect(
      render(
        ready(
          edit(CONFIRMATION, (copy) => {
            (summaryOf(copy).summary as Json).outcome = 'interrupted';
          }) as LaboratorySearchConfirmation,
        ),
      ),
    ).not.toContain('48 h');
    const none = render(ready({ search_id: SEARCH_ID, confirmation: null }));
    expect(none).toContain('Esta búsqueda no tiene confirmación en ticks');
    expect(none).not.toContain('Sus repeticiones en ticks');
    expect(render({ kind: 'loading', searchId: SEARCH_ID })).toContain('Cargando la confirmación');
    expect(
      render({ kind: 'error', searchId: SEARCH_ID, message: 'Sin red.', unauthenticated: true }),
    ).toContain('No se pudo cargar la confirmación');
  });

  it('solo la piden y la muestran las búsquedas del oro en velas', () => {
    const market = SEARCHES_FIXTURE.spec.market;
    const entry = (data: string, symbol: string) => ({
      search_id: SEARCH_ID,
      registered_at_utc: '2026-12-28T00:00:00.000Z',
      market: { ...market, data, symbol },
      windows: SEARCHES_FIXTURE.spec.windows,
      summary: {
        summary_id: `sha256:${'5'.repeat(64)}`,
        summarized_at_utc: '2026-12-29T00:00:00.000Z',
        outcome: 'completed',
        finalists: 3,
      },
    });
    expect(confirmable(entry('deriv_candles', 'frxXAUUSD') as never)).toBe(true);
    expect(confirmable(entry('ticks', 'frxXAUUSD') as never)).toBe(false);
    expect(confirmable(entry('deriv_candles', 'frxEURUSD') as never)).toBe(false);
    const view = (data: string) =>
      renderToStaticMarkup(
        <RepeticionesView
          searches={{
            kind: 'ready',
            data: {
              searches: [entry(data, 'frxXAUUSD')],
              truncated: false,
            } as unknown as LaboratorySearches,
            readAtUtc: READ_AT,
          }}
          openId={SEARCH_ID}
          finalists={{ kind: 'none' }}
          backtests={{ kind: 'none' }}
          confirmation={ready(CONFIRMATION)}
          confirmationBacktests={{ kind: 'ready', data: PAGE, readAtUtc: READ_AT }}
        />,
      );
    expect(view('deriv_candles')).toContain('Confirmación en ticks');
    expect(view('ticks')).not.toContain('Confirmación en ticks');
  });

  it('el detalle de una repetición de la confirmación dice de qué confirmación es', () => {
    const html = renderToStaticMarkup(
      <BacktestView
        state={{
          kind: 'ready',
          data: { backtest: ENTRY, spec: null, result: null } as never,
          readAtUtc: READ_AT,
        }}
      />,
    );
    expect(html).toContain('Confirmación en ticks');
    expect(html).toContain(CONFIRMATION_ID);
  });
});

describe('las lecturas de la confirmación, sin el token CSRF', () => {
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

  it('GET al mismo origen por la búsqueda, sin cuerpo ni token; otra búsqueda o sin la forma del contrato, «unexpected»', async () => {
    const requests = stubFetch(200, CONFIRMATION);
    await expect(api.laboratorySearchConfirmation(SEARCH_ID)).resolves.toEqual(CONFIRMATION);
    expect(requests[0]?.path).toBe(
      `/api/v1/laboratorio/busquedas/${encodeURIComponent(SEARCH_ID)}/confirmacion`,
    );
    expect(requests[0]?.init?.method).toBe('GET');
    expect(JSON.stringify(requests[0]?.init?.headers ?? {})).not.toMatch(/csrf/iu);
    expect(requests[0]?.init?.body).toBeUndefined();
    stubFetch(200, CONFIRMATION);
    await expect(
      api.laboratorySearchConfirmation(`sha256:${'8'.repeat(64)}`),
    ).rejects.toMatchObject({ failure: { code: 'unexpected' } });
    const pages = stubFetch(200, PAGE);
    await expect(api.laboratoryConfirmationBacktests(SEARCH_ID, 1)).resolves.toEqual(PAGE);
    expect(pages[0]?.path).toBe(
      `/api/v1/laboratorio/busquedas/${encodeURIComponent(SEARCH_ID)}/confirmacion/repeticiones?page=1`,
    );
    stubFetch(200, { ...PAGE, extra: true });
    await expect(api.laboratoryConfirmationBacktests(SEARCH_ID, 1)).rejects.toMatchObject({
      failure: { code: 'unexpected' },
    });
  });
});
