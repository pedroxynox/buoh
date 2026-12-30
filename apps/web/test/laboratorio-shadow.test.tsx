/**
 * Lo que liquidó una versión en shadow y su deriva, en el informe de evidencia del Laboratorio
 * (`F2-POSITION-001`; PR 7c de ADR-0026 §13; concepto de interfaz §18): la forma de la respuesta de
 * `GET /api/v1/estrategias/{id}/shadow`, contrastada con el esquema de `@buoh/contracts`, también en
 * miles de respuestas cambiadas al azar; sus textos; la tarjeta con la fila de shadow junto a las tres
 * ventanas, cada una con su origen, su bloque de contexto, su deriva y la propuesta de retirarla tras
 * dos pausas por deriva; y la llamada, sin el token CSRF. El informe es el de los vectores de la
 * prueba fuera de muestra, y las versiones, las de `test-vectors/strategy-definition/v1`.
 */
import { readFileSync } from 'node:fs';

import {
  strategyShadowReportSchema,
  type EvidenceReport,
  type StrategyDefinition,
  type StrategyEvidence,
  type StrategyShadowReport,
  type StrategyVersion,
} from '@buoh/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { api } from '../src/components/auth/api';
import {
  EvidenciaView,
  type EvidenceState,
  type ShadowState,
} from '../src/components/laboratorio/Evidencia';
import { readStrategyShadowReport } from '../src/components/laboratorio/respuesta-shadow';
import {
  SHADOW_LIMITATIONS,
  basisText,
  drawdownRecountText,
  hoursText,
  latestTestText,
  proposesRetirement,
  shadowContext,
  shadowPendingReadyText,
  shadowRows,
} from '../src/components/laboratorio/textos-shadow';

type Json = Record<string, unknown>;

const OOS = JSON.parse(
  readFileSync(
    new URL('../../../test-vectors/evaluation-oos/v1/oos.json', import.meta.url),
    'utf8',
  ),
) as { cases: { name: string; expected: { report: EvidenceReport; report_id: string } }[] };
const VALID = JSON.parse(
  readFileSync(
    new URL('../../../test-vectors/strategy-definition/v1/valid.json', import.meta.url),
    'utf8',
  ),
) as readonly { name: string; definition: StrategyDefinition; version_id: string }[];

function definitionVector(name: string) {
  const found = VALID.find((item) => item.name === name);
  if (found === undefined) {
    throw new TypeError(`Falta el vector ${name}.`);
  }
  return found;
}

const FROZEN = definitionVector('multup-r100-ticks');
const SHADOW = definitionVector('multup-r100-shadow');
const AUDIT = '01934f3a-7b2c-7d4e-8f60-00000000a701';
const READ_AT = '2027-02-20T09:00:00.000Z';

/** El informe del vector que superó su criterio, como el de la congelada de la que viene. */
const PASSED: StrategyEvidence = (() => {
  const found = OOS.cases.find((item) => item.name === 'riqueza-en-200')?.expected;
  if (found === undefined) {
    throw new TypeError('Falta el vector riqueza-en-200.');
  }
  return {
    version_id: found.report.version_id,
    evidence: {
      report_id: found.report_id,
      completed_at_utc: found.report.composed_at_utc,
      report: found.report,
    },
    decision: null,
  };
})();

/** La versión de shadow de los vectores, con su último estado. */
function shadowVersion(state: 'active' | 'paused' | 'retired' = 'active'): StrategyVersion {
  return {
    version_id: SHADOW.version_id,
    registered_at_utc: '2027-02-17T10:00:00.000Z',
    definition: SHADOW.definition,
    lifecycle: [
      {
        event_id: '01934f3a-7b2c-7d4e-8f60-00000000e702',
        state,
        actor: 'account',
        reason: state === 'active' ? 'approved' : state,
        recorded_at_utc: '2027-02-17T10:00:00.000Z',
        audit_event_id: AUDIT,
      },
    ],
    truncated: false,
  };
}

