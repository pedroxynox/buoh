import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import { Ajv2020 } from 'ajv/dist/2020.js';
import type { FormatsPlugin } from 'ajv-formats';
import { describe, expect, it } from 'vitest';

import {
  apiErrorSchema,
  BACKTEST_ERROR_CODES,
  REFREEZE_CODES,
  deriveEvidenceReportId,
  deriveStrategyRulesId,
  evidenceReportSchema,
  outOfSampleDays,
  researchCandidateFreezeRegistrationSchema,
  researchCandidateFreezeSchema,
  researchConfirmationFamilySchema,
  researchFamilyStatsSchema,
  strategyDecisionRequestSchema,
  strategyDecisionSchema,
  strategyEvidenceSchema,
  strategyPreRegistrationSchema,
  type StrategyDefinition,
} from '../src/index.js';

// Los contratos de la evaluación de F2.8 (ADR-0025 §3, §5, §7 y §11; contratos de dominio,
// «Evaluación»). Las huellas de las reglas se calcularon fuera de packages/contracts, con Python
// (`hashlib` y `json.dumps` con las claves en orden y sin espacios, que para estas definiciones es
// su JCS), y `D` a mano.

const require = createRequire(import.meta.url);
const addFormats = require('ajv-formats') as FormatsPlugin;

const valid = JSON.parse(
  readFileSync(
    new URL('../../../test-vectors/strategy-definition/v1/valid.json', import.meta.url),
    'utf8',
  ),
) as readonly { name: string; definition: StrategyDefinition; version_id: string }[];
const vector = (name: string) => {
  const found = valid.find((item) => item.name === name);
  if (found === undefined) throw new TypeError(`Falta el vector ${name}.`);
  return found;
};
const R100 = vector('multup-r100-ticks');
const GOLD = vector('put-oro-ticks-5-minutos');
const CANDLES = vector('multdown-bitcoin-velas');
const SHADOW = vector('multup-r100-shadow');

const RULES: Readonly<Record<string, string>> = {
  'multup-r100-ticks': 'sha256:38470152dba38e9636ba964ed21f7a3d8c4b9a57d666eca53dead3dfaabe541e',
  'put-oro-ticks-5-minutos':
    'sha256:fd2838332eae4fbb8d48fb82479b60f3a73fa6236b2d2f5ca0329a1cc2527e8c',
  'multup-r100-shadow': 'sha256:edbc8a7a1f0f3c411ffd0c3be2db84a1e391b1f45f708cfa37df554ffcadb721',
};

const backtestFixture = JSON.parse(
  readFileSync(new URL('./fixtures/backtest-contracts.json', import.meta.url), 'utf8'),
) as { result: { metrics: Record<string, unknown> } };

const hash = (digit: string) => `sha256:${digit.repeat(64)}`;
const SEARCH = R100.definition.origin.search_id;
const OTHER_SEARCH = hash('0');
const LATER_SEARCH = hash('f');
const EVALUATION = '01934f3a-7b2c-7d4e-8f60-000000000001';
const ACCOUNT = R100.definition.responsible;
const FROZEN_AT = '2026-12-01T00:00:00.000Z';

type Json = Record<string, unknown>;

/** El elemento de una lista, que la prueba sabe que existe. */
function at<T>(list: readonly T[], index: number): T {
  const item = list[index];
  if (item === undefined) throw new TypeError(`Falta el elemento ${String(index)}.`);
  return item;
}
const validationOf = (value: { backtests: Record<string, string> }): string =>
  value.backtests['validation'] ?? '';
const clone = <T>(value: T): T => structuredClone(value);
const paths = (
  schema: {
    safeParse: (value: unknown) => {
      success: boolean;
      error?: { issues: { path: PropertyKey[] }[] };
    };
  },
  value: unknown,
) => {
  const result = schema.safeParse(value);
  return result.success
    ? []
    : [...new Set(result.error?.issues.map((issue) => issue.path.join('.')))];
};

const stats = (count: number, sum: string, squares: string) => ({
  count,
  sum_micros: sum,
  sum_squares_micros: squares,
});

// --- ResearchFamilyStats ---

function family(): Json {
  const searches = [
    {
      search_id: OTHER_SEARCH,
      state: 'asserted',
      validation_finalists: 50,
      statistics: { train: stats(1000, '-200', '9000'), validation: stats(40, '30', '500') },
    },
    {
      search_id: SEARCH,
      state: 'consistent',
      validation_finalists: 50,
      statistics: { train: stats(2000, '100', '8000'), validation: stats(60, '-10', '700') },
    },
    { search_id: LATER_SEARCH, state: 'running', validation_finalists: 20, statistics: null },
  ];
  const series = (role: string, symbol: string) => ({
    role,
    symbol,
    searches: clone(searches),
    // 50 (registradas, más que las 40 medidas) + 60 + 20 (en curso).
    validation: { n: 130, statistics: stats(100, '20', '1200') },
    train: { n: 3000, statistics: stats(3000, '-100', '17000') },
  });
  return {
    schema_version: '1.0.0',
    search_id: SEARCH,
    data: 'ticks',
    series: [series('market', 'R_100'), series('shuffled', 'R_100')],
    pending: false,
    blocked: false,
  };
}

