/**
 * Las 5 finalistas con menor caída en el Laboratorio de la web servida por la API (ADR-0027 §6, «Las
 * 5 finalistas»; PR 5b de su §9; concepto de interfaz §16): la forma de su respuesta, contrastada con
 * el esquema de `@buoh/contracts`; sus cuentas en palabras; la tarjeta en cada estado, con su marca
 * «No es evidencia» y el bloque de contexto de cada finalista, sin controles para cambiar nada; y su
 * lectura de la API, sin el token CSRF. Los documentos son los ejemplos de packages/contracts, con
 * variantes sintéticas que cumplen sus reglas.
 */
import { readFileSync } from 'node:fs';

import {
  backtestResultSchema,
  deriveBacktestId,
  deriveStrategyVersionId,
  LABORATORY_FINALISTS_MIN_TRADES as CONTRACT_MIN_TRADES,
  LABORATORY_FINALISTS_SHOWN as CONTRACT_SHOWN,
  laboratorySearchFinalistsSchema,
  researchDocumentSha256,
  type BacktestResult,
  type BacktestSpec,
  type LaboratorySearchFinalists,
  type StrategyDefinition,
} from '@buoh/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { api } from '../src/components/auth/api';
import { ENGINE_HELP } from '../src/components/laboratorio/ayuda-motor';
import { FinalistasView, type FinalistsState } from '../src/components/laboratorio/Finalistas';
import {
  LABORATORY_FINALISTS_MIN_TRADES,
  LABORATORY_FINALISTS_SHOWN,
  readLaboratorySearchFinalists,
} from '../src/components/laboratorio/respuesta-backtests';
import { excludedRows, finalistsCountText } from '../src/components/laboratorio/textos-backtests';

type Json = Record<string, unknown>;
const BACKTESTS = JSON.parse(
  readFileSync(
    new URL('../../../packages/contracts/test/fixtures/backtest-contracts.json', import.meta.url),
    'utf8',
  ),
) as { spec: BacktestSpec; result: BacktestResult };
const JOB = JSON.parse(
  readFileSync(
    new URL(
      '../../../packages/contracts/test/fixtures/research-backtest-job-contracts.json',
      import.meta.url,
    ),
    'utf8',
  ),
) as { job: { backtests: { definition: StrategyDefinition }[] } };
const missing = (): never => {
  throw new Error('Faltan los ejemplos.');
};
const BASE_DEFINITION = JOB.job.backtests[0]?.definition ?? missing();
const METRICS = BACKTESTS.result.metrics ?? missing();
const SEARCH_ID = `sha256:${'9'.repeat(64)}`;
const OTHER_ID = `sha256:${'7'.repeat(64)}`;
const READ_AT = '2026-12-11T13:00:00.000Z';
const NO_CONTROLS = /<input|<form|Aprobar|Rechazar|Editar|Arrancar|Detener/u;

const percentOfCapital = (cents: number) => {
  const micro = Math.abs(cents) * 1000;
  return `${cents < 0 ? '-' : ''}${String(Math.floor(micro / 1_000_000))}.${String(micro % 1_000_000).padStart(6, '0')}`;
};

