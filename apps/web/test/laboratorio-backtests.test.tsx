/**
 * Los backtests en el Laboratorio de la web servida por la API (ADR-0024 §10; PR 6b de su §12;
 * ADR-0032 §5; concepto de interfaz §17): la forma de las dos respuestas, la página de repeticiones
 * de una búsqueda y una repetición, contrastada con los esquemas de
 * `@buoh/contracts`; los importes, los porcentajes y el bloque de contexto en palabras; la vista en
 * cada estado, sin controles para cambiar nada; y las lecturas de la API, sin el token CSRF. Los
 * documentos son los ejemplos de packages/contracts, con sus SHA-256 calculados allí con Python, y sus
 * variantes, sintéticas.
 */
import { readFileSync } from 'node:fs';

import {
  deriveBacktestId,
  LABORATORY_BACKTESTS_PAGE_MAX as CONTRACT_PAGE_MAX,
  LABORATORY_BACKTESTS_PAGE_SIZE as CONTRACT_PAGE_SIZE,
  laboratoryBacktestsPageCount as contractPageCount,
  laboratoryBacktestSchema,
  laboratorySearchBacktestsSchema,
  researchDocumentSha256,
  type BacktestResult,
  type BacktestSpec,
  type LaboratoryBacktest,
  type LaboratorySearchBacktests,
} from '@buoh/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { api } from '../src/components/auth/api';
import { LaboratorioReal } from '../src/components/LaboratorioReal';
import {
  BacktestsView,
  BacktestView,
  type BacktestsPageState,
  type BacktestState,
} from '../src/components/laboratorio/Backtests';
import {
  LABORATORY_BACKTESTS_PAGE_MAX,
  LABORATORY_BACKTESTS_PAGE_SIZE,
  laboratoryBacktestsPageCount,
  readLaboratoryBacktest,
  readLaboratorySearchBacktests,
} from '../src/components/laboratorio/respuesta-backtests';
import {
  apartText,
  backtestContext,
  causesText,
  centsText,
  drawdownText,
  fixed6PercentText,
  fixed6Text,
  OMIT_CAUSE_NAMES,
} from '../src/components/laboratorio/textos-backtests';

type Json = Record<string, unknown>;
const FIXTURE = JSON.parse(
  readFileSync(
    new URL('../../../packages/contracts/test/fixtures/backtest-contracts.json', import.meta.url),
    'utf8',
  ),
) as { spec: BacktestSpec; result: BacktestResult; failed: BacktestResult };

/** Los SHA-256 de los JCS del resultado y del fallido del ejemplo, calculados con Python (PR 6a). */
const RESULT_SHA256 = '08c6c8184500aca90a204dec2edb0f005a7b126902cffca27e438b50848efb9e';
const FAILED_SHA256 = '72a0aa93d42404801afed3f9faff77691ebce8a67f40cc58ef0e7a8e9cd5552e';
const BACKTEST_ID = FIXTURE.result.backtest_id;
const SEARCH_ID = `sha256:${'9'.repeat(64)}`;
const OTHER_ID = `sha256:${'7'.repeat(64)}`;
const READ_AT = '2026-11-24T13:00:00.000Z';

const ENTRY = {
  backtest_id: BACKTEST_ID,
  search_id: SEARCH_ID,
  confirmation_id: null,
  strategy_version_id: FIXTURE.spec.strategy_version_id,
  window: 'validation',
  variant: null,
  status: 'completed',
  error_code: null,
  parity: 'match',
  result_sha256: RESULT_SHA256,
  registered_at_utc: '2026-11-24T12:00:00.000Z',
} as const;
const FAILED_ENTRY = {
  ...ENTRY,
  backtest_id: FIXTURE.failed.backtest_id,
  variant: 'latency_2000',
  status: 'failed',
  error_code: 'interrupted',
  parity: 'not_compared',
  result_sha256: FAILED_SHA256,
  registered_at_utc: '2026-11-24T11:00:00.000Z',
} as const;
/** Una página de repeticiones de la búsqueda `SEARCH_ID`, con sus totales por `count`. */
function pageWith(
  backtests: readonly unknown[],
  { page = 1, count = backtests.length }: { page?: number; count?: number } = {},
): LaboratorySearchBacktests {
  return {
    search_id: SEARCH_ID,
    page,
    page_count: Math.max(1, Math.ceil(count / 10)),
    backtest_count: count,
    backtests,
  } as unknown as LaboratorySearchBacktests;
}
const BACKTESTS = pageWith([ENTRY, FAILED_ENTRY]);
/** `count` repeticiones distintas, de la más nueva a la más vieja. */
const distinct = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    ...ENTRY,
    backtest_id: `sha256:${index.toString(16).padStart(64, '0')}`,
    registered_at_utc: new Date(Date.parse(ENTRY.registered_at_utc) - index * 1000).toISOString(),
  }));