describe('ResearchFamilyStats (ADR-0025 §3)', () => {
  it('acepta una familia con una búsqueda afirmada, una recalculada y una en curso', () => {
    expect(paths(researchFamilyStatsSchema, family())).toEqual([]);
  });

  it('N_val cuenta el mayor de lo registrado y lo medido, y una en curso con lo registrado', () => {
    const fewer = family() as { series: { validation: { n: number } }[] };
    at(fewer.series, 0).validation.n = 120;
    expect(paths(researchFamilyStatsSchema, fewer)).toEqual(['series.0.validation']);
    const sums = family() as { series: { train: { statistics: { sum_micros: string } } }[] };
    at(sums.series, 1).train.statistics.sum_micros = '-99';
    expect(paths(researchFamilyStatsSchema, sums)).toEqual(['series.1.train.statistics']);
  });

  it('marca pending con una búsqueda en la cola, y blocked con una inconsistente o fallida', () => {
    const pending = family() as { series: { searches: Json[] }[]; pending: boolean };
    for (const series of pending.series) {
      series.searches[2] = { ...series.searches[2], state: 'pending' };
    }
    expect(paths(researchFamilyStatsSchema, pending)).toEqual(['pending']);
    pending.pending = true;
    expect(paths(researchFamilyStatsSchema, pending)).toEqual([]);
    for (const state of ['inconsistent', 'failed']) {
      const blocked = family() as { series: { searches: Json[] }[]; blocked: boolean };
      at(blocked.series, 0).searches[2] = { ...at(blocked.series, 0).searches[2], state };
      expect(paths(researchFamilyStatsSchema, blocked), state).toEqual(['blocked']);
      blocked.blocked = true;
      expect(paths(researchFamilyStatsSchema, blocked), state).toEqual([]);
    }
  });

  it('solo una consistente o afirmada lleva estadísticos, y la familia incluye la consultada', () => {
    const running = family() as { series: { searches: Json[] }[] };
    at(running.series, 0).searches[1] = { ...at(running.series, 0).searches[1], state: 'running' };
    expect(paths(researchFamilyStatsSchema, running)).toContain('series.0.searches.1.statistics');
    const missing = family() as { series: { searches: Json[] }[] };
    at(missing.series, 1).searches = at(missing.series, 1).searches.filter(
      (item) => item['search_id'] !== SEARCH,
    );
    expect(paths(researchFamilyStatsSchema, missing)).toContain('series.1.searches');
    const order = family() as { series: { searches: Json[] }[] };
    at(order.series, 0).searches.reverse();
    expect(paths(researchFamilyStatsSchema, order)).toContain('series.0.searches');
    const roles = family() as { series: Json[] };
    roles.series.reverse();
    expect(paths(researchFamilyStatsSchema, roles)).toContain('series');
    // El control de R_100 solo va en una búsqueda del oro.
    const r100 = family() as { series: Json[] };
    r100.series.push({ ...at(r100.series, 1), role: 'r_100' });
    expect(paths(researchFamilyStatsSchema, r100)).toEqual(['series.2.role']);
  });
});

// --- ResearchConfirmationFamily ---

const CONFIRMATION = hash('c');

/**
 * La familia unida de una confirmación (ADR-0033 §5): en velas, su búsqueda, recalculada; en ticks,
 * una búsqueda del oro en curso y la confirmación, consistente. Las cifras, a mano.
 */
function confirmationFamily(): Json {
  return {
    schema_version: '1.0.0',
    confirmation_id: CONFIRMATION,
    search_id: SEARCH,
    symbol: 'frxXAUUSD',
    candles: {
      searches: [
        {
          search_id: SEARCH,
          state: 'consistent',
          validation_finalists: 50,
          statistics: { train: stats(2000, '100', '8000'), validation: stats(60, '-10', '700') },
        },
      ],
      // El mayor de 50 registradas y 60 medidas.
      validation: { n: 60, statistics: stats(60, '-10', '700') },
      train: { n: 2000, statistics: stats(2000, '100', '8000') },
    },
    ticks: {
      searches: [
        { search_id: OTHER_SEARCH, state: 'running', validation_finalists: 40, statistics: null },
        {
          search_id: CONFIRMATION,
          state: 'consistent',
          validation_finalists: 30,
          statistics: { train: stats(900, '50', '4000'), validation: stats(25, '5', '90') },
        },
      ],
      // 40 (en curso) + el mayor de 30 registradas y 25 medidas.
      validation: { n: 70, statistics: stats(25, '5', '90') },
      train: { n: 900, statistics: stats(900, '50', '4000') },
    },
    union: {
      validation: { n: 130, statistics: stats(85, '-5', '790') },
      train: { n: 2900, statistics: stats(2900, '150', '12000') },
    },
    pending: false,
    blocked: false,
  };
}

describe('ResearchConfirmationFamily (ADR-0033 §5)', () => {
  interface Part {
    searches: Json[];
    validation: { n: number };
  }
  interface Family {
    candles: Part;
    ticks: Part;
    union: Record<string, { n: number; statistics: Record<string, unknown> }>;
    pending: boolean;
    blocked: boolean;
  }
  const copy = () => confirmationFamily() as unknown as Family;

  it('acepta la unión de la familia en velas y la de ticks', () => {
    expect(paths(researchConfirmationFamilySchema, confirmationFamily())).toEqual([]);
  });

  it('la unión suma las dos familias, en N y en sus sumas', () => {
    const n = copy();
    (n.union['validation'] as { n: number }).n = 129;
    expect(paths(researchConfirmationFamilySchema, n)).toEqual(['union.validation']);
    const sums = copy();
    (sums.union['train'] as { statistics: Record<string, unknown> }).statistics['sum_micros'] =
      '149';
    expect(paths(researchConfirmationFamilySchema, sums)).toEqual(['union.train']);
    const count = copy();
    (count.union['validation'] as { statistics: Record<string, unknown> }).statistics['count'] = 84;
    expect(paths(researchConfirmationFamilySchema, count)).toEqual(['union.validation']);
    const squares = copy();
    (squares.union['validation'] as { statistics: Record<string, unknown> }).statistics[
      'sum_squares_micros'
    ] = '791';
    expect(paths(researchConfirmationFamilySchema, squares)).toEqual(['union.validation']);
    const ticks = copy();
    ticks.ticks.validation.n = 65;
    expect(paths(researchConfirmationFamilySchema, ticks)).toEqual([
      'ticks.validation',
      'union.validation',
    ]);
  });

  it('cada familia incluye la consultada, en orden, y ninguna búsqueda está en las dos', () => {
    const missing = copy();
    missing.ticks.searches = missing.ticks.searches.filter(
      (item) => item['search_id'] !== CONFIRMATION,
    );
    expect(paths(researchConfirmationFamilySchema, missing)).toContain('ticks.searches');
    const order = copy();
    order.ticks.searches.reverse();
    expect(paths(researchConfirmationFamilySchema, order)).toEqual(['ticks.searches']);
    const both = copy();
    both.candles.searches.unshift({ ...at(both.ticks.searches, 0) });
    // En velas, la búsqueda en curso de ticks: cuenta 40 más y repite una identidad.
    both.candles.validation.n = 100;
    (both.union['validation'] as { n: number }).n = 170;
    expect(paths(researchConfirmationFamilySchema, both)).toEqual(['ticks.searches']);
  });

  it('la búsqueda en velas tiene su resumen, y la confirmación, solo sus tres estados', () => {
    const running = copy();
    const search = at(running.candles.searches, 0);
    running.candles.searches[0] = { ...search, state: 'running', statistics: null };
    expect(paths(researchConfirmationFamilySchema, running)).toContain('candles.searches.0.state');
    for (const state of ['pending', 'asserted', 'failed']) {
      const other = copy();
      const own = at(other.ticks.searches, 1);
      other.ticks.searches[1] = {
        ...own,
        state,
        statistics: state === 'asserted' ? own['statistics'] : null,
      };
      expect(paths(researchConfirmationFamilySchema, other), state).toContain(
        'ticks.searches.1.state',
      );
    }
    // Una búsqueda del oro en ticks de la familia sí puede esperar en la cola.
    const queued = copy();
    queued.ticks.searches[0] = { ...at(queued.ticks.searches, 0), state: 'pending' };
    queued.pending = true;
    expect(paths(researchConfirmationFamilySchema, queued)).toEqual([]);
  });

  it('marca pending y blocked con una búsqueda de cualquiera de las dos familias', () => {
    const pending = copy();
    pending.ticks.searches[0] = { ...at(pending.ticks.searches, 0), state: 'pending' };
    expect(paths(researchConfirmationFamilySchema, pending)).toEqual(['pending']);
    pending.pending = true;
    expect(paths(researchConfirmationFamilySchema, pending)).toEqual([]);
    for (const state of ['inconsistent', 'failed']) {
      const blocked = copy();
      const search = at(blocked.candles.searches, 0);
      blocked.candles.searches[0] = { ...search, state, statistics: null };
      // Sin estadísticos, cuenta sus 50 registradas, y la unión, 50 + 70.
      blocked.candles.validation = { n: 50, statistics: stats(0, '0', '0') } as never;
      (blocked.candles as unknown as { train: unknown }).train = {
        n: 0,
        statistics: stats(0, '0', '0'),
      };
      blocked.union = {
        validation: { n: 120, statistics: stats(25, '5', '90') },
        train: { n: 900, statistics: stats(900, '50', '4000') },
      };
      expect(paths(researchConfirmationFamilySchema, blocked), state).toEqual(['blocked']);
      blocked.blocked = true;
      expect(paths(researchConfirmationFamilySchema, blocked), state).toEqual([]);
    }
  });
});

