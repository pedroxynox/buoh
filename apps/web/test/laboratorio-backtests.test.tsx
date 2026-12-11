/**
 * Los backtests en el Laboratorio de la web servida por la API (ADR-0024 §10; PR 6b de su §12;
 * concepto de interfaz §17): la forma de las dos respuestas, contrastada con los esquemas de
 * `@buoh/contracts`; los importes, los porcentajes y el bloque de contexto en palabras; la vista en
 * cada estado, sin controles para cambiar nada; y las lecturas de la API, sin el token CSRF. Los
 * documentos son los ejemplos de packages/contracts, con sus SHA-256 calculados allí con Python, y sus
 * variantes, sintéticas.
 */
import { readFileSync } from 'node:fs';

import {
  deriveBacktestId,
  LABORATORY_BACKTESTS_MAX as CONTRACT_BACKTESTS_MAX,
  laboratoryBacktestSchema,
  laboratoryBacktestsSchema,
  researchDocumentSha256,
  type BacktestResult,
  type BacktestSpec,
  type LaboratoryBacktest,
  type LaboratoryBacktests,
} from '@buoh/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { api } from '../src/components/auth/api';
import { LaboratorioReal } from '../src/components/LaboratorioReal';
import {
  BacktestsView,
  BacktestView,
  type BacktestsState,
  type BacktestState,
} from '../src/components/laboratorio/Backtests';
import {
  LABORATORY_BACKTESTS_MAX,
  readLaboratoryBacktest,
  readLaboratoryBacktests,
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
const BACKTESTS = {
  backtests: [ENTRY, FAILED_ENTRY],
  truncated: false,
} as unknown as LaboratoryBacktests;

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
  it('el tope es el de los contratos', () => {
    expect(LABORATORY_BACKTESTS_MAX).toBe(CONTRACT_BACKTESTS_MAX);
  });

  it('los ejemplos cumplen el esquema, con sus identidades, y la web los acepta tal cual', () => {
    expect(deriveBacktestId(FIXTURE.spec)).toBe(BACKTEST_ID);
    expect(researchDocumentSha256(FIXTURE.result as never)).toBe(RESULT_SHA256);
    expect(researchDocumentSha256(FIXTURE.failed as never)).toBe(FAILED_SHA256);

    for (const sample of [BACKTESTS, { backtests: [], truncated: true }]) {
      expect(laboratoryBacktestsSchema.safeParse(sample).success).toBe(true);
      expect(readLaboratoryBacktests(sample)).toEqual(sample);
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
    const lists: unknown[] = [
      { ...BACKTESTS, extra: 1 },
      { ...BACKTESTS, backtests: [ENTRY, ENTRY] },
      { ...BACKTESTS, backtests: [FAILED_ENTRY, ENTRY] },
      { backtests: Array.from({ length: 501 }, () => ENTRY), truncated: true },
      // Las tres reglas de la tabla.
      { backtests: [{ ...ENTRY, error_code: 'timeout' }], truncated: false },
      { backtests: [{ ...FAILED_ENTRY, error_code: null }], truncated: false },
      { backtests: [{ ...FAILED_ENTRY, window: 'train' }], truncated: false },
      { backtests: [{ ...FAILED_ENTRY, parity: 'match' }], truncated: false },
      { backtests: [{ ...ENTRY, parity: 'not_compared' }], truncated: false },
      { backtests: [{ ...ENTRY, error_code: 'job_invalid', status: 'failed' }], truncated: false },
      { backtests: [{ ...ENTRY, variant: 'latency_1000' }], truncated: false },
      { backtests: [{ ...ENTRY, registered_at_utc: '2026-11-24T12:00:00Z' }], truncated: false },
    ];
    for (const sample of lists) {
      expect(laboratoryBacktestsSchema.safeParse(sample).success).toBe(false);
      expect(readLaboratoryBacktests(sample)).toBeNull();
    }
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

  it('los topes de cada campo: 500 repeticiones, la latencia, las partes, sus filas, los datasets y las fechas', () => {
    const distinct = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        ...ENTRY,
        backtest_id: `sha256:${index.toString(16).padStart(64, '0')}`,
      }));
    const full = { backtests: distinct(500), truncated: true };
    expect(laboratoryBacktestsSchema.safeParse(full).success).toBe(true);
    expect(readLaboratoryBacktests(full)).toEqual(full);
    const over = { backtests: distinct(501), truncated: true };
    expect(laboratoryBacktestsSchema.safeParse(over).success).toBe(false);
    expect(readLaboratoryBacktests(over)).toBeNull();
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
        read: (value) => readLaboratoryBacktests(value) !== null,
        schema: laboratoryBacktestsSchema,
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
  const renderList = (state: BacktestsState, selectedId: string | null = null) =>
    renderToStaticMarkup(<BacktestsView state={state} selectedId={selectedId} />);
  const renderDetail = (state: BacktestState) =>
    renderToStaticMarkup(<BacktestView state={state} />);

  it('la lista: cargando, vacía, error, la lista con la elegida, sin cifras, y cortada', () => {
    expect(renderList({ kind: 'loading' })).toContain('Cargando las repeticiones…');
    const empty = renderList({
      kind: 'ready',
      data: { backtests: [], truncated: false },
      readAtUtc: READ_AT,
    });
    expect(empty).toContain('Todavía no hay repeticiones');
    expect(empty).not.toContain('<table');
    const failed = renderList({
      kind: 'error',
      message: 'El almacenamiento de los datos no responde ahora mismo.',
      unauthenticated: false,
    });
    expect(failed).toContain('No se pudieron cargar las repeticiones');
    expect(failed).not.toContain('href="/acceso"');
    expect(
      renderList({ kind: 'error', message: 'Tu sesión no es válida.', unauthenticated: true }),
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
    expect(html).toContain(`${BACKTEST_ID.slice(0, 19)}…`);
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain('es investigación, no evidencia');
    expect(html).toContain('Leído el 24 nov 2026, 13:00:00 UTC; esta lista no se actualiza sola.');
    // La lista no lleva cifras de desempeño: van con su contexto en el detalle.
    expect(html).not.toContain('USD');
    expect(html).not.toContain('hay otras más viejas');
    expect(html).not.toMatch(NO_CONTROLS);
    expect(
      renderList({ kind: 'ready', data: { ...BACKTESTS, truncated: true }, readAtUtc: READ_AT }),
    ).toContain('Se muestran las 500 más recientes: hay otras más viejas.');
    const mismatch = renderList({
      kind: 'ready',
      data: { backtests: [{ ...ENTRY, parity: 'mismatch' }], truncated: false },
      readAtUtc: READ_AT,
    });
    expect(mismatch).toContain('No coincide con el motor');
  });

  it('la elegida: su resultado neto con su bloque de contexto entero y lo demás que mide', () => {
    expect(renderDetail({ kind: 'none' })).toContain('Elige una repetición de la lista');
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

  it('la página pide las repeticiones al abrirse, sin la tarjeta del detalle mientras carga', () => {
    const html = renderToStaticMarkup(<LaboratorioReal />);
    expect(html).toContain('Cargando las repeticiones…');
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

  it('la lista: GET al mismo origen, sin cuerpo ni token; sin la forma del contrato, «unexpected»', async () => {
    const requests = stubFetch(200, BACKTESTS);
    await expect(api.laboratoryBacktests()).resolves.toEqual(BACKTESTS);
    expect(requests[0]?.path).toBe('/api/v1/laboratorio/backtests');
    plainGet(requests[0]?.init);
    stubFetch(200, { ...BACKTESTS, extra: true });
    await expect(api.laboratoryBacktests()).rejects.toMatchObject({
      failure: { code: 'unexpected' },
    });
    stubFetch(500, {
      error: { code: 'internal', request_id: '7c2a4f9e-1f5b-4c3d-9a8e-2b6d0f1e3a5c' },
    });
    await expect(api.laboratoryBacktests()).rejects.toMatchObject({
      failure: { code: 'internal' },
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