const RESULTS: NonNullable<StrategyShadowReport['results']> = {
  from_utc: '2027-02-17T10:00:00.000Z',
  to_utc: '2027-02-20T00:00:00.000Z',
  execution: { latency_ms: 300, cost_scale: '1' },
  trade_count: 3,
  trades_by_close_cause: [
    { cause: 'exit_rule', count: 1 },
    { cause: 'stop_out', count: 1 },
    { cause: 'take_profit', count: 1 },
  ],
  net_result_cents: 14,
  net_result_percent: '0.014000',
  commissions_paid_cents: 108,
  mean_quoted_payout_cents: null,
  max_drawdown: {
    percent: '1.000000',
    peak_utc: '2027-02-17T12:00:00.000Z',
    trough_utc: '2027-02-18T15:00:00.000Z',
    recovery_ms: null,
  },
  wins: { count: 2, sum_cents: 1014, mean_cents: 507, median_cents: 507, largest_cents: 714 },
  losses: {
    count: 1,
    sum_cents: -1000,
    mean_cents: -1000,
    median_cents: -1000,
    largest_cents: -1000,
  },
  hit_rate_percent: '66.666667',
  daily_sharpe: { days: 3, sharpe: '0.008112', skewness: '-0.651262', kurtosis: '1.500000' },
  omitted_by_cause: [
    { cause: 'data_stale', count: 5 },
    { cause: 'owner_pause', count: 1 },
  ],
  stopped_ms_by_cause: [
    { cause: 'data_stale', ms: 1_800_000 },
    { cause: 'owner_pause', ms: 14_400_000 },
  ],
  engine_unavailable_ms: 900_000,
  estimated_positions: 0,
  stale_quote_positions: 1,
  cost_assumption_positions: 0,
  offer_assumption_positions: 0,
};

const DRIFT: StrategyShadowReport['drift'] = {
  basis: {
    outcome: 'computed',
    code: null,
    computed_at_utc: '2027-02-18T00:10:00.000Z',
    reference: { trades: 5, decidable_ms: 5_400_000, net_result_cents: -625 },
  },
  latest_test: {
    test_date: '2027-02-20',
    outcome: 'drift',
    reason: 'result',
    code: null,
    completed_at_utc: '2027-02-20T00:20:00.000Z',
    statistics: {
      sample_from_utc: '2027-02-18T00:05:00.000Z',
      cutoff_utc: '2027-02-20T00:00:00.000Z',
      reference: { trades: 5, decidable_ms: 5_400_000 },
      shadow: { trades: 12, decidable_ms: 259_200_000, net_result_cents: -400 },
      frequency: { p_value: '0.4', drift: false },
      result: { permutations: 10_000, at_or_below: 3, drift: true },
      levels: { frequency: '0.00001', result: '0.001' },
    },
  },
  tests: 3,
  drift_pauses: 2,
};

const REPORT: StrategyShadowReport = {
  version_id: SHADOW.version_id,
  read_at_utc: READ_AT,
  engine_version: 'shadow-engine-1.0.0',
  last_row_utc: '2027-02-20T08:59:59.000Z',
  results: RESULTS,
  drift: DRIFT,
};
const EARLY: StrategyShadowReport = {
  ...REPORT,
  last_row_utc: '2027-02-17T23:59:00.000Z',
  results: null,
  drift: { basis: null, latest_test: null, tests: 0, drift_pauses: 0 },
};
const UNFOLLOWED: StrategyShadowReport = { ...EARLY, last_row_utc: null };
/** Una base fallida: sin ella, la cola no corre ninguna prueba diaria (ADR-0019 §12). */
const BASIS_FAILED: StrategyShadowReport = {
  ...REPORT,
  drift: {
    basis: {
      outcome: 'failed',
      code: 'out_of_sample_unavailable',
      computed_at_utc: '2027-02-18T00:10:00.000Z',
      reference: null,
    },
    latest_test: null,
    tests: 0,
    drift_pauses: 0,
  },
};
/** Una prueba diaria fallida, con su base calculada. */
const FAILED_TEST: StrategyShadowReport = {
  ...REPORT,
  drift: {
    basis: DRIFT.basis,
    latest_test: {
      test_date: '2027-02-20',
      outcome: 'failed',
      reason: null,
      code: 'timeout',
      completed_at_utc: '2027-02-20T00:20:00.000Z',
      statistics: null,
    },
    tests: 1,
    drift_pauses: 0,
  },
};