// --- ResearchCandidateFreeze ---

function freeze(item = R100): Json {
  const gold = item.definition.market.symbol === 'frxXAUUSD';
  return {
    schema_version: '1.0.0',
    search_id: item.definition.origin.search_id,
    candidate_number: item.definition.origin.candidate_number,
    definition: clone(item.definition),
    strategy_version_id: item.version_id,
    rules_id: RULES[item.name],
    backtests: {
      train: hash('1'),
      validation: hash('2'),
      'cost_scale_1.5': hash('3'),
      cost_scale_2: hash('4'),
      latency_0: hash('5'),
      latency_2000: hash('6'),
    },
    neighbors: [
      { strategy_version_id: hash('7'), validation_net_result_cents: 120 },
      { strategy_version_id: hash('8'), validation_net_result_cents: 15 },
      { strategy_version_id: hash('9'), validation_net_result_cents: -40 },
    ],
    pbo: '0.500000',
    controls: gold
      ? [
          { role: 'shuffled', result: 'not_approved' },
          { role: 'r_100', result: 'approved' },
        ]
      : [{ role: 'shuffled', result: 'not_approved' }],
    recent_controls: { considered: 20, approved: 3 },
    mechanism: 'not_identified',
    demonstration: false,
  };
}

describe('ResearchCandidateFreeze (ADR-0025 §5)', () => {
  it('fija la huella de las reglas sin los campos de identidad', () => {
    for (const item of [R100, GOLD, SHADOW]) {
      expect(deriveStrategyRulesId(item.definition), item.name).toBe(RULES[item.name]);
    }
    // Las mismas reglas desde otra búsqueda, con otra identidad, dan la misma huella.
    const copy = {
      ...R100.definition,
      strategy_id: 'otra-estrategia',
      semantic_version: '2.0.0',
      description: 'Otra descripción.',
      origin: { ...R100.definition.origin, search_id: OTHER_SEARCH, candidate_number: 9 },
    };
    expect(deriveStrategyRulesId(copy)).toBe(RULES['multup-r100-ticks']);
    expect(deriveStrategyRulesId({ ...R100.definition, side: 'down' })).not.toBe(
      RULES['multup-r100-ticks'],
    );
  });

  it('acepta una de R_100 y una del oro, con su control de R_100', () => {
    expect(paths(researchCandidateFreezeSchema, freeze())).toEqual([]);
    expect(paths(researchCandidateFreezeSchema, freeze(GOLD))).toEqual([]);
    const noR100 = freeze(GOLD) as { controls: Json[] };
    noR100.controls.pop();
    expect(paths(researchCandidateFreezeSchema, noR100)).toEqual(['controls']);
    const extra = freeze() as { controls: Json[] };
    extra.controls.push({ role: 'r_100', result: 'approved' });
    expect(paths(researchCandidateFreezeSchema, extra)).toEqual(['controls']);
  });

  it('pide sus huellas y que la definición sea la de su candidata, disabled y sobre ticks en vivo', () => {
    expect(paths(researchCandidateFreezeSchema, { ...freeze(), rules_id: hash('a') })).toEqual([
      'rules_id',
    ]);
    expect(
      paths(researchCandidateFreezeSchema, { ...freeze(), strategy_version_id: hash('a') }),
    ).toEqual(['strategy_version_id']);
    expect(paths(researchCandidateFreezeSchema, { ...freeze(), candidate_number: 1 })).toEqual([
      'definition.origin',
    ]);
    const second = freeze() as { definition: Json };
    second.definition['semantic_version'] = '2.0.0';
    expect(paths(researchCandidateFreezeSchema, second)).toContain('definition.semantic_version');
    const shadow = { ...freeze(SHADOW), rules_id: RULES['multup-r100-shadow'] };
    expect(paths(researchCandidateFreezeSchema, shadow)).toEqual(['definition']);
    const candles = {
      ...freeze(CANDLES),
      rules_id: deriveStrategyRulesId(CANDLES.definition),
    };
    expect(paths(researchCandidateFreezeSchema, candles)).toEqual(['definition.market']);
  });

  it('cita repeticiones distintas, salvo la variante de la latencia de la búsqueda', () => {
    const same = freeze() as { backtests: Record<string, string> };
    same.backtests['latency_2000'] = validationOf(same);
    expect(paths(researchCandidateFreezeSchema, same)).toEqual([]);
    same.backtests['latency_0'] = validationOf(same);
    expect(paths(researchCandidateFreezeSchema, same)).toEqual(['backtests']);
    const cost = freeze() as { backtests: Record<string, string> };
    cost.backtests['cost_scale_2'] = validationOf(cost);
    expect(paths(researchCandidateFreezeSchema, cost)).toEqual(['backtests']);
  });

  it('lo que afirma el VPS solo puede impedirla: vecinas, PBO y controles, salvo en una de demostración', () => {
    const neighbors = freeze() as { neighbors: Json[] };
    neighbors.neighbors.push({ strategy_version_id: hash('a'), validation_net_result_cents: 0 });
    // 2 positivas de 4: menos de 2 de cada 3.
    expect(paths(researchCandidateFreezeSchema, neighbors)).toEqual(['neighbors']);
    expect(paths(researchCandidateFreezeSchema, { ...neighbors, demonstration: true })).toEqual([]);
    expect(paths(researchCandidateFreezeSchema, { ...freeze(), neighbors: [] })).toEqual([
      'neighbors',
    ]);
    expect(paths(researchCandidateFreezeSchema, { ...freeze(), pbo: '0.500001' })).toEqual(['pbo']);
    expect(paths(researchCandidateFreezeSchema, { ...freeze(), pbo: null })).toEqual([]);
    const failing = { ...freeze(), recent_controls: { considered: 20, approved: 4 } };
    expect(paths(researchCandidateFreezeSchema, failing)).toEqual(['recent_controls']);
    expect(paths(researchCandidateFreezeSchema, { ...failing, demonstration: true })).toEqual([
      'recent_controls',
    ]);
    // La PBO por encima de 0,5 impide también la de demostración.
    expect(
      paths(researchCandidateFreezeSchema, { ...freeze(), pbo: '0.500001', demonstration: true }),
    ).toEqual(['pbo']);
    const self = freeze() as { neighbors: Json[] };
    self.neighbors[2] = { strategy_version_id: R100.version_id, validation_net_result_cents: 5 };
    expect(paths(researchCandidateFreezeSchema, self)).toEqual(['neighbors']);
  });

  it('la de una confirmada cita su confirmación, es del oro y lleva solo la barajada (ADR-0033 §6)', () => {
    // Sin el campo, la identidad no cambia: el motor instalado no lo envía.
    const plain = researchCandidateFreezeSchema.parse(freeze(GOLD));
    expect('confirmation_id' in plain).toBe(false);
    const gold = freeze(GOLD) as { controls: Json[] };
    gold.controls.pop();
    const candle = { metric_micros: -120_500, trade_count: 212 };
    const confirmed = { ...gold, confirmation_id: hash('c'), candle_validation: candle };
    expect(paths(researchCandidateFreezeSchema, confirmed)).toEqual([]);
    expect(researchCandidateFreezeSchema.parse(confirmed).confirmation_id).toBe(hash('c'));
    // La validación en velas va con la confirmación, y solo con ella (PR 3c2).
    expect(paths(researchCandidateFreezeSchema, { ...gold, confirmation_id: hash('c') })).toEqual([
      'candle_validation',
    ]);
    // Sin confirmación, una del oro lleva también el control de R_100.
    expect(paths(researchCandidateFreezeSchema, { ...gold, candle_validation: candle })).toEqual([
      'candle_validation',
      'controls',
    ]);
    // Con el control de R_100, que una búsqueda en velas no tiene, no.
    const withCandle = { confirmation_id: hash('c'), candle_validation: candle };
    expect(paths(researchCandidateFreezeSchema, { ...freeze(GOLD), ...withCandle })).toEqual([
      'controls',
    ]);
    expect(paths(researchCandidateFreezeSchema, { ...freeze(), ...withCandle })).toEqual([
      'confirmation_id',
    ]);
    expect(paths(researchCandidateFreezeSchema, { ...confirmed, confirmation_id: 'c' })).toEqual([
      'confirmation_id',
    ]);
  });

  it('su respuesta empieza la ventana al congelar y dura sus D días', () => {
    const registration = {
      search_id: SEARCH,
      candidate_number: 0,
      freeze_id: hash('a'),
      version_id: R100.version_id,
      evaluation_id: EVALUATION,
      pre_registration_id: hash('b'),
      frozen_at_utc: FROZEN_AT,
      out_of_sample: { from_utc: FROZEN_AT, to_utc: '2026-12-31T00:00:00.000Z', days: 30 },
      demonstration: false,
    };
    expect(paths(researchCandidateFreezeRegistrationSchema, registration)).toEqual([]);
    expect(
      paths(researchCandidateFreezeRegistrationSchema, {
        ...registration,
        out_of_sample: { ...registration.out_of_sample, days: 29 },
      }),
    ).toEqual(['out_of_sample']);
    expect(
      paths(researchCandidateFreezeRegistrationSchema, {
        ...registration,
        frozen_at_utc: '2026-12-01T00:00:00.001Z',
      }),
    ).toEqual(['out_of_sample']);
  });
});