/** Una finalista que entra: su definición, su BacktestSpec y un resultado que cumple sus reglas. */
function finalist(n: number, drawdown = '1.000000', net = 450, trades = 40) {
  const definition = { ...BASE_DEFINITION, description: `Finalista ${String(n)}` };
  const version = deriveStrategyVersionId(definition);
  const spec = { ...BACKTESTS.spec, strategy_version_id: version };
  const backtestId = deriveBacktestId(spec);
  const result = backtestResultSchema.parse({
    ...BACKTESTS.result,
    backtest_id: backtestId,
    parts: BACKTESTS.result.parts.map((part) =>
      part.part_class === 'positions' ? { ...part, row_count: trades } : part,
    ),
    metrics: {
      ...METRICS,
      trade_count: trades,
      trades_by_close_cause: [
        { cause: 'expiry', count: trades - 1 },
        { cause: 'stop_loss', count: 1 },
      ],
      net_result_cents: net,
      net_result_percent: percentOfCapital(net),
      wins: {
        ...METRICS.wins,
        sum_cents: net + 500,
        mean_cents: net + 500,
        median_cents: net + 500,
        largest_cents: net + 500,
      },
      max_drawdown: { ...METRICS.max_drawdown, percent: drawdown },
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
      registered_at_utc: '2026-12-10T12:00:00.000Z',
    },
    result,
    spec,
    definition,
  } as unknown as LaboratorySearchFinalists['shown'][number];
}

const SHOWN = [
  finalist(11, '0.250000', -400),
  finalist(6, '0.500000', 200),
  finalist(9, '0.500000', 200),
  finalist(4, '0.500000', 100),
  finalist(1, '1.500000'),
];
const FINALISTS: LaboratorySearchFinalists = {
  search_id: SEARCH_ID,
  finalists: 12,
  eligible: 7,
  excluded: { not_registered: 1, failed: 1, mismatch: 1, unreadable: 1, few_trades: 1 },
  shown: SHOWN,
};
const NONE = { not_registered: 0, failed: 0, mismatch: 0, unreadable: 0, few_trades: 0 };

const clone = <T,>(value: T): T => structuredClone(value);
function edit(value: unknown, change: (copy: Json) => void): unknown {
  const copy = clone(value) as Json;
  change(copy);
  return copy;
}
const shownOf = (copy: Json) => copy.shown as Json[];

describe('la respuesta de las finalistas, como el contrato', () => {
  it('las cifras son las de los contratos', () => {
    expect(LABORATORY_FINALISTS_SHOWN).toBe(CONTRACT_SHOWN);
    expect(LABORATORY_FINALISTS_MIN_TRADES).toBe(CONTRACT_MIN_TRADES);
  });

  it('los ejemplos cumplen el esquema, y la web los acepta tal cual', () => {
    const samples = [
      FINALISTS,
      {
        ...FINALISTS,
        shown: [{ ...finalist(2), spec: null, definition: null }],
        finalists: 1,
        eligible: 1,
        excluded: NONE,
      },
      { ...FINALISTS, shown: [], finalists: 0, eligible: 0, excluded: NONE },
      {
        ...FINALISTS,
        shown: [finalist(3, '1.000000', 450, 30)],
        finalists: 1,
        eligible: 1,
        excluded: NONE,
      },
      // Dos finalistas con la misma definición comparten su repetición.
      {
        ...FINALISTS,
        shown: [finalist(3), { ...finalist(3), candidate_number: 12 }],
        finalists: 2,
        eligible: 2,
        excluded: NONE,
      },
    ];
    for (const sample of samples) {
      expect(laboratorySearchFinalistsSchema.safeParse(sample).success).toBe(true);
      expect(readLaboratorySearchFinalists(sample, SEARCH_ID)).toEqual(sample);
    }
  });

  it('rechaza otra búsqueda, cuentas que no suman, el orden, una que no entra y un campo de más', () => {
    expect(readLaboratorySearchFinalists(FINALISTS, OTHER_ID)).toBeNull();
    const broken: [string, unknown][] = [
      ['un campo de más', { ...FINALISTS, extra: 1 }],
      ['las cuentas no suman', { ...FINALISTS, finalists: 13 }],
      ['muestra menos de 5', { ...FINALISTS, shown: SHOWN.slice(0, 4) }],
      ['fuera de orden', { ...FINALISTS, shown: [SHOWN[1], SHOWN[0], ...SHOWN.slice(2)] }],
      ['repetida', { ...FINALISTS, shown: [SHOWN[0], SHOWN[0], ...SHOWN.slice(2)] }],
      [
        '29 operaciones',
        {
          ...FINALISTS,
          shown: [finalist(3, '1.000000', 450, 29)],
          finalists: 1,
          eligible: 1,
          excluded: NONE,
        },
      ],
      [
        'de otra búsqueda',
        edit(FINALISTS, (copy) => {
          (shownOf(copy)[0]?.backtest as Json).search_id = OTHER_ID;
        }),
      ],
      [
        'de su confirmación en ticks',
        edit(FINALISTS, (copy) => {
          (shownOf(copy)[0]?.backtest as Json).confirmation_id = OTHER_ID;
        }),
      ],
      [
        'con una variante',
        edit(FINALISTS, (copy) => {
          Object.assign(shownOf(copy)[0]?.backtest as Json, {
            variant: 'latency_0',
            parity: 'not_compared',
          });
        }),
      ],
      [
        'que no coincide',
        edit(FINALISTS, (copy) => {
          (shownOf(copy)[0]?.backtest as Json).parity = 'mismatch';
        }),
      ],
      [
        'otro resultado',
        edit(FINALISTS, (copy) => {
          const first = shownOf(copy)[0];
          if (first !== undefined) first.result = clone(SHOWN[1]?.result);
        }),
      ],
      [
        'otro BacktestSpec',
        edit(FINALISTS, (copy) => {
          const first = shownOf(copy)[0];
          if (first !== undefined) first.spec = clone(SHOWN[1]?.spec);
        }),
      ],
      [
        'sin una cuenta',
        edit(FINALISTS, (copy) => {
          Reflect.deleteProperty(copy.excluded as Json, 'unreadable');
        }),
      ],
    ];
    for (const [name, value] of broken) {
      expect(laboratorySearchFinalistsSchema.safeParse(value).success, name).toBe(false);
      expect(readLaboratorySearchFinalists(value, SEARCH_ID), name).toBeNull();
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
    1,
    5,
    7,
    12,
    29,
    30,
    -1,
    1.5,
    '',
    'x',
    '0.500000',
    '10.000000',
    true,
    [],
    {},
    'validation',
    'train',
    'latency_0',
    'completed',
    'failed',
    'match',
    'mismatch',
    'not_compared',
    '2026-12-10T12:00:00.000Z',
    SEARCH_ID,
    OTHER_ID,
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
   * Pone en cada finalista las identidades que la web no comprueba, desde sus documentos: la versión
   * de estrategia desde su definición, la identidad de la repetición desde su BacktestSpec y el
   * nombre del resultado, para que un hash no sea la única diferencia con el esquema.
   */
  function withIds(value: unknown): unknown {
    const shown = (value as Json | null)?.shown;
    if (!Array.isArray(shown)) {
      return value;
    }
    for (const item of shown as unknown[]) {
      if (typeof item !== 'object' || item === null) {
        continue;
      }
      const record = item as Json;
      const entry = record.backtest as Json | null | undefined;
      if (typeof entry !== 'object' || entry === null) {
        continue;
      }
      const spec = record.spec as Json | null | undefined;
      const result = record.result as Json | null | undefined;
      try {
        if (typeof record.definition === 'object' && record.definition !== null) {
          const version = deriveStrategyVersionId(record.definition as StrategyDefinition);
          if (
            typeof spec === 'object' &&
            spec !== null &&
            spec.strategy_version_id === entry.strategy_version_id
          ) {
            spec.strategy_version_id = version;
          }
          entry.strategy_version_id = version;
        }
      } catch {
        // Sin JCS no es una definición.
      }
      try {
        if (typeof spec === 'object' && spec !== null) {
          const id = deriveBacktestId(spec as BacktestSpec);
          if (
            typeof result === 'object' &&
            result !== null &&
            result.backtest_id === entry.backtest_id
          ) {
            result.backtest_id = id;
          }
          entry.backtest_id = id;
        }
      } catch {
        // Sin JCS no es un BacktestSpec.
      }
      try {
        if (typeof result === 'object' && result !== null) {
          entry.result_sha256 = researchDocumentSha256(result as never);
        }
      } catch {
        // Sin JCS no es un resultado.
      }
    }
    return value;
  }

  /**
   * Lo que el esquema rechaza y la web acepta solo pueden ser las reglas dentro del resultado, del
   * BacktestSpec y de la definición, que comprueba la API y no la web: fallos `custom` dentro de uno
   * de los tres.
   */
  function onlyRulesInsideDocuments(
    issues: readonly { readonly code: string; readonly path: readonly PropertyKey[] }[],
  ) {
    const inside = (path: readonly PropertyKey[]) =>
      path[0] === 'shown' &&
      (path[2] === 'spec' || path[2] === 'result' || path[2] === 'definition') &&
      path.length > 3;
    return (
      issues.length > 0 && issues.every((issue) => issue.code === 'custom' && inside(issue.path))
    );
  }

  it('da lo mismo que el esquema en miles de respuestas cambiadas al azar, salvo las reglas dentro de los documentos', () => {
    const random = seeded(2026_12_11);
    let accepted = 0;
    for (let round = 0; round < 3000; round += 1) {
      const value = withIds(
        mutate(round % 7 === 0 ? mutate(FINALISTS, random) : FINALISTS, random),
      );
      const web = readLaboratorySearchFinalists(value, SEARCH_ID) !== null;
      const label = JSON.stringify(value).slice(0, 1500);
      const parsed = laboratorySearchFinalistsSchema.safeParse(value);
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

describe('las cuentas de las finalistas en palabras', () => {
  it('cuántas tiene, cuántas entran y por qué quedan fuera las demás', () => {
    expect(finalistsCountText(FINALISTS)).toBe(
      'De sus 12 finalistas, entran 7 y quedan fuera 5, por los motivos de debajo. Se muestran debajo las 5 con menor caída.',
    );
    expect(
      finalistsCountText({
        ...FINALISTS,
        finalists: 2,
        eligible: 2,
        excluded: NONE,
        shown: SHOWN.slice(0, 2),
      }),
    ).toBe('De sus 2 finalistas, entran 2 y ninguna queda fuera. Se muestran todas debajo.');
    expect(
      finalistsCountText({
        ...FINALISTS,
        finalists: 2,
        eligible: 1,
        excluded: { ...NONE, few_trades: 1 },
        shown: SHOWN.slice(0, 1),
      }),
    ).toBe(
      'De sus 2 finalistas, entra 1 y queda fuera 1, por los motivos de debajo. Se muestra debajo.',
    );
    expect(
      finalistsCountText({
        ...FINALISTS,
        finalists: 1,
        eligible: 0,
        excluded: { ...NONE, not_registered: 1 },
        shown: [],
      }),
    ).toBe('De sus 1 finalista, no entra ninguna: no hay ninguna que mostrar.');
    expect(
      finalistsCountText({ ...FINALISTS, finalists: 0, eligible: 0, excluded: NONE, shown: [] }),
    ).toBe('Esta búsqueda no tiene finalistas: no llegó a medir ninguna candidata en validación.');
    expect(
      excludedRows({ not_registered: 1, failed: 2, mismatch: 3, unreadable: 4, few_trades: 5 }),
    ).toEqual([
      ['Sin su repetición sobre validación registrada', '1'],
      ['Su repetición falló', '2'],
      ['Su repetición no coincide con el motor', '3'],
      ['Su resultado falta o no vale', '4'],
      ['Con menos de 30 operaciones', '5'],
    ]);
  });

  it('la ayuda explica la tarjeta, sus cifras y su marca', () => {
    const terms = ENGINE_HELP.flatMap((group) => group.terms.map((item) => item.term));
    for (const term of ['Las 5 finalistas con menor caída', 'Peor caída', 'No es evidencia']) {
      expect(terms).toContain(term);
    }
  });
});

describe('la tarjeta de las finalistas, en cada estado', () => {
  const render = (state: FinalistsState) => renderToStaticMarkup(<FinalistasView state={state} />);

  it('cargando, un fallo con y sin sesión, y siempre la marca «No es evidencia»', () => {
    const loading = render({ kind: 'loading', searchId: SEARCH_ID });
    expect(loading).toContain('Cargando las finalistas…');
    expect(loading).toContain('No es evidencia');
    const failed = render({
      kind: 'error',
      searchId: SEARCH_ID,
      message: 'El almacenamiento de los datos no responde ahora mismo.',
      unauthenticated: false,
    });
    expect(failed).toContain('No se pudieron cargar las finalistas');
    expect(failed).not.toContain('href="/acceso"');
    expect(
      render({
        kind: 'error',
        searchId: SEARCH_ID,
        message: 'Tu sesión no es válida.',
        unauthenticated: true,
      }),
    ).toContain('href="/acceso"');
  });

  it('las 5, en su orden, con sus reglas en palabras y sus cifras con su bloque de contexto', () => {
    const html = render({ kind: 'ready', data: FINALISTS, readAtUtc: READ_AT });
    expect(html).toContain('Las 5 finalistas con menor caída');
    expect(html).toContain('No es evidencia');
    expect(html).toContain('no de la réplica de buoh');
    expect(html).toContain('un resultado del pasado no promete nada');
    expect(html).toContain('De sus 12 finalistas, entran 7');
    expect(html).toContain('Con menos de 30 operaciones');
    const order = [
      '1. Candidata 11',
      '2. Candidata 6',
      '3. Candidata 9',
      '4. Candidata 4',
      '5. Candidata 1',
    ];
    const places = order.map((title) => html.indexOf(title));
    expect(places.every((place) => place >= 0)).toBe(true);
    expect([...places].sort((a, b) => a - b)).toEqual(places);
    expect(html).toContain('vector-evaluador v1.0.0');
    expect(html).toContain('Entra cuando');
    // Las cifras de su repetición sobre validación; una que pierde se muestra igual.
    expect(html).toContain('Peor caída');
    expect(html).toContain('−0,25 % del capital inicial');
    expect(html).toContain('−4,00 USD, −0,4 % del capital inicial');
    expect(html).toContain('2,00 USD, 0,2 % del capital inicial');
    expect(html).toContain('Operaciones');
    expect(html).toContain('>40<');
    expect(html).toContain('Días con datos');
    for (const term of [
      'Origen',
      'Período',
      'Muestra',
      'Costes',
      'Pérdidas',
      'Drawdown máximo',
      'Versión',
      'Limitaciones:',
    ]) {
      expect(html).toContain(term);
    }
    expect(html).toContain('Origen: backtest sobre datos pasados');
    expect(html).toContain('es investigación, no evidencia');
    expect(html.match(/Ver su repetición/gu)).toHaveLength(5);
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).toContain(
      'Leído el 11 dic 2026, 13:00:00 UTC; esta tarjeta no se actualiza sola.',
    );
    expect(html).not.toContain('Sus reglas no están guardadas');
    expect(html).not.toMatch(NO_CONTROLS);
  });

  it('sin definición, sin BacktestSpec, sin ninguna que entre y sin finalistas', () => {
    const blind = render({
      kind: 'ready',
      data: {
        ...FINALISTS,
        finalists: 1,
        eligible: 1,
        excluded: NONE,
        shown: [{ ...finalist(2), spec: null, definition: null }],
      },
      readAtUtc: READ_AT,
    });
    expect(blind).toContain('1. Candidata 2');
    expect(blind).toContain('Sus reglas no están guardadas');
    expect(blind).toContain('Sin su BacktestSpec, buoh no muestra ninguna cifra de esta finalista');
    expect(blind).not.toContain('USD');
    expect(blind).not.toContain('Entra cuando');
    expect(blind).toContain('Ver su repetición');
    const none = render({
      kind: 'ready',
      data: {
        ...FINALISTS,
        finalists: 3,
        eligible: 0,
        excluded: { ...NONE, mismatch: 3 },
        shown: [],
      },
      readAtUtc: READ_AT,
    });
    expect(none).toContain('no entra ninguna');
    expect(none).toContain('Su repetición no coincide con el motor');
    expect(none).not.toContain('Ver su repetición');
    const empty = render({
      kind: 'ready',
      data: { ...FINALISTS, finalists: 0, eligible: 0, excluded: NONE, shown: [] },
      readAtUtc: READ_AT,
    });
    expect(empty).toContain('Esta búsqueda no tiene finalistas');
    expect(empty).not.toContain('Su repetición falló');
  });
});

describe('la lectura de las finalistas, sin el token CSRF', () => {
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

  it('por su búsqueda; las de otra son «unexpected», y un 404 llega con su código', async () => {
    const requests = stubFetch(200, FINALISTS);
    await expect(api.laboratorySearchFinalists(SEARCH_ID)).resolves.toEqual(FINALISTS);
    expect(requests[0]?.path).toBe(
      `/api/v1/laboratorio/busquedas/${encodeURIComponent(SEARCH_ID)}/finalistas`,
    );
    const init = requests[0]?.init;
    expect(init?.method).toBe('GET');
    expect(init?.credentials).toBe('same-origin');
    expect(JSON.stringify(init?.headers ?? {})).not.toMatch(/csrf/iu);
    expect(init?.body).toBeUndefined();
    stubFetch(200, FINALISTS);
    await expect(api.laboratorySearchFinalists(OTHER_ID)).rejects.toMatchObject({
      failure: { code: 'unexpected' },
    });
    stubFetch(404, {
      error: { code: 'not_found', request_id: '7c2a4f9e-1f5b-4c3d-9a8e-2b6d0f1e3a5c' },
    });
    await expect(api.laboratorySearchFinalists(SEARCH_ID)).rejects.toMatchObject({
      failure: { code: 'not_found' },
    });
  });
});