const ready = (): EvidenceState => ({ kind: 'ready', data: PASSED, readAtUtc: READ_AT });
const shadowReady = (data: StrategyShadowReport): ShadowState => ({
  kind: 'ready',
  data,
  readAtUtc: READ_AT,
});
const render = (shadow: ShadowState, version: StrategyVersion | null = shadowVersion()) =>
  renderToStaticMarkup(<EvidenciaView state={ready()} version={version} shadow={shadow} />);
/** El texto de un marcado, sin etiquetas. */
const textOf = (html: string) => html.replace(/<[^>]+>/gu, ' ').replace(/\s+/gu, ' ');

describe('la respuesta de lo que liquidó en shadow, como el contrato', () => {
  it('acepta, como el esquema, cada estado: con cifras, antes del primer corte, sin seguirla, con la base fallida y con una prueba fallida', () => {
    for (const report of [REPORT, EARLY, UNFOLLOWED, BASIS_FAILED, FAILED_TEST]) {
      expect(strategyShadowReportSchema.safeParse(report).success).toBe(true);
      expect(readStrategyShadowReport(report, SHADOW.version_id)).toEqual(report);
    }
  });

  it('rechaza, como el esquema, las reglas que la vista necesita, y otra versión que la pedida', () => {
    const cases: unknown[] = [
      { ...REPORT, results: { ...RESULTS, to_utc: '2027-02-19T00:00:00.000Z' } },
      { ...REPORT, last_row_utc: null },
      {
        ...REPORT,
        last_row_utc: '2027-02-17T11:00:00.000Z',
        results: { ...RESULTS, to_utc: '2027-02-17T00:00:00.000Z' },
      },
      { ...REPORT, results: { ...RESULTS, hit_rate_percent: null } },
      { ...REPORT, drift: { ...DRIFT, tests: 0 } },
      { ...REPORT, drift: { ...DRIFT, latest_test: { ...DRIFT.latest_test, reason: null } } },
      { ...REPORT, drift: { ...DRIFT, latest_test: { ...DRIFT.latest_test, code: 'timeout' } } },
      {
        ...REPORT,
        drift: {
          ...DRIFT,
          latest_test: { ...DRIFT.latest_test, outcome: 'failed', reason: null, code: 'timeout' },
        },
      },
      { ...REPORT, drift: { ...DRIFT, basis: { ...DRIFT.basis, reference: null } } },
      // Una base calculada no lleva código, y una fallida sí.
      { ...REPORT, drift: { ...DRIFT, basis: { ...DRIFT.basis, code: 'timeout' } } },
      {
        ...REPORT,
        drift: { ...DRIFT, basis: { ...DRIFT.basis, outcome: 'failed', reference: null } },
      },
      // Cada pausa por deriva viene de una prueba diaria.
      { ...REPORT, drift: { ...DRIFT, drift_pauses: 4 } },
      { ...REPORT, engine_version: 'shadow-engine-2.0.0' },
      { ...REPORT, extra: 1 },
    ];
    for (const value of cases) {
      expect(strategyShadowReportSchema.safeParse(value).success, JSON.stringify(value)).toBe(
        false,
      );
      expect(readStrategyShadowReport(value, SHADOW.version_id), JSON.stringify(value)).toBeNull();
    }
    expect(readStrategyShadowReport(REPORT, FROZEN.version_id)).toBeNull();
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
    true,
    0,
    -1,
    3,
    1.5,
    '',
    'x',
    [],
    {},
    'drift',
    'failed',
    'frequency',
    'timeout',
    'data_stale',
    'window_close',
    '0.4',
    '1.000000',
    '-0.000001',
    '2027-02-20T00:00:00.000Z',
    '2027-02-20T00:00:00Z',
    '2027-02-20',
    `sha256:${'e'.repeat(64)}`,
    SHADOW.version_id,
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

  it('da lo mismo que el esquema en miles de respuestas cambiadas al azar, salvo reglas entre campos que no mira', () => {
    const random = seeded(2026_12_30);
    const bases = [REPORT, EARLY, UNFOLLOWED, BASIS_FAILED, FAILED_TEST];
    let accepted = 0;
    let onlyByTheWeb = 0;
    for (let round = 0; round < 4000; round += 1) {
      const base = bases[round % bases.length];
      const value = mutate(round % 5 === 0 ? mutate(base, random) : base, random);
      const id = (value as Json | null)?.version_id;
      const web = readStrategyShadowReport(value, typeof id === 'string' ? id : '') !== null;
      const label = JSON.stringify(value).slice(0, 1500);
      const parsed = strategyShadowReportSchema.safeParse(value);
      if (parsed.success) {
        expect(web, label).toBe(true);
        accepted += 1;
      } else if (web) {
        // Solo reglas entre campos de las cifras o de la deriva, que comprueba la API.
        expect(
          parsed.error.issues.every(
            (issue) =>
              issue.code === 'custom' && (issue.path[0] === 'results' || issue.path[0] === 'drift'),
          ),
          label,
        ).toBe(true);
        onlyByTheWeb += 1;
      }
    }
    expect(accepted).toBeGreaterThan(100);
    expect(onlyByTheWeb).toBeGreaterThan(0);
  }, 60_000);
});

describe('los textos de shadow (ADR-0025 §9; PR 7c de ADR-0026 §13)', () => {
  it('el bloque de contexto: el origen shadow, el período con el corte, y la caída de lo liquidado', () => {
    const context = shadowContext(REPORT, RESULTS, shadowVersion());
    expect(context.source).toBe('shadow');
    expect(context.period).toBe(
      'de su activación, el 17 feb 2027, 10:00:00 UTC, hasta el 20 feb 2027, 00:00:00 UTC, sin incluirlo; el motor siguió la versión hasta el 20 feb 2027, 08:59:59 UTC',
    );
    expect(context.sample).toContain('3 operaciones liquidadas, con los ticks en vivo de R_100');
    expect(context.sample).toContain('3 días en su Sharpe diario');
    expect(context.costs).toContain('latencia de 300 ms, la de su validación');
    expect(context.costs).toContain('comisiones pagadas 1,08 USD');
    expect(context.drawdown).toContain('−1 % del capital inicial');
    expect(context.drawdown).toContain('Es la de lo liquidado');
    expect(context.version).toBe(
      `${SHADOW.definition.strategy_id} v${SHADOW.definition.semantic_version} (${SHADOW.version_id.slice(0, 19)}…), shadow-engine-1.0.0`,
    );
    expect(context.limitations).toBe(SHADOW_LIMITATIONS);
    // Lo que cuenta distinto que el backtest, o no cuenta (ADR-0026 §13, precisión del PR 7c).
    expect(SHADOW_LIMITATIONS).toContain('sin órdenes ni dinero');
    expect(SHADOW_LIMITATIONS).toContain(
      'tras un reinicio con una fila que no sale igual, el motor deja de guardar sus posiciones, así que tampoco cuentan las que liquide después',
    );
    expect(SHADOW_LIMITATIONS).toContain(
      'El día de la activación entra en el Sharpe diario solo si su horario llegó a la cadena del motor después de la activación o si liquidó alguna',
    );
    expect(SHADOW_LIMITATIONS).toContain(
      'Una fila de omisiones cuenta entera, con la primera de las que agrupa.',
    );
    expect(SHADOW_LIMITATIONS).toContain(
      'La caída que el motor vuelve a contar al reanudar tras la caída máxima no está en este informe.',
    );
    expect(new Map(shadowRows(RESULTS)).get('Tiempo detenida')).toBe(
      'datos sin frescura: 30 min; pausa del propietario: 4 h',
    );
    expect(new Map(shadowRows(RESULTS)).get('Faltas del motor')).toBe('15 min');
    expect(new Map(shadowRows(RESULTS)).get('Decisiones omitidas')).toBe(
      'datos sin frescura: 5; pausa del propietario: 1',
    );
  });

  it('lo esperado, la última prueba y sus horas', () => {
    expect(hoursText(5_400_000)).toBe('1,5 h');
    expect(hoursText(259_200_000)).toBe('72 h');
    expect(basisText(DRIFT.basis, shadowVersion())).toBe(
      'En la validación y la prueba fuera de muestra de su versión congelada, 5 operaciones en 1,5 h en que podía decidir, que suman −6,25 USD.',
    );
    // La cola pide la base en cuanto la versión existe, también en pausa (ADR-0019 §12).
    for (const version of [shadowVersion('active'), shadowVersion('paused'), null]) {
      expect(basisText(null, version)).toBe(
        'Todavía sin calcular: buoh la calcula una vez, en su cola, después de la aprobación, también con la versión en pausa.',
      );
    }
    // Con la versión retirada, la cola ya no la pide, aunque guarda la que ya estaba calculando.
    expect(basisText(null, shadowVersion('retired'))).toBe(
      'Sin calcular: se retiró antes de que buoh calculara su base. La cola ya no la pide: solo llegará si ya la estaba calculando.',
    );
    expect(basisText(BASIS_FAILED.drift.basis, shadowVersion())).toContain(
      'su prueba fuera de muestra no tiene resultado o no guardó sus horas',
    );
    // La base, en cambio, queda `interrupted` tras su sexto intento.
    expect(
      basisText(
        {
          outcome: 'failed',
          code: 'interrupted',
          computed_at_utc: '2027-02-18T00:10:00.000Z',
          reference: null,
        },
        shadowVersion(),
      ),
    ).toBe('Sin pruebas de deriva: su base falló porque se cortó seis veces.');
    const test = latestTestText(DRIFT.latest_test, DRIFT.basis, shadowVersion());
    expect(test).toContain(
      'La del 2027-02-20, con deriva en su resultado, y la pausó si no estaba ya pausada.',
    );
    expect(test).toContain('El ritmo: p = 0,4; hay deriva por debajo de 0,00001.');
    expect(test).toContain('en 3 de 10000 permutaciones');
    expect(
      latestTestText(FAILED_TEST.drift.latest_test, FAILED_TEST.drift.basis, shadowVersion()),
    ).toBe('La del 2027-02-20 falló: pasó de su plazo.');
    // Una prueba diaria queda `interrupted` tras su tercer intento (ADR-0019 §12).
    expect(
      latestTestText(
        {
          test_date: '2027-02-20',
          outcome: 'failed',
          reason: null,
          code: 'interrupted',
          completed_at_utc: '2027-02-20T00:20:00.000Z',
          statistics: null,
        },
        DRIFT.basis,
        shadowVersion(),
      ),
    ).toBe('La del 2027-02-20 falló: se cortó tres veces.');
    // La prueba diaria corre con su base calculada, salvo con la versión pausada por el
    // propietario o por la deriva, también si el motor la tiene detenida; a una retirada, la cola
    // ya no le pide ninguna.
    for (const basis of [null, DRIFT.basis]) {
      for (const version of [shadowVersion('active'), shadowVersion('paused')]) {
        expect(latestTestText(null, basis, version)).toBe(
          'Todavía ninguna: la primera corre después de las 00:00 UTC del día siguiente al de la aprobación, con su base calculada. Con la versión pausada por ti o por la deriva no corre ninguna, y una detención del motor no la para.',
        );
      }
      expect(latestTestText(null, basis, shadowVersion('retired'))).toBe(
        'Ninguna: se retiró antes de su primera prueba diaria. La cola ya no pide ninguna: solo llegará la que ya estuviera corriendo.',
      );
    }
    // Con la base fallida no corre ninguna, esté o no retirada.
    for (const version of [shadowVersion('active'), shadowVersion('retired')]) {
      expect(latestTestText(null, BASIS_FAILED.drift.basis, version)).toBe(
        'Ninguna: sin su base, no corre ninguna.',
      );
    }
  });

  it('avisa de la caída que se vuelve a contar solo tras una detención por la caída máxima', () => {
    expect(drawdownRecountText(RESULTS)).toBeNull();
    expect(
      drawdownRecountText({
        ...RESULTS,
        stopped_ms_by_cause: [{ cause: 'max_drawdown', ms: 3_600_000 }],
      }),
    ).toBe(
      'El motor la detuvo por su caída máxima. Al reanudarla, el motor vuelve a contar su caída desde ese instante, con la posición abierta a su último precio: este informe no tiene esa cifra, solo la peor caída de lo liquidado desde la activación.',
    );
  });

  it('sin cifras: por qué, y con la versión retirada, que ya no llegarán', () => {
    expect(shadowPendingReadyText(UNFOLLOWED, shadowVersion('active'))).toBe(
      'Sin cifras: el motor de señales todavía no la sigue.',
    );
    expect(shadowPendingReadyText(UNFOLLOWED, shadowVersion('retired'))).toBe(
      'Sin cifras: se retiró antes de que el motor de señales la siguiera.',
    );
    for (const version of [shadowVersion('active'), shadowVersion('paused'), null]) {
      expect(shadowPendingReadyText(EARLY, version)).toBe(
        'Sin cifras todavía: llegan cuando el motor pasa las 00:00 UTC del día siguiente a su activación.',
      );
    }
    expect(shadowPendingReadyText(EARLY, shadowVersion('retired'))).toBe(
      'Sin cifras: se retiró antes de que el motor pasara las 00:00 UTC del día siguiente a su activación, y ya no llegarán.',
    );
  });

  it('propone retirarla con dos pausas por deriva, salvo retirada', () => {
    expect(proposesRetirement(DRIFT, shadowVersion('active'))).toBe(true);
    expect(proposesRetirement(DRIFT, shadowVersion('paused'))).toBe(true);
    expect(proposesRetirement(DRIFT, shadowVersion('retired'))).toBe(false);
    expect(proposesRetirement({ ...DRIFT, drift_pauses: 1 }, shadowVersion('paused'))).toBe(false);
    expect(proposesRetirement(DRIFT, null)).toBe(false);
  });
});

describe('la tarjeta del informe con shadow', () => {
  it('la fila de shadow junto a las tres ventanas, cada una con su origen, su contexto y su deriva', () => {
    const html = render(shadowReady(REPORT));
    const text = textOf(html);
    expect(text).toContain('Las tres ventanas y shadow');
    // Cada fila de la tabla con su origen: el backtest en las tres ventanas y el modo shadow en la
    // suya.
    const start = html.indexOf('Las tres ventanas y shadow');
    const table = html.slice(start, html.indexOf('</table>', start));
    expect(table.match(/Origen: <\/span>Backtest/gu)).toHaveLength(3);
    expect(textOf(table)).toContain('En shadow');
    expect(textOf(table)).toMatch(/Modo:?\s*Shadow/u);
    expect(text).toContain('0,14 USD, 0,014 % del capital inicial');
    expect(text).toContain('(de lo liquidado)');
    expect(text).toContain('Resultado neto en shadow, después de costos');
    expect(text).toContain('Comparación con lo esperado: la deriva');
    expect(text).toContain(
      'Cada día, después de las 00:00 UTC y con su base calculada, buoh compara su ritmo y su resultado en shadow',
    );
    expect(text).toContain(
      'también si el motor la tiene detenida, salvo con la versión pausada por ti o por la deriva',
    );
    expect(text).not.toContain('La caída, contada otra vez');
    expect(text).toContain('El informe propone retirarla');
    expect(text).toContain('Se pausó por deriva 2 veces: buoh te propone retirarla.');
    expect(text).toContain('Cifras de shadow leídas el 20 feb 2027, 09:00:00 UTC');
  });

  it('cargando, con un fallo, antes del primer corte y sin seguirla todavía', () => {
    expect(textOf(render({ kind: 'loading', versionId: SHADOW.version_id }))).toContain(
      'Cargando sus cifras en shadow…',
    );
    const failed = textOf(
      render({
        kind: 'error',
        versionId: SHADOW.version_id,
        message: 'Ocurrió un error inesperado.',
        unauthenticated: true,
      }),
    );
    expect(failed).toContain('No se pudieron cargar sus cifras en shadow');
    expect(failed).toContain('Iniciar sesión');
    const early = textOf(render(shadowReady(EARLY)));
    expect(early).toContain('llegan cuando el motor pasa las 00:00 UTC del día siguiente');
    expect(early).toContain('Todavía sin calcular');
    expect(early).not.toContain('El informe propone retirarla');
    expect(textOf(render(shadowReady(UNFOLLOWED)))).toContain(
      'el motor de señales todavía no la sigue',
    );
    expect(textOf(render(shadowReady(REPORT), shadowVersion('retired')))).not.toContain(
      'El informe propone retirarla',
    );
    // Retirada antes de su primer corte, la fila y la sección dicen que ya no llegarán.
    const retiredEarly = textOf(render(shadowReady(EARLY), shadowVersion('retired')));
    expect(retiredEarly).toContain('y ya no llegarán');
    expect(retiredEarly).not.toContain('llegan cuando el motor pasa');
    // Y su deriva, que ya no tendrá base ni pruebas.
    expect(retiredEarly).toContain('se retiró antes de que buoh calculara su base');
    expect(retiredEarly).toContain('se retiró antes de su primera prueba diaria');
    expect(retiredEarly).not.toContain('Todavía sin calcular');
    expect(retiredEarly).not.toContain('la primera corre');
    // Con la base fallida, ninguna prueba diaria va a correr.
    const failedBasis = textOf(render(shadowReady(BASIS_FAILED)));
    expect(failedBasis).toContain('Sin pruebas de deriva: su base falló');
    expect(failedBasis).toContain('Ninguna: sin su base, no corre ninguna.');
    expect(failedBasis).not.toContain('la primera corre');
    const retiredUnfollowed = textOf(render(shadowReady(UNFOLLOWED), shadowVersion('retired')));
    expect(retiredUnfollowed).toContain('se retiró antes de que el motor de señales la siguiera');
    expect(retiredUnfollowed).not.toContain('todavía no la sigue');
  });

  it('con una detención por la caída máxima, avisa de que falta la caída que se vuelve a contar', () => {
    const stopped: StrategyShadowReport = {
      ...REPORT,
      results: {
        ...RESULTS,
        stopped_ms_by_cause: [
          { cause: 'data_stale', ms: 1_800_000 },
          { cause: 'max_drawdown', ms: 3_600_000 },
          { cause: 'owner_pause', ms: 14_400_000 },
        ],
      },
    };
    expect(strategyShadowReportSchema.safeParse(stopped).success).toBe(true);
    const text = textOf(render(shadowReady(stopped)));
    expect(text).toContain('La caída, contada otra vez');
    expect(text).toContain('Al reanudarla, el motor vuelve a contar su caída desde ese instante');
  });

  it('una versión congelada no lleva fila de shadow, y aprobada, dice dónde ver sus cifras', () => {
    const frozen: StrategyVersion = {
      ...shadowVersion(),
      version_id: FROZEN.version_id,
      definition: FROZEN.definition,
    };
    const html = renderToStaticMarkup(
      <EvidenciaView
        state={{
          kind: 'ready',
          data: {
            ...PASSED,
            decision: {
              version_id: PASSED.version_id,
              decision: 'approve',
              shadow_version_id: SHADOW.version_id,
              decided_at_utc: '2027-03-01T00:00:00.000Z',
              audit_event_id: AUDIT,
            },
          },
          readAtUtc: READ_AT,
        }}
        version={frozen}
        shadow={shadowReady(REPORT)}
      />,
    );
    const text = textOf(html);
    expect(text).toContain('Las tres ventanas');
    expect(text).not.toContain('Las tres ventanas y shadow');
    expect(text).not.toContain('Resultado neto en shadow');
    expect(text).toContain('Elige esa versión en la lista para ver sus cifras en shadow');
  });
});

describe('la llamada de lo que liquidó en shadow', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('GET de la versión, sin cuerpo ni token; otra versión es «unexpected»', async () => {
    const requests: { readonly path: string; readonly init: RequestInit | undefined }[] = [];
    vi.stubGlobal('fetch', (path: string, init?: RequestInit) => {
      requests.push({ path, init });
      return Promise.resolve(
        new Response(JSON.stringify(REPORT), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    });
    await expect(api.strategyShadowReport(SHADOW.version_id)).resolves.toEqual(REPORT);
    expect(requests[0]?.path).toBe(
      `/api/v1/estrategias/${encodeURIComponent(SHADOW.version_id)}/shadow`,
    );
    expect(requests[0]?.init?.method).toBe('GET');
    expect(JSON.stringify(requests[0]?.init?.headers ?? {})).not.toMatch(/csrf/iu);
    expect(requests[0]?.init?.body).toBeUndefined();
    await expect(api.strategyShadowReport(FROZEN.version_id)).rejects.toMatchObject({
      failure: { code: 'unexpected' },
    });
  });
});