// --- StrategyPreRegistration ---

const VALIDATION = { from_utc: '2026-10-01T00:00:00.000Z', to_utc: '2026-10-31T00:00:00.000Z' };

function preRegistration(): Json {
  return {
    schema_version: '1.0.0',
    evaluation_id: EVALUATION,
    registered_at_utc: FROZEN_AT,
    strategy: {
      strategy_id: R100.definition.strategy_id,
      semantic_version: R100.definition.semantic_version,
      version_id: R100.version_id,
      rules_id: RULES['multup-r100-ticks'],
      responsible: ACCOUNT,
    },
    origin: { search_id: SEARCH, candidate_number: 0, freeze_id: hash('a') },
    hypothesis: 'positive_out_of_sample_result_per_trade',
    mechanism: 'hour_of_day',
    universe: { source: 'deriv_options', symbol: 'R_100', data: 'ticks' },
    dataset_set_id: hash('b'),
    windows: {
      train: { from_utc: '2026-06-01T00:00:00.000Z', to_utc: '2026-10-01T00:00:00.000Z' },
      validation: { ...VALIDATION },
      out_of_sample: { from_utc: FROZEN_AT, to_utc: '2026-12-31T00:00:00.000Z', days: 30 },
      out_of_sample_indicators_from_utc: '2026-11-24T00:00:00.000Z',
    },
    validation_trades: 60,
    execution: { latency_ms: 500, cost_scale: '1' },
    backtest_versions: {
      backtest: 'backtest-1.0.0',
      data_view: 'data-view-1.0.0',
      strategy_evaluator: 'strategy-evaluator-1.0.0',
      strategy_host: 'strategy-host-1.0.0',
    },
    metrics: { primary: 'daily_sharpe', auxiliary: 'backtest_metrics' },
    baseline: 'no_trading_and_no_edge',
    family: {
      validation: { n: 130, statistics: stats(100, '20', '1200') },
      train: { n: 3000, statistics: stats(3000, '-100', '17000') },
      source: 'asserted',
    },
    promotion: {
      min_trades: 30,
      wealth_threshold: '200',
      net_result: 'positive',
      max_drawdown_percent: R100.definition.position.max_drawdown_percent,
    },
    pause: 'drift_or_max_drawdown',
    retirement: 'owner_decision',
    demonstration: false,
  };
}