/** Lo que pide la web de una página: su búsqueda y su número, los de la respuesta. */
const readPage = (value: unknown) => {
  const record = (value ?? {}) as Json;
  return readLaboratorySearchBacktests(
    value,
    typeof record.search_id === 'string' ? record.search_id : SEARCH_ID,
    typeof record.page === 'number' ? record.page : 1,
  );
};

const BACKTEST = {
  backtest: ENTRY,
  spec: FIXTURE.spec,
  result: FIXTURE.result,
} as unknown as LaboratoryBacktest;
const FAILED_BACKTEST = {
  backtest: FAILED_ENTRY,
  spec: null,
  result: FIXTURE.failed,
} as unknown as LaboratoryBacktest;

const clone = <T,>(value: T): T => structuredClone(value);

function edit(value: unknown, change: (copy: Json) => void): unknown {
  const copy = clone(value) as Json;
  change(copy);
  return copy;
}

describe('las respuestas del Laboratorio sobre los backtests, como el contrato', () => {
  it('el tamaño de página, la página más alta y las páginas de cada cuenta son los de los contratos', () => {
    expect(LABORATORY_BACKTESTS_PAGE_SIZE).toBe(CONTRACT_PAGE_SIZE);
    expect(LABORATORY_BACKTESTS_PAGE_MAX).toBe(CONTRACT_PAGE_MAX);
    for (let count = 0; count <= 41; count += 1) {
      expect(laboratoryBacktestsPageCount(count), String(count)).toBe(contractPageCount(count));
    }
  });

  it('los ejemplos cumplen el esquema, con sus identidades, y la web los acepta tal cual', () => {
    expect(deriveBacktestId(FIXTURE.spec)).toBe(BACKTEST_ID);
    expect(researchDocumentSha256(FIXTURE.result as never)).toBe(RESULT_SHA256);
    expect(researchDocumentSha256(FIXTURE.failed as never)).toBe(FAILED_SHA256);

    for (const sample of [
      BACKTESTS,
      pageWith([]),
      // Una después de la última, vacía con sus totales; la última, con las que quedan.
      pageWith([], { page: 4, count: 30 }),
      pageWith(distinct(1), { page: 3, count: 21 }),
      pageWith(distinct(10), { page: 2, count: 20 }),
      // 10 justas son una página llena, y la 2, vacía.
      pageWith(distinct(10)),
      pageWith([], { page: 2, count: 10 }),
    ]) {
      expect(laboratorySearchBacktestsSchema.safeParse(sample).success).toBe(true);
      expect(readPage(sample)).toEqual(sample);
    }
    for (const sample of [
      BACKTEST,
      FAILED_BACKTEST,
      { backtest: ENTRY, spec: null, result: null },
      { backtest: ENTRY, spec: FIXTURE.spec, result: null },
    ]) {
      expect(laboratoryBacktestSchema.safeParse(sample).success).toBe(true);
      expect(readLaboratoryBacktest(sample, sample.backtest.backtest_id)).toEqual(sample);
    }
  });

  it('rechaza lo que rechaza el esquema: claves de más, formatos, topes, las reglas de la fila, repetidas, orden y lo que no es de su fila', () => {
    const [high, low] = distinct(2).map((item) => ({
      ...item,
      registered_at_utc: ENTRY.registered_at_utc,
    }));
    const lists: unknown[] = [
      { ...BACKTESTS, extra: 1 },
      { ...BACKTESTS, backtests: [ENTRY, ENTRY] },
      { ...BACKTESTS, backtests: [FAILED_ENTRY, ENTRY] },
      // A igual hora, de la identidad mayor a la menor.
      pageWith([high, low]),
      pageWith(distinct(11)),
      // Los totales, y las que le tocan a cada página.
      { ...BACKTESTS, page_count: 2 },
      { ...BACKTESTS, backtest_count: 3 },
      pageWith(distinct(9), { count: 21 }),
      pageWith(distinct(2), { page: 3, count: 21 }),
      pageWith([], { page: 3, count: 30 }),
      pageWith([], { page: 0 }),
      pageWith([], { page: 100_000 }),
      { ...BACKTESTS, page: '1' },
      // Cada una, de su búsqueda.
      pageWith([{ ...ENTRY, search_id: OTHER_ID }]),
      // Las tres reglas de la tabla.
      pageWith([{ ...ENTRY, error_code: 'timeout' }]),
      pageWith([{ ...FAILED_ENTRY, error_code: null }]),
      pageWith([{ ...FAILED_ENTRY, window: 'train' }]),
      pageWith([{ ...FAILED_ENTRY, parity: 'match' }]),
      pageWith([{ ...ENTRY, parity: 'not_compared' }]),
      pageWith([{ ...ENTRY, error_code: 'job_invalid', status: 'failed' }]),
      pageWith([{ ...ENTRY, variant: 'latency_1000' }]),
      pageWith([{ ...ENTRY, registered_at_utc: '2026-11-24T12:00:00Z' }]),
    ];
    for (const sample of lists) {
      expect(
        laboratorySearchBacktestsSchema.safeParse(sample).success,
        JSON.stringify(sample),
      ).toBe(false);
      expect(readPage(sample)).toBeNull();
    }
    // Una página válida de otra búsqueda, o con otro número, no es la pedida.
    expect(readLaboratorySearchBacktests(pageWith([low, high]), SEARCH_ID, 1)).not.toBeNull();
    expect(readLaboratorySearchBacktests(BACKTESTS, OTHER_ID, 1)).toBeNull();
    expect(readLaboratorySearchBacktests(BACKTESTS, SEARCH_ID, 2)).toBeNull();
    // Una llena de 10, la 1 de 3, pedida como la 2: tiene las que le tocarían, pero no es la pedida.
    expect(
      readLaboratorySearchBacktests(pageWith(distinct(10), { count: 30 }), SEARCH_ID, 2),
    ).toBeNull();
    const details: unknown[] = [
      { ...BACKTEST, extra: 1 },
      // El resultado de otra repetición, o con otro estado.
      { ...BACKTEST, result: FIXTURE.failed },
      edit(BACKTEST, (copy) => {
        (copy.result as Json).backtest_id = OTHER_ID;
      }),
      // Un resultado de la repetición, pero fallido, con una fila terminada; y con otro código.
      edit(BACKTEST, (copy) => {
        (copy.result as Json).status = 'failed';
      }),
      {
        ...FAILED_BACKTEST,
        result: { ...FIXTURE.failed, error_code: 'timeout' },
      },
      // El BacktestSpec de otra versión de estrategia (y, por eso, de otra identidad).
      edit(BACKTEST, (copy) => {
        (copy.spec as Json).strategy_version_id = OTHER_ID;
      }),
      edit(BACKTEST, (copy) => {
        ((copy.spec as Json).execution as Json).cost_scale = '3';
      }),
      edit(BACKTEST, (copy) => {
        ((copy.spec as Json).versions as Json).backtest = 'backtest-2.0.0';
      }),
      edit(BACKTEST, (copy) => {
        ((copy.result as Json).metrics as Json).net_result_percent = '-0.000000';
      }),
      edit(BACKTEST, (copy) => {
        (((copy.result as Json).metrics as Json).max_drawdown as Json).percent = '-0.500000';
      }),
      edit(BACKTEST, (copy) => {
        ((copy.result as Json).environment as Json).runner = 'laptop';
      }),
      edit(BACKTEST, (copy) => {
        const [part] = (copy.result as Json).parts as Json[];
        if (part !== undefined) {
          part.part_index = 20;
        }
      }),
    ];
    for (const sample of details) {
      expect(laboratoryBacktestSchema.safeParse(sample).success).toBe(false);
      const requested = ((sample as Json).backtest as Json).backtest_id as string;
      expect(readLaboratoryBacktest(sample, requested)).toBeNull();
    }
  });

  it('los topes de cada campo: 10 repeticiones por página, la latencia, las partes, sus filas, los datasets y las fechas', () => {
    const full = pageWith(distinct(10), { count: 31 });
    expect(laboratorySearchBacktestsSchema.safeParse(full).success).toBe(true);
    expect(readPage(full)).toEqual(full);
    const over = pageWith(distinct(11), { count: 31 });
    expect(laboratorySearchBacktestsSchema.safeParse(over).success).toBe(false);
    expect(readPage(over)).toBeNull();
    const details: unknown[] = [
      edit(BACKTEST, (copy) => {
        ((copy.spec as Json).execution as Json).latency_ms = 5001;
      }),
      edit(BACKTEST, (copy) => {
        const [series] = (copy.spec as Json).series as Json[];
        if (series !== undefined) {
          series.dataset_ids = Array.from(
            { length: 10_001 },
            (_, index) => `sha256:${index.toString(16).padStart(64, '0')}`,
          );
        }
      }),
      edit(BACKTEST, (copy) => {
        (copy.spec as Json).window_to_utc = '2026-02-30T00:00:00.000Z';
      }),
      edit(BACKTEST, (copy) => {
        const [part] = (copy.result as Json).parts as Json[];
        if (part !== undefined) {
          part.row_count = 50_001;
        }
      }),
      edit(BACKTEST, (copy) => {
        const result = copy.result as Json;
        const [part] = result.parts as Json[];
        result.parts = Array.from({ length: 41 }, () => part);
      }),
    ];
    for (const sample of details) {
      expect(laboratoryBacktestSchema.safeParse(sample).success).toBe(false);
      expect(readLaboratoryBacktest(sample, BACKTEST_ID)).toBeNull();
    }
  });

  it('el detalle tiene que ser el pedido', () => {
    expect(readLaboratoryBacktest(BACKTEST, OTHER_ID)).toBeNull();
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
    2,
    20,
    -1,
    -500,
    1.5,
    '',
    'x',
    '1',
    '1.5',
    '0.500000',
    '-0.450000',
    '-0.000000',
    true,
    false,
    [],
    {},
    'R_100',
    'train',
    'validation',
    'latency_0',
    'completed',
    'failed',
    'interrupted',
    'match',
    'not_compared',
    'stop_loss',
    'signal_pending',
    'data_stale',
    'decisions',
    'vps',
    '1.0.0',
    'backtest-1.0.0',
    '2026-11-24T12:00:00.000Z',
    '2026-11-24T12:00:00Z',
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
   * Pone las identidades que la web no comprueba, la de la fila desde su `BacktestSpec` y el nombre
   * del resultado, para que un hash no sea la única diferencia con el esquema. Un resultado que era
   * del backtest pasa a la identidad nueva.
   */
  function withIds(value: unknown): unknown {
    if (typeof value !== 'object' || value === null) {
      return value;
    }
    const record = value as Json;
    const entry = record.backtest as Json | null | undefined;
    if (typeof entry !== 'object' || entry === null) {
      return value;
    }
    const result = record.result as Json | null | undefined;
    if (typeof record.spec === 'object' && record.spec !== null) {
      try {
        const id = deriveBacktestId(record.spec as BacktestSpec);
        if (
          typeof result === 'object' &&
          result !== null &&
          result.backtest_id === entry.backtest_id
        ) {
          result.backtest_id = id;
        }
        entry.backtest_id = id;
      } catch {
        // Sin JCS no es un BacktestSpec: se queda con la identidad que tenía.
      }
    }
    if (typeof result === 'object' && result !== null) {
      try {
        entry.result_sha256 = researchDocumentSha256(result as never);
      } catch {
        // Sin JCS no es un resultado.
      }
    }
    return value;
  }

  /**
   * Lo que el esquema rechaza y la web acepta solo pueden ser las reglas entre los campos del
   * `BacktestSpec` y del resultado, que comprueba la API y no la web: fallos `custom` dentro de uno
   * de los dos.
   */
  function onlyRulesInsideDocuments(
    issues: readonly { readonly code: string; readonly path: readonly PropertyKey[] }[],
  ) {
    const inside = (path: readonly PropertyKey[]) =>
      (path[0] === 'spec' || path[0] === 'result') && path.length > 1;
    return (
      issues.length > 0 && issues.every((issue) => issue.code === 'custom' && inside(issue.path))
    );
  }

  it('da lo mismo que el esquema en miles de respuestas cambiadas al azar, salvo las reglas dentro de los documentos', () => {
    const random = seeded(2026_12_06);
    const idOf = (value: unknown) => {
      const id = ((value as Json | null)?.backtest as Json | null | undefined)?.backtest_id;
      return typeof id === 'string' ? id : '';
    };
    const cases: {
      read: (value: unknown) => boolean;
      schema: {
        safeParse: (value: unknown) =>
          | { success: true }
          | {
              success: false;
              error: { issues: readonly { code: string; path: readonly PropertyKey[] }[] };
            };
      };
      base: unknown;
    }[] = [
      {
        read: (value) => readPage(value) !== null,
        schema: laboratorySearchBacktestsSchema,
        base: BACKTESTS,
      },
      {
        read: (value) => readLaboratoryBacktest(value, idOf(value)) !== null,
        schema: laboratoryBacktestSchema,
        base: BACKTEST,
      },
      {
        read: (value) => readLaboratoryBacktest(value, idOf(value)) !== null,
        schema: laboratoryBacktestSchema,
        base: FAILED_BACKTEST,
      },
    ];
    let accepted = 0;
    let onlyByTheWeb = 0;
    for (let round = 0; round < 4500; round += 1) {
      const current = cases[round % cases.length];
      if (current === undefined) {
        continue;
      }
      const { base, read, schema } = current;
      const value = withIds(mutate(round % 7 === 0 ? mutate(base, random) : base, random));
      const web = read(value);
      const label = JSON.stringify(value).slice(0, 1500);
      const parsed = schema.safeParse(value);
      if (parsed.success) {
        expect(web, label).toBe(true);
        accepted += 1;
      } else if (web) {
        expect(onlyRulesInsideDocuments(parsed.error.issues), label).toBe(true);
        onlyByTheWeb += 1;
      }
    }
    // Las mutaciones no son todas inválidas: también prueban lo que se acepta.
    expect(accepted).toBeGreaterThan(200);
    expect(onlyByTheWeb).toBeGreaterThan(0);
  }, 120_000);
});

describe('los backtests en palabras', () => {
  const metrics = FIXTURE.result.metrics;
  if (metrics === null) {
    throw new Error('El ejemplo terminado tiene métricas.');
  }

  it('importes en USD y fracciones de 6 decimales, con coma y el signo menos tipográfico', () => {
    expect(centsText(450)).toBe('4,50 USD');
    expect(centsText(-500)).toBe('−5,00 USD');
    expect(centsText(0)).toBe('0,00 USD');
    expect(centsText(-7)).toBe('−0,07 USD');
    expect(fixed6Text('0.450000')).toBe('0,45');
    expect(fixed6Text('50.000000')).toBe('50');
    expect(fixed6Text('-0.004960')).toBe('−0,00496');
    expect(fixed6PercentText('0.285714')).toBe('0,285714 %');
  });

  it('la peor caída va en % del capital inicial, con signo menos, como en su gráfico', () => {
    expect(drawdownText(metrics.max_drawdown)).toBe(
      '−0,5 % del capital inicial, desde el máximo del 2 nov 2026, 00:00:12 UTC, valle el 2 nov 2026, 00:00:30 UTC; sin recuperar',
    );
    expect(drawdownText({ ...metrics.max_drawdown, recovery_ms: 90_000 })).toContain(
      'recuperada en 90 s',
    );
    expect(
      drawdownText({ percent: '0.000000', peak_utc: null, trough_utc: null, recovery_ms: null }),
    ).toBe('Ninguna');
  });

  it('el bloque de contexto tiene el origen, el período, la muestra, los costos con sus supuestos, las pérdidas, la caída, las versiones y las limitaciones', () => {
    const context = backtestContext(ENTRY, FIXTURE.spec, FIXTURE.result, metrics);
    expect(context.source).toBe('backtest');
    expect(context.period).toBe(
      'del 2 nov 2026, 00:00:00 UTC al 9 nov 2026, 00:00:00 UTC; los indicadores, desde el 1 nov 2026, 00:00:00 UTC',
    );
    expect(context.sample).toBe(
      '1000 eventos, 900 ticks y 0 velas usados, en 7 días con datos; 2 operaciones',
    );
    expect(context.costs).toContain('×1, con una latencia de 1000 ms');
    expect(context.costs).toContain('comisiones pagadas 0,36 USD');
    expect(context.costs).toContain('pago medio cotizado en un sube/baja, 19,50 USD');
    expect(context.costs).toContain(
      'antes de la primera cotización guardada, su costo, hacia atrás (2 decisiones)',
    );
    expect(context.losses).toBe(
      '1, que suman −5,00 USD; media −5,00 USD, mediana −5,00 USD, la mayor −5,00 USD',
    );
    expect(context.drawdown).toMatch(/^−0,5 % del capital inicial/u);
    expect(context.version).toContain('backtest-1.0.0, data-view-1.0.0');
    expect(context.version).toContain(
      'Node v24.22.0, @buoh/backtest 0.0.0 y @buoh/contracts 0.0.0',
    );
    expect(context.limitations).toContain('es investigación, no evidencia');
    expect(context.limitations).toContain('Un resultado del pasado no promete nada.');
    expect(context.limitations).not.toContain('velas de Deriv');
    expect(context.limitations).not.toContain('no coinciden');
    // Con velas de Deriv y una paridad que no coincide, las limitaciones lo dicen.
    const candles = backtestContext(
      { ...ENTRY, parity: 'mismatch' },
      FIXTURE.spec,
      {
        ...FIXTURE.result,
        assumptions: [{ assumption: 'deriv_candles_decision_price', decisions: 2 }],
      },
      metrics,
    );
    expect(candles.limitations).toContain('Con velas de Deriv');
    expect(candles.limitations).toContain('Sus decisiones no coinciden con las del motor');
  });

  it('el nombre de window_closing, como lo define ADR-0024, y una lista sin omisiones', () => {
    // window_closing: un sube/baja que vencería en el cierre de la ventana o después, o una entrada
    // que llegaría después de ella (ADR-0024 §3 y §6).
    expect(
      causesText(
        [
          { cause: 'signal_pending', count: 3 },
          { cause: 'window_closing', count: 1 },
        ],
        OMIT_CAUSE_NAMES,
      ),
    ).toBe('señal pendiente: 3; entraría o vencería en el cierre de la ventana o después: 1');
    expect(causesText([], OMIT_CAUSE_NAMES)).toBe('Ninguna');
  });

  it('los resultados aparte, contados por su clase', () => {
    expect(apartText(metrics)).toBe(
      'De sus 2 posiciones: 0 con un resultado estimado, por un tramo sin datos o una vela que falta; 0 liquidadas al cerrar la ventana; 0 con una cotización de más de 1 hora; 1 con el costo supuesto hacia atrás; 1 con los contratos supuestos hacia atrás.',
    );
    expect(apartText({ ...metrics, trade_count: 0 })).toBe('Ninguno: no abrió ninguna posición.');
  });
});

const NO_CONTROLS = /<input|<form|Aprobar|Rechazar|Editar|Arrancar|Detener/u;

describe('la vista de las repeticiones, en cada estado', () => {
  const renderList = (state: BacktestsPageState, selectedId: string | null = null) =>
    renderToStaticMarkup(<BacktestsView state={state} selectedId={selectedId} />);
  const renderDetail = (state: BacktestState) =>
    renderToStaticMarkup(<BacktestView state={state} />);

  it('una página: cargando, vacía, error, la página con la elegida, sin identificador ni cifras, y sus páginas', () => {
    expect(renderList({ kind: 'loading', page: 2 })).toContain(
      'Cargando la página 2 de las repeticiones…',
    );
    const empty = renderList({ kind: 'ready', data: pageWith([]), readAtUtc: READ_AT });
    expect(empty).toContain('Todavía no tiene repeticiones');
    expect(empty).not.toContain('<table');
    const failed = renderList({
      kind: 'error',
      page: 1,
      message: 'El almacenamiento de los datos no responde ahora mismo.',
      unauthenticated: false,
    });
    expect(failed).toContain('No se pudo cargar la página 1 de las repeticiones');
    expect(failed).not.toContain('href="/acceso"');
    expect(
      renderList({
        kind: 'error',
        page: 1,
        message: 'Tu sesión no es válida.',
        unauthenticated: true,
      }),
    ).toContain('href="/acceso"');
    const html = renderList({ kind: 'ready', data: BACKTESTS, readAtUtc: READ_AT }, BACKTEST_ID);
    expect(html).toContain('24 nov 2026, 12:00:00 UTC');
    expect(html).toContain('>Validación<');
    expect(html).toContain('Validación · Latencia de 2000 ms');
    expect(html).toContain('Terminada');
    expect(html).toContain(
      'Falló: se interrumpió, por una señal o un reinicio del VPS (interrupted)',
    );
    expect(html).toContain('Coincide con el motor');
    expect(html).toContain('Sin comparar');
    expect(html).toContain('2 repeticiones; página 1 de 1.');
    // Sin el identificador ni la búsqueda, que están en el detalle.
    expect(html).not.toContain('Identificador');
    expect(html).not.toContain(`${BACKTEST_ID.slice(0, 19)}…`);
    expect(html).not.toContain(`${SEARCH_ID.slice(0, 19)}…`);
    expect(html).toContain('aria-haspopup="dialog"');
    // La que está abierta va marcada, sin aria-pressed: el botón no alterna nada.
    expect(html.match(/aria-current="true"/gu)).toHaveLength(1);
    expect(html).not.toContain('aria-pressed');
    expect(html).toContain('es investigación, no evidencia');
    expect(html).toContain('Leído el 24 nov 2026, 13:00:00 UTC; esta lista no se actualiza sola.');
    // La lista no lleva cifras de desempeño: van con su contexto en el detalle.
    expect(html).not.toContain('USD');
    expect(html).not.toMatch(NO_CONTROLS);
    // Una sola página no lleva botones de páginas; con varias, la actual va marcada.
    expect(html).not.toContain('Anterior');
    const middle = renderList({
      kind: 'ready',
      data: pageWith(distinct(10), { page: 2, count: 25 }),
      readAtUtc: READ_AT,
    });
    expect(middle).toContain('25 repeticiones; página 2 de 3.');
    expect(middle).toContain('Anterior');
    expect(middle).toContain('Siguiente');
    expect(middle).toMatch(/aria-current="page"[^>]*>(?:<span[^>]*>Página <\/span>)?2</u);
    // Mientras llega otra, sigue a la vista la que se veía, y la línea de estado lo dice.
    const next = renderList({
      kind: 'loading',
      page: 3,
      previous: pageWith(distinct(10), { page: 2, count: 25 }),
    });
    expect(next).toContain('<table');
    expect(next).toContain(
      '<p class="b-secondary w-small" aria-live="polite">Cargando la página 3 de las repeticiones…</p>',
    );
    expect(next).toContain('Anterior');
    expect(next).not.toContain('25 repeticiones; página 2 de 3.');
    // Si falla, también, con sus números para pedir otra.
    const retry = renderList({
      kind: 'error',
      page: 3,
      message: 'El almacenamiento de los datos no responde ahora mismo.',
      unauthenticated: false,
      previous: pageWith(distinct(10), { page: 2, count: 25 }),
    });
    expect(retry).toContain('No se pudo cargar la página 3 de las repeticiones');
    expect(retry).toContain('<table');
    expect(retry).toContain('Sigue a la vista la página de antes: 25 repeticiones; página 2 de 3.');
    expect(retry).toContain('Siguiente');
    const mismatch = renderList({
      kind: 'ready',
      data: pageWith([{ ...ENTRY, parity: 'mismatch' }]),
      readAtUtc: READ_AT,
    });
    expect(mismatch).toContain('No coincide con el motor');
  });

  it('la elegida: su resultado neto con su bloque de contexto entero y lo demás que mide', () => {
    expect(renderDetail({ kind: 'none' })).toContain('Elige una repetición de una búsqueda');
    expect(renderDetail({ kind: 'loading', backtestId: BACKTEST_ID })).toContain(
      'Cargando la repetición…',
    );
    expect(
      renderDetail({
        kind: 'error',
        backtestId: BACKTEST_ID,
        message: 'Tu sesión no es válida.',
        unauthenticated: true,
      }),
    ).toContain('href="/acceso"');
    const html = renderDetail({ kind: 'ready', data: BACKTEST, readAtUtc: READ_AT });
    expect(html).toContain(BACKTEST_ID);
    expect(html).toContain(SEARCH_ID);
    expect(html).toContain(FIXTURE.spec.strategy_version_id);
    expect(html).toContain('En el VPS del motor: una repetición de investigación, no evidencia');
    expect(html).toContain('Resultado neto, después de costos');
    expect(html).toContain('4,50 USD, 0,45 % del capital inicial');
    // El bloque de contexto: cada campo, con el origen backtest.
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
    expect(html).toContain('−0,5 % del capital inicial');
    expect(html).toContain(
      'R_100 (2 datasets), lotes_cotizaciones (1 dataset) y lotes_historia_r_100 (1 dataset)',
    );
    expect(html).toContain('8 filas de decisiones y 2 de posiciones, en 2 partes de permanente/');
    expect(html).toContain('50 %');
    expect(html).toContain('por su stop loss: 1');
    expect(html).toContain('señal pendiente: 3');
    expect(html).toContain('datos sin frescura: 4,04 s');
    expect(html).toContain('2 entregas retrasadas');
    expect(html).toContain('0,00496 % del tiempo de la ventana');
    expect(html).not.toContain('Las decisiones no coinciden con el motor');
    expect(html).not.toContain('Incluye');
    expect(html).not.toMatch(NO_CONTROLS);
  });

  it('una fallida, una que no coincide y lo que no vale', () => {
    const failed = renderDetail({ kind: 'ready', data: FAILED_BACKTEST, readAtUtc: READ_AT });
    expect(failed).toContain('Falló sin resultado');
    expect(failed).toContain('Su BacktestSpec no es válido');
    expect(failed).not.toContain('Resultado neto');
    expect(failed).not.toContain('USD');
    const mismatch = renderDetail({
      kind: 'ready',
      data: { ...BACKTEST, backtest: { ...ENTRY, parity: 'mismatch' } },
      readAtUtc: READ_AT,
    });
    expect(mismatch).toContain('Las decisiones no coinciden con el motor');
    // Sin su BacktestSpec, ninguna cifra: le faltaría su contexto.
    const blind = renderDetail({
      kind: 'ready',
      data: { ...BACKTEST, spec: null },
      readAtUtc: READ_AT,
    });
    expect(blind).toContain('Su BacktestSpec no es válido');
    expect(blind).toContain('Sin su BacktestSpec, buoh no muestra ninguna cifra');
    expect(blind).not.toContain('Resultado neto');
    expect(blind).not.toContain('USD');
    // Un resultado con posiciones estimadas lleva su marca encima de la cifra.
    const estimated = renderDetail({
      kind: 'ready',
      data: edit(BACKTEST, (copy) => {
        ((copy.result as Json).metrics as Json).estimated_positions = 1;
      }) as LaboratoryBacktest,
      readAtUtc: READ_AT,
    });
    expect(estimated).toContain('Incluye 1 resultado estimado');
    const invalid = renderDetail({
      kind: 'ready',
      data: { backtest: ENTRY, spec: FIXTURE.spec, result: null },
      readAtUtc: READ_AT,
    });
    expect(invalid).toContain('Su resultado no es válido');
    expect(invalid).toContain('08c6c8184500…');
    expect(invalid).not.toContain('Resultado neto');
  });

  it('la página no pide repeticiones al abrirse: sus filas esperan a las búsquedas, y sin ventanas abiertas', () => {
    const html = renderToStaticMarkup(<LaboratorioReal />);
    expect(html).toContain('Repeticiones y finalistas');
    expect(html).not.toContain('Cargando la página');
    expect(html).not.toContain('<dialog');
    expect(html).not.toContain('Resultado y contexto');
    expect(html).not.toMatch(/<button|<input|<form/u);
  });
});

describe('las lecturas de los backtests, sin el token CSRF', () => {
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

  const plainGet = (init: RequestInit | undefined) => {
    expect(init?.method).toBe('GET');
    expect(init?.credentials).toBe('same-origin');
    expect(JSON.stringify(init?.headers ?? {})).not.toMatch(/csrf/iu);
    expect(init?.body).toBeUndefined();
  };

  it('una página: GET al mismo origen por la búsqueda y el número, sin cuerpo ni token; otra búsqueda u otra página, o sin la forma del contrato, «unexpected»', async () => {
    const requests = stubFetch(200, BACKTESTS);
    await expect(api.laboratorySearchBacktests(SEARCH_ID, 1)).resolves.toEqual(BACKTESTS);
    expect(requests[0]?.path).toBe(
      `/api/v1/laboratorio/busquedas/${encodeURIComponent(SEARCH_ID)}/repeticiones?page=1`,
    );
    plainGet(requests[0]?.init);
    for (const [body, searchId, page] of [
      [{ ...BACKTESTS, extra: true }, SEARCH_ID, 1],
      [BACKTESTS, OTHER_ID, 1],
      [BACKTESTS, SEARCH_ID, 2],
    ] as const) {
      stubFetch(200, body);
      await expect(api.laboratorySearchBacktests(searchId, page)).rejects.toMatchObject({
        failure: { code: 'unexpected' },
      });
    }
    stubFetch(404, {
      error: { code: 'not_found', request_id: '7c2a4f9e-1f5b-4c3d-9a8e-2b6d0f1e3a5c' },
    });
    await expect(api.laboratorySearchBacktests(SEARCH_ID, 1)).rejects.toMatchObject({
      failure: { code: 'not_found' },
    });
  });

  it('una repetición: por su identidad; otra que la pedida es «unexpected», y un 404 o un not_ready llegan con su código', async () => {
    const requests = stubFetch(200, BACKTEST);
    await expect(api.laboratoryBacktest(BACKTEST_ID)).resolves.toEqual(BACKTEST);
    expect(requests[0]?.path).toBe(
      `/api/v1/laboratorio/backtests/${encodeURIComponent(BACKTEST_ID)}`,
    );
    plainGet(requests[0]?.init);
    stubFetch(200, BACKTEST);
    await expect(api.laboratoryBacktest(OTHER_ID)).rejects.toMatchObject({
      failure: { code: 'unexpected' },
    });
    stubFetch(404, {
      error: { code: 'not_found', request_id: '7c2a4f9e-1f5b-4c3d-9a8e-2b6d0f1e3a5c' },
    });
    await expect(api.laboratoryBacktest(BACKTEST_ID)).rejects.toMatchObject({
      failure: { code: 'not_found' },
    });
    stubFetch(503, {
      error: { code: 'not_ready', request_id: '7c2a4f9e-1f5b-4c3d-9a8e-2b6d0f1e3a5c' },
    });
    await expect(api.laboratoryBacktest(BACKTEST_ID)).rejects.toMatchObject({
      failure: { code: 'not_ready' },
    });
  });
});