describe('StrategyPreRegistration (ADR-0025 §5 y §7)', () => {
  it('calcula D con 60 operaciones al ritmo de la validación, entre 14 y 56 días', () => {
    // 30 días de validación.
    expect(outOfSampleDays(60, VALIDATION)).toBe(30);
    expect(outOfSampleDays(45, VALIDATION)).toBe(40);
    expect(outOfSampleDays(47, VALIDATION)).toBe(39); // 38,3 hacia arriba
    expect(outOfSampleDays(200, VALIDATION)).toBe(14); // 9
    expect(outOfSampleDays(31, VALIDATION)).toBe(56); // 58,1
    expect(outOfSampleDays(0, VALIDATION)).toBe(56);
  });

  it('acepta el registro previo, con su ventana fuera de muestra después de la búsqueda', () => {
    expect(paths(strategyPreRegistrationSchema, preRegistration())).toEqual([]);
  });

  it('rechaza una D que no sale de la validación, una ventana que no dura D o que se solapa', () => {
    const days = preRegistration() as { validation_trades: number };
    days.validation_trades = 45;
    expect(paths(strategyPreRegistrationSchema, days)).toEqual(['windows.out_of_sample.days']);
    const length = preRegistration() as { windows: { out_of_sample: { to_utc: string } } };
    length.windows.out_of_sample.to_utc = '2026-12-30T00:00:00.000Z';
    expect(paths(strategyPreRegistrationSchema, length)).toEqual(['windows.out_of_sample']);
    const overlap = preRegistration() as { windows: { validation: { to_utc: string } } };
    overlap.windows.validation.to_utc = '2026-12-02T00:00:00.000Z';
    expect(paths(strategyPreRegistrationSchema, overlap)).toContain('windows.out_of_sample');
    const late = preRegistration() as { registered_at_utc: string };
    late.registered_at_utc = '2026-12-01T00:00:00.001Z';
    expect(paths(strategyPreRegistrationSchema, late)).toEqual(['windows.out_of_sample']);
  });

  it('arranca los indicadores al menos 7 días antes, y solo la de demostración va sin criterio', () => {
    const warmup = preRegistration() as { windows: Json };
    warmup.windows['out_of_sample_indicators_from_utc'] = '2026-11-24T00:00:00.001Z';
    expect(paths(strategyPreRegistrationSchema, warmup)).toEqual([
      'windows.out_of_sample_indicators_from_utc',
    ]);
    expect(paths(strategyPreRegistrationSchema, { ...preRegistration(), promotion: null })).toEqual(
      ['promotion'],
    );
    expect(
      paths(strategyPreRegistrationSchema, {
        ...preRegistration(),
        promotion: null,
        demonstration: true,
      }),
    ).toEqual([]);
    expect(
      paths(strategyPreRegistrationSchema, { ...preRegistration(), demonstration: true }),
    ).toEqual(['promotion']);
  });

  it('en una confirmada, fija sus dos familias, y la familia es su unión (ADR-0033 §5)', () => {
    const confirmed = () => {
      const value = preRegistration() as { universe: Json; family: Json };
      value.universe['symbol'] = 'frxXAUUSD';
      value.family = {
        validation: { n: 130, statistics: stats(100, '20', '1200') },
        train: { n: 3000, statistics: stats(3000, '-100', '17000') },
        source: 'recomputed',
      };
      return {
        ...value,
        confirmation: {
          confirmation_id: hash('c'),
          candles: {
            validation: { n: 53, statistics: stats(43, '30', '700') },
            train: { n: 1000, statistics: stats(1000, '-200', '9000') },
          },
          ticks: {
            validation: { n: 77, statistics: stats(57, '-10', '500') },
            train: { n: 2000, statistics: stats(2000, '100', '8000') },
          },
        },
      } as Json & { confirmation: { candles: Json; ticks: { validation: Json } } };
    };
    expect(paths(strategyPreRegistrationSchema, confirmed())).toEqual([]);
    const n = confirmed();
    n.confirmation.ticks.validation = { n: 78, statistics: stats(57, '-10', '500') };
    expect(paths(strategyPreRegistrationSchema, n)).toEqual(['family.validation']);
    const sums = confirmed();
    sums.confirmation.ticks.validation = { n: 77, statistics: stats(57, '-11', '500') };
    expect(paths(strategyPreRegistrationSchema, sums)).toEqual(['family.validation']);
    const measured = confirmed();
    measured.confirmation.ticks.validation = { n: 56, statistics: stats(57, '-10', '500') };
    expect(paths(strategyPreRegistrationSchema, measured)).toEqual([
      'confirmation.ticks.validation',
      'family.validation',
    ]);
    const r100 = confirmed();
    (r100 as unknown as { universe: Json }).universe['symbol'] = 'R_100';
    expect(paths(strategyPreRegistrationSchema, r100)).toEqual(['confirmation']);
  });

  it('solo para ticks de un mercado en vivo, con la hipótesis y los criterios fijados', () => {
    const candles = preRegistration() as { universe: Json };
    candles.universe['data'] = 'deriv_candles';
    expect(paths(strategyPreRegistrationSchema, candles)).toEqual(['universe.data']);
    const symbol = preRegistration() as { universe: Json };
    symbol.universe['symbol'] = 'cryBTCUSD';
    expect(paths(strategyPreRegistrationSchema, symbol)).toEqual(['universe.symbol']);
    const threshold = preRegistration() as { promotion: Json };
    threshold.promotion['wealth_threshold'] = '20';
    expect(paths(strategyPreRegistrationSchema, threshold)).toEqual(['promotion.wealth_threshold']);
  });
});

// --- EvidenceReport ---

function metrics(trades: number, netCents: number, drawdown: string): Json {
  const value = clone(backtestFixture.result.metrics);
  value['trade_count'] = trades;
  value['net_result_cents'] = netCents;
  value['max_drawdown'] = { ...(value['max_drawdown'] as Json), percent: drawdown };
  return value;
}

const windowEvidence = (id: string, trades: number, net: number, drawdown = '5.000000') => ({
  backtest_id: hash(id),
  result_logical_sha256: id.repeat(64),
  metrics: metrics(trades, net, drawdown),
  daily_sharpe: { days: 30, sharpe: '0.150000', skewness: '-0.200000', kurtosis: '3.400000' },
});

function report(): Json {
  return {
    schema_version: '1.0.0',
    evaluation_id: EVALUATION,
    version_id: R100.version_id,
    composed_at_utc: '2026-12-31T06:00:00.000Z',
    outcome: 'passed',
    code: null,
    train: windowEvidence('1', 120, 3000),
    validation: windowEvidence('2', 60, 900),
    out_of_sample: windowEvidence('a', 40, 700),
    deflated_sharpe: {
      train: { n: 3000, variance: '0.010000', expected_max: '0.350000', value: '0.200000' },
      validation: { n: 130, variance: '0.004000', expected_max: '0.150000', value: '0.960000' },
    },
    betting: { trades: 40, wealth: '250.123456', threshold: '200', invalid: null },
    context: { probabilistic_sharpe: '0.910000', validation_comparison: '0.420000' },
    baseline: { no_edge_cents: -80, tie_fraction: null },
    variants: [
      { variant: 'cost_scale_1.5', backtest_id: hash('3'), net_result_cents: 500 },
      { variant: 'cost_scale_2', backtest_id: hash('4'), net_result_cents: 200 },
      { variant: 'latency_0', backtest_id: hash('5'), net_result_cents: 950 },
      { variant: 'latency_2000', backtest_id: hash('6'), net_result_cents: 700 },
    ],
    subwindows: [
      { from_utc: VALIDATION.from_utc, to_utc: '2026-10-11T00:00:00.000Z', net_result_cents: 300 },
      {
        from_utc: '2026-10-11T00:00:00.000Z',
        to_utc: '2026-10-21T00:00:00.000Z',
        net_result_cents: -50,
      },
      { from_utc: '2026-10-21T00:00:00.000Z', to_utc: VALIDATION.to_utc, net_result_cents: 650 },
    ],
    vps_asserted: {
      neighbors: (freeze() as { neighbors: Json[] }).neighbors,
      pbo: '0.500000',
      controls: [{ role: 'shuffled', result: 'not_approved' }],
      recent_controls: { considered: 20, approved: 3 },
      mechanism: 'hour_of_day',
    },
    frozen_versions: [
      {
        version_id: hash('c'),
        frozen_at_utc: '2026-11-20T00:00:00.000Z',
        same_family: false,
        outcome: 'not_validated',
        code: 'insufficient_sample',
      },
      {
        version_id: R100.version_id,
        frozen_at_utc: FROZEN_AT,
        same_family: true,
        outcome: 'passed',
        code: null,
      },
      {
        version_id: hash('d'),
        frozen_at_utc: '2026-12-05T00:00:00.000Z',
        same_family: true,
        outcome: null,
        code: null,
      },
    ],
    pre_registration: preRegistration(),
    assumptions: [],
    limitations: ['baseline_approximate', 'statistics_asserted', 'vps_asserted'],
  };
}

describe('EvidenceReport (ADR-0025 §7 y §11)', () => {
  it('acepta el informe de una versión que pasa su criterio de promoción', () => {
    expect(paths(evidenceReportSchema, report())).toEqual([]);
  });

  it('el de una confirmada lleva su confirmación y sus dos limitaciones (ADR-0033 §6)', () => {
    const vectors = JSON.parse(
      readFileSync(
        new URL('../../../test-vectors/evaluation-oos/v1/confirmed.json', import.meta.url),
        'utf8',
      ),
    ) as { cases: { expected: { report: Json } }[] };
    const confirmed = () =>
      clone(at(vectors.cases, 0).expected.report) as Json & {
        confirmation?: Json;
        limitations: string[];
      };
    expect(paths(evidenceReportSchema, confirmed())).toEqual([]);
    const without = confirmed();
    delete without.confirmation;
    expect(paths(evidenceReportSchema, without)).toEqual(['confirmation']);
    const other = confirmed();
    other.confirmation = { ...other.confirmation, search_id: hash('e') };
    expect(paths(evidenceReportSchema, other)).toEqual(['confirmation']);
    const otherId = confirmed();
    otherId.confirmation = { ...otherId.confirmation, confirmation_id: hash('e') };
    expect(paths(evidenceReportSchema, otherId)).toEqual(['confirmation']);
    for (const name of ['shuffled_control_only', 'confirmed_in_ticks']) {
      const limitations = confirmed();
      limitations.limitations = limitations.limitations.filter((item) => item !== name);
      expect(paths(evidenceReportSchema, limitations)).toEqual(['limitations']);
    }
    const order = confirmed();
    order.limitations = [...order.limitations].reverse();
    expect(paths(evidenceReportSchema, order)).toEqual(['limitations']);
    // Sin confirmación en el registro previo, el informe no lleva una.
    expect(
      paths(evidenceReportSchema, { ...report(), confirmation: confirmed().confirmation }),
    ).toEqual(['confirmation']);
  });

  it('el resultado es el del criterio: la riqueza, el resultado neto y la caída', () => {
    // En el borde: una riqueza de 200 justos y 30 operaciones justas pasan.
    const edge = report() as Json & { betting: Json };
    edge.betting['wealth'] = '200.000000';
    edge.betting['trades'] = 30;
    edge['out_of_sample'] = windowEvidence('a', 30, 700);
    expect(paths(evidenceReportSchema, edge)).toEqual([]);
    const wealth = report() as { betting: Json };
    wealth.betting['wealth'] = '199.999999';
    expect(paths(evidenceReportSchema, wealth)).toEqual(['outcome']);
    expect(paths(evidenceReportSchema, { ...wealth, outcome: 'failed' })).toContain(
      'frozen_versions',
    );
    const loss = report() as { out_of_sample: Json };
    loss.out_of_sample = windowEvidence('a', 40, 0);
    expect(paths(evidenceReportSchema, loss)).toEqual(['outcome']);
    const drawdown = report() as { out_of_sample: Json };
    drawdown.out_of_sample = windowEvidence('a', 40, 700, '50.000000');
    expect(paths(evidenceReportSchema, drawdown)).toEqual(['outcome']);
  });

  it('con menos de 30 operaciones o una prueba inválida, queda no validada con su código', () => {
    const sample = report() as Json & { betting: Json; frozen_versions: Json[] };
    sample['out_of_sample'] = windowEvidence('a', 29, 700);
    sample.betting['trades'] = 29;
    expect(paths(evidenceReportSchema, sample)).toContain('code');
    sample['outcome'] = 'not_validated';
    sample['code'] = 'insufficient_sample';
    sample.frozen_versions[1] = {
      ...sample.frozen_versions[1],
      outcome: 'not_validated',
      code: 'insufficient_sample',
    };
    expect(paths(evidenceReportSchema, sample)).toEqual([]);
    const invalid = report() as Json & { betting: Json };
    invalid.betting['invalid'] = 'overlapping_trades';
    expect(paths(evidenceReportSchema, invalid)).toContain('code');
    // La prueba usa cada operación fuera de muestra.
    const trades = report() as { betting: Json };
    trades.betting['trades'] = 39;
    expect(paths(evidenceReportSchema, trades)).toEqual(['betting.trades']);
  });

  it('sin resultado fuera de muestra solo con un código de error, y sin prueba ni contexto', () => {
    const none = {
      ...report(),
      outcome: 'not_validated',
      code: 'hash_mismatch',
      out_of_sample: null,
      betting: null,
      context: null,
      baseline: null,
      limitations: ['statistics_asserted', 'vps_asserted'],
    } as unknown as Json & { frozen_versions: Json[] };
    none.frozen_versions[1] = {
      ...none.frozen_versions[1],
      outcome: 'not_validated',
      code: 'hash_mismatch',
    };
    expect(paths(evidenceReportSchema, none)).toEqual([]);
    expect(paths(evidenceReportSchema, { ...none, code: 'insufficient_sample' })).toContain(
      'out_of_sample',
    );
    expect(paths(evidenceReportSchema, { ...none, betting: report()['betting'] })).toContain(
      'betting',
    );
    // La causa de la revisión técnica, o un error de la prueba, también en las demás versiones.
    expect(paths(evidenceReportSchema, { ...none, code: 'data_unavailable' })).toContain(
      'frozen_versions',
    );
  });

  it('sin línea base, con su resultado, queda no validada', () => {
    const noBaseline = {
      ...report(),
      baseline: null,
      limitations: ['statistics_asserted', 'vps_asserted'],
    } as unknown as Json & { frozen_versions: Json[] };
    expect(paths(evidenceReportSchema, noBaseline)).toContain('code');
    noBaseline['outcome'] = 'not_validated';
    noBaseline['code'] = 'baseline_unavailable';
    noBaseline.frozen_versions[1] = {
      ...noBaseline.frozen_versions[1],
      outcome: 'not_validated',
      code: 'baseline_unavailable',
    };
    expect(paths(evidenceReportSchema, noBaseline)).toEqual([]);
    // También una de demostración: sin línea base, no validada.
    const pre = { ...preRegistration(), promotion: null, demonstration: true };
    const demo = {
      ...noBaseline,
      pre_registration: pre,
      limitations: ['demonstration_no_edge', 'statistics_asserted', 'vps_asserted'],
    };
    expect(paths(evidenceReportSchema, demo)).toEqual([]);
    expect(
      paths(evidenceReportSchema, {
        ...demo,
        outcome: 'demonstration',
        code: null,
        frozen_versions: report()['frozen_versions'],
      }),
    ).toContain('code');
    // Sin resultado, sin línea base.
    const none = {
      ...report(),
      outcome: 'not_validated',
      code: 'hash_mismatch',
      out_of_sample: null,
      betting: null,
      context: null,
    } as unknown as Json & { frozen_versions: Json[] };
    none.frozen_versions[1] = {
      ...none.frozen_versions[1],
      outcome: 'not_validated',
      code: 'hash_mismatch',
    };
    expect(paths(evidenceReportSchema, none)).toContain('baseline');
  });

  it('solo los errores de la réplica o de la prueba vuelven a admitir unas reglas (ADR-0025 §5)', () => {
    expect(REFREEZE_CODES).toEqual([...BACKTEST_ERROR_CODES, 'data_unavailable']);
    for (const code of [
      'hash_mismatch',
      'filters_mismatch',
      'definition_mismatch',
      'insufficient_sample',
    ]) {
      expect(REFREEZE_CODES, code).not.toContain(code);
    }
  });

  it('el Sharpe deflactado usa la familia del registro previo, y las limitaciones, su condición', () => {
    const deflated = report() as { deflated_sharpe: { validation: Json } };
    deflated.deflated_sharpe.validation['n'] = 129;
    expect(paths(evidenceReportSchema, deflated)).toEqual(['deflated_sharpe.validation']);
    expect(paths(evidenceReportSchema, { ...report(), limitations: ['vps_asserted'] })).toEqual([
      'limitations',
    ]);
    // Sin vecinas, lo dice.
    const lonely = report() as { vps_asserted: Json; limitations: string[] };
    lonely.vps_asserted['neighbors'] = [];
    expect(paths(evidenceReportSchema, lonely)).toEqual(['limitations']);
    lonely.limitations = [
      'baseline_approximate',
      'no_neighbors',
      'statistics_asserted',
      'vps_asserted',
    ];
    expect(paths(evidenceReportSchema, lonely)).toEqual([]);
  });

  it('una de demostración termina como demostración, sin criterio', () => {
    const pre = { ...preRegistration(), promotion: null, demonstration: true };
    const demo = {
      ...report(),
      pre_registration: pre,
      outcome: 'demonstration',
      limitations: [
        'baseline_approximate',
        'demonstration_no_edge',
        'statistics_asserted',
        'vps_asserted',
      ],
    } as unknown as Json & {
      frozen_versions: Json[];
    };
    demo.frozen_versions[1] = { ...demo.frozen_versions[1], outcome: 'demonstration' };
    expect(paths(evidenceReportSchema, demo)).toEqual([]);
    expect(paths(evidenceReportSchema, { ...report(), outcome: 'demonstration' })).toContain(
      'outcome',
    );
  });

  it('lleva sus variantes y sus subventanas en orden, y cada versión congelada una vez', () => {
    const variants = report() as { variants: Json[] };
    variants.variants.reverse();
    expect(paths(evidenceReportSchema, variants)).toEqual(['variants']);
    const sub = report() as { subwindows: Json[] };
    sub.subwindows[1] = { ...sub.subwindows[1], from_utc: '2026-10-12T00:00:00.000Z' };
    expect(paths(evidenceReportSchema, sub)).toEqual(['subwindows']);
    // Tres tramos seguidos, pero el primero con un día de más.
    const days = report() as { subwindows: Json[] };
    days.subwindows[0] = { ...days.subwindows[0], to_utc: '2026-10-12T00:00:00.000Z' };
    days.subwindows[1] = { ...days.subwindows[1], from_utc: '2026-10-12T00:00:00.000Z' };
    expect(paths(evidenceReportSchema, days)).toEqual(['subwindows']);
    // Y el segundo con un día de más.
    const second = report() as { subwindows: Json[] };
    second.subwindows[1] = { ...second.subwindows[1], to_utc: '2026-10-22T00:00:00.000Z' };
    second.subwindows[2] = { ...second.subwindows[2], from_utc: '2026-10-22T00:00:00.000Z' };
    expect(paths(evidenceReportSchema, second)).toEqual(['subwindows']);
    const order = report() as { frozen_versions: Json[] };
    order.frozen_versions.reverse();
    expect(paths(evidenceReportSchema, order)).toEqual(['frozen_versions']);
    const self = report() as { frozen_versions: Json[] };
    self.frozen_versions.splice(1, 1);
    expect(paths(evidenceReportSchema, self)).toEqual(['frozen_versions']);
    const other = report() as { pre_registration: Json };
    other.pre_registration['evaluation_id'] = '01934f3a-7b2c-7d4e-8f60-000000000002';
    expect(paths(evidenceReportSchema, other)).toEqual(['pre_registration']);
    expect(
      paths(evidenceReportSchema, { ...report(), composed_at_utc: '2026-12-30T00:00:00.000Z' }),
    ).toEqual(['composed_at_utc']);
  });
});

// --- La aprobación y los errores ---

describe('la aprobación y los errores de las rutas nuevas (ADR-0025 §5 y §11)', () => {
  it('rechazar lleva su motivo, y solo aprobar crea la versión de shadow', () => {
    expect(
      strategyDecisionRequestSchema.safeParse({ decision: 'approve', text: null }).success,
    ).toBe(true);
    expect(
      strategyDecisionRequestSchema.safeParse({ decision: 'reject', text: null }).success,
    ).toBe(false);
    expect(
      strategyDecisionRequestSchema.safeParse({ decision: 'reject', text: 'Demasiado riesgo.' })
        .success,
    ).toBe(true);
    const decision = {
      version_id: R100.version_id,
      decision: 'approve',
      shadow_version_id: SHADOW.version_id,
      decided_at_utc: '2027-01-02T10:00:00.000Z',
      audit_event_id: EVALUATION,
    };
    expect(strategyDecisionSchema.safeParse(decision).success).toBe(true);
    expect(strategyDecisionSchema.safeParse({ ...decision, decision: 'reject' }).success).toBe(
      false,
    );
    expect(strategyDecisionSchema.safeParse({ ...decision, shadow_version_id: null }).success).toBe(
      false,
    );
  });

  it('el informe de una versión es el suyo, con su identidad, y la decisión, de ella y después', () => {
    const parsed = evidenceReportSchema.parse(report());
    const evidence = {
      version_id: R100.version_id,
      evidence: {
        report_id: deriveEvidenceReportId(parsed),
        completed_at_utc: parsed.composed_at_utc,
        report: report(),
      },
      decision: {
        version_id: R100.version_id,
        decision: 'reject',
        shadow_version_id: null,
        decided_at_utc: parsed.composed_at_utc,
        audit_event_id: EVALUATION,
      },
    };
    expect(paths(strategyEvidenceSchema, evidence)).toEqual([]);
    expect(paths(strategyEvidenceSchema, { ...evidence, decision: null })).toEqual([]);
    expect(
      paths(strategyEvidenceSchema, {
        version_id: R100.version_id,
        evidence: null,
        decision: null,
      }),
    ).toEqual([]);
    expect(paths(strategyEvidenceSchema, { ...evidence, version_id: SHADOW.version_id })).toEqual([
      'evidence.report.version_id',
      'decision.version_id',
    ]);
    expect(
      paths(strategyEvidenceSchema, {
        ...evidence,
        evidence: { ...evidence.evidence, report_id: hash('9') },
      }),
    ).toEqual(['evidence.report_id']);
    expect(paths(strategyEvidenceSchema, { ...evidence, evidence: null })).toEqual(['decision']);
    expect(
      paths(strategyEvidenceSchema, {
        ...evidence,
        decision: { ...evidence.decision, decided_at_utc: '2026-12-31T05:59:59.999Z' },
      }),
    ).toEqual(['decision.decided_at_utc']);
    // Un informe que no cumple sus reglas no pasa dentro de la respuesta.
    expect(
      strategyEvidenceSchema.safeParse({
        ...evidence,
        evidence: { ...evidence.evidence, report: { ...report(), outcome: 'failed' } },
      }).success,
    ).toBe(false);
  });

  it('freeze_rejected y decision_rejected llevan su motivo', () => {
    const request_id = '00000000-0000-4000-8000-000000000001';
    for (const reason of ['already_frozen', 'family_pending', 'too_many_open', 'window_overlap']) {
      expect(
        apiErrorSchema.safeParse({ error: { code: 'freeze_rejected', request_id, reason } })
          .success,
        reason,
      ).toBe(true);
    }
    expect(
      apiErrorSchema.safeParse({ error: { code: 'freeze_rejected', request_id } }).success,
    ).toBe(false);
    expect(
      apiErrorSchema.safeParse({
        error: { code: 'decision_rejected', request_id, reason: 'shadow_limit' },
      }).success,
    ).toBe(true);
    expect(
      apiErrorSchema.safeParse({
        error: { code: 'decision_rejected', request_id, reason: 'already_frozen' },
      }).success,
    ).toBe(false);
  });
});

describe('el JSON Schema de los contratos de la evaluación', () => {
  it('acepta lo que acepta el runtime y rechaza un campo de más', () => {
    const cases: readonly [string, Json][] = [
      ['research-family-stats', family()],
      ['research-confirmation-family', confirmationFamily()],
      ['research-candidate-freeze', freeze()],
      ['strategy-pre-registration', preRegistration()],
      ['evidence-report', report()],
    ];
    for (const [name, value] of cases) {
      const url = import.meta.resolve(`@buoh/contracts/json-schema/${name}`);
      const ajv = new Ajv2020({ allErrors: true, strict: true });
      addFormats(ajv);
      const validate = ajv.compile(JSON.parse(readFileSync(new URL(url), 'utf8')) as object);
      expect(validate(value), name).toBe(true);
      expect(validate({ ...value, extra: 1 }), name).toBe(false);
    }
  });
});
