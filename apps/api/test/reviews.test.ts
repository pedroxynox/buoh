import { readFileSync } from 'node:fs';

import {
  backtestResultSchema,
  canonicalJson,
  deriveBacktestResultLogicalSha256,
  REFREEZE_CODES,
  researchCandidateFreezeSchema,
  sha256Hex,
  type BacktestResult,
  type BacktestSpec,
  type ResearchCandidateFreeze,
  type StrategyDefinition,
  type StrategyPreRegistration,
} from '@buoh/contracts';
import {
  backtestEnvironment,
  MemoryResultStore,
  REPLICA_CHILD_LIMITS as BACKTEST_REPLICA_LIMITS,
  runBacktests,
} from '@buoh/backtest/ejecutar';
import { familyVariance, fixed6 } from '@buoh/backtest/estadistica';
import { describe, expect, it } from 'vitest';

import { at } from '../../backtest/test/support/datasets.js';
import { definitionWith, scenario, specOf } from '../../backtest/test/support/scenario.js';
import { ObjectReadError } from '@buoh/market-data-worker/lectura';

import { StorageUnavailableError } from '../src/errors.js';
import { REPLICA_CHILD_LIMITS } from '../src/queue/child.js';
import type { ResearchStoredDataset } from '../src/research/datasets.js';
import { prepareReplica } from '../src/research/replica-plan.js';
import {
  replicaJobSchema,
  replicaOutcomeSchema,
  resultJcs,
  type ReplicaBacktestOutput,
  type ReplicaJob,
} from '../src/research/replica.js';
import { runReplica } from '../src/research/replica-run.js';
import {
  checkRegistered,
  deriveReplicaId,
  failedReview,
  REVIEW_BACKTEST_KEYS,
  replicaBacktestIds,
  reviewOf,
  type ReviewInput,
  type ReviewReady,
  type ReviewRepetition,
} from '../src/research/review.js';
import { useDeterminismGuards } from './support.js';

// La réplica y la revisión técnica (ADR-0025 §6 y §10; PR 5a de su §15), sin PostgreSQL ni el hijo:
// lo que comprueba antes de la réplica, sobre los vectores de la congelación
// (test-vectors/evaluation-freeze/v1), que calculó un programa aparte; la réplica de punta a punta,
// con los datasets sintéticos de apps/backtest, frente a la repetición del VPS con el mismo código; y
// cómo sale la revisión de lo que da la réplica, con resultados escritos a mano.
useDeterminismGuards();

/** El valor, que la prueba sabe que existe. */
function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) {
    throw new TypeError('Falta un valor.');
  }
  return value;
}

const vectors = JSON.parse(
  readFileSync(
    new URL('../../../test-vectors/evaluation-freeze/v1/freeze.json', import.meta.url),
    'utf8',
  ),
) as {
  definitions: Record<string, StrategyDefinition>;
  cases: {
    name: string;
    freeze: Record<string, unknown> & { definition: string };
    freeze_id: string;
    expected: { pre_registration?: StrategyPreRegistration; pre_registration_id?: string };
  }[];
};

const confirmedVectors = JSON.parse(
  readFileSync(
    new URL('../../../test-vectors/evaluation-freeze/v1/confirmed.json', import.meta.url),
    'utf8',
  ),
) as typeof vectors;

/** Lo registrado de un caso aceptado de los vectores, como lo deja la congelación. */
function inputOf(name: string, file = vectors): ReviewInput {
  const vector = file.cases.find((item) => item.name === name);
  const preRegistration = vector?.expected.pre_registration;
  if (vector === undefined || preRegistration === undefined) {
    throw new TypeError(`Falta el caso ${name}.`);
  }
  const definition = file.definitions[vector.freeze.definition];
  const freeze = researchCandidateFreezeSchema.parse({ ...vector.freeze, definition });
  return {
    versionId: freeze.strategy_version_id,
    freezeId: vector.freeze_id,
    freezeJcs: canonicalJson(freeze),
    definitionJcs: canonicalJson(freeze.definition),
    preRegistrationId: vector.expected.pre_registration_id ?? '',
    preRegistrationJcs: canonicalJson(preRegistration),
  };
}

function readyOf(input: ReviewInput): ReviewReady {
  const ready = checkRegistered(input);
  if ('failed' in ready) {
    throw new TypeError(`No está lista: ${ready.failed}.`);
  }
  return ready;
}

describe('lo que la revisión comprueba antes de la réplica (ADR-0025 §6)', () => {
  it('una congelación aceptada está lista, con su definición y su registro previo', () => {
    for (const name of ['r100-d-55', 'r100-demostracion', 'oro-latencia-2000-familia-afirmada']) {
      const input = inputOf(name);
      const ready = readyOf(input);
      expect(ready.versionId).toBe(input.versionId);
      expect(ready.preRegistration.origin.freeze_id).toBe(input.freezeId);
    }
  });

  it('una definición que no es la de la congelación es definition_mismatch', () => {
    const input = inputOf('r100-d-55');
    const definition = JSON.parse(input.definitionJcs) as StrategyDefinition;
    const other = canonicalJson({
      ...definition,
      signals: { ...definition.signals, max_entries_per_day: 9 },
    });
    expect(checkRegistered({ ...input, definitionJcs: other })).toEqual({
      failed: 'definition_mismatch',
    });
    // Sin su JCS, aunque sea la misma definición.
    expect(
      checkRegistered({ ...input, definitionJcs: JSON.stringify(definition, null, 1) }),
    ).toEqual({ failed: 'definition_mismatch' });
    expect(checkRegistered({ ...input, definitionJcs: '{' })).toEqual({
      failed: 'definition_mismatch',
    });
    expect(checkRegistered({ ...input, versionId: `sha256:${'0'.repeat(64)}` })).toEqual({
      failed: 'definition_mismatch',
    });
  });

  it('un registro previo que no cumple su contrato o no es el de la congelación es pre_registration_incomplete', () => {
    const input = inputOf('r100-d-55');
    const pre = JSON.parse(input.preRegistrationJcs) as StrategyPreRegistration;
    const incomplete = { ...pre } as Partial<StrategyPreRegistration>;
    delete incomplete.promotion;
    const cases: Partial<ReviewInput>[] = [
      { preRegistrationJcs: canonicalJson(incomplete) },
      { preRegistrationJcs: JSON.stringify(pre, null, 1) },
      { preRegistrationId: `sha256:${'0'.repeat(64)}` },
      { freezeId: `sha256:${'0'.repeat(64)}` },
      {
        preRegistrationJcs: canonicalJson({
          ...pre,
          origin: { ...pre.origin, candidate_number: pre.origin.candidate_number + 1 },
        }),
      },
      { preRegistrationJcs: canonicalJson({ ...pre, demonstration: true, promotion: null }) },
    ];
    for (const change of cases) {
      const changed = { ...input, ...change };
      if (change.preRegistrationJcs !== undefined && change.preRegistrationId === undefined) {
        changed.preRegistrationId = `sha256:${sha256Hex(change.preRegistrationJcs)}`;
      }
      expect(checkRegistered(changed)).toEqual({ failed: 'pre_registration_incomplete' });
    }
  });

  it('en una confirmada, el registro previo cita la misma confirmación que la congelación (ADR-0033 §6)', () => {
    const input = inputOf('confirmada-d-27', confirmedVectors);
    const ready = readyOf(input);
    expect(ready.preRegistration.confirmation?.confirmation_id).toBe(ready.freeze.confirmation_id);
    const pre = JSON.parse(input.preRegistrationJcs) as StrategyPreRegistration;
    const without = { ...pre };
    delete without.confirmation;
    const other = {
      ...pre,
      confirmation: { ...must(pre.confirmation), confirmation_id: `sha256:${'e'.repeat(64)}` },
    };
    for (const changed of [without, other]) {
      const text = canonicalJson(changed);
      expect(
        checkRegistered({
          ...input,
          preRegistrationJcs: text,
          preRegistrationId: `sha256:${sha256Hex(text)}`,
        }),
      ).toEqual({ failed: 'pre_registration_incomplete' });
    }
    // Y al revés: una congelación sin confirmación con un registro previo que cita una.
    const plain = inputOf('oro-latencia-2000-familia-afirmada');
    const plainPre = JSON.parse(plain.preRegistrationJcs) as StrategyPreRegistration;
    const zero = { n: 0, statistics: { count: 0, sum_micros: '0', sum_squares_micros: '0' } };
    const cited = canonicalJson({
      ...plainPre,
      confirmation: {
        confirmation_id: `sha256:${'e'.repeat(64)}`,
        candles: { validation: plainPre.family.validation, train: plainPre.family.train },
        ticks: { validation: zero, train: zero },
      },
    });
    expect(
      checkRegistered({
        ...plain,
        preRegistrationJcs: cited,
        preRegistrationId: `sha256:${sha256Hex(cited)}`,
      }),
    ).toEqual({ failed: 'pre_registration_incomplete' });
  });

  it('corre cinco backtests con una búsqueda de 0 o de 2000 ms, y seis con otra latencia', () => {
    expect(replicaBacktestIds(readyOf(inputOf('r100-d-55')).freeze)).toHaveLength(6);
    expect(replicaBacktestIds(readyOf(inputOf('r100-latencia-0')).freeze)).toHaveLength(5);
    expect(
      replicaBacktestIds(readyOf(inputOf('oro-latencia-2000-familia-afirmada')).freeze),
    ).toHaveLength(5);
  });
});

describe('los límites del hijo de la réplica (ADR-0019 §12; ADR-0024 §9)', () => {
  it('son los de @buoh/backtest/ejecutar', () => {
    expect(REPLICA_CHILD_LIMITS).toEqual({
      ...BACKTEST_REPLICA_LIMITS,
      nodeFlags: [...BACKTEST_REPLICA_LIMITS.nodeFlags],
    });
  });
});

// --- La réplica de punta a punta, con los datasets sintéticos de apps/backtest ---

const VPS = { ...backtestEnvironment('vps'), runner: 'vps' as const };

/** Las seis repeticiones de una finalista sobre el escenario de apps/backtest, de latencia 1000. */
function sixSpecs(definition: StrategyDefinition, series: BacktestSpec['series']) {
  const train = specOf(definition, series, { window_from_utc: at(60), window_to_utc: at(250) });
  const validation = specOf(definition, series, {
    window_from_utc: at(250),
    window_to_utc: at(500),
  });
  const variant = (execution: BacktestSpec['execution']) => ({ ...validation, execution });
  return {
    train,
    validation,
    'cost_scale_1.5': variant({ cost_scale: '1.5', latency_ms: 1000 }),
    cost_scale_2: variant({ cost_scale: '2', latency_ms: 1000 }),
    latency_0: variant({ cost_scale: '1', latency_ms: 0 }),
    latency_2000: variant({ cost_scale: '1', latency_ms: 2000 }),
  };
}

/** La versión lista para revisar, con sus repeticiones y su familia de `N_val = 1`. */
function readyFor(
  definition: StrategyDefinition,
  ids: Record<(typeof REVIEW_BACKTEST_KEYS)[number], string>,
  demonstration: boolean,
): ReviewReady {
  const freeze = {
    backtests: ids,
    neighbors: [],
    demonstration,
  } as unknown as ResearchCandidateFreeze;
  const preRegistration = {
    family: {
      validation: { n: 1, statistics: { count: 1, sum_micros: '0', sum_squares_micros: '0' } },
    },
  } as unknown as StrategyPreRegistration;
  return {
    versionId: `sha256:${sha256Hex(canonicalJson(definition))}`,
    freezeId: `sha256:${'f'.repeat(64)}`,
    preRegistrationId: `sha256:${'e'.repeat(64)}`,
    freeze,
    definition,
    preRegistration,
  };
}

/** Lo que devuelve el hijo, después de pasar por IPC en JSON. */
const overIpc = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

describe(
  'la réplica repite las repeticiones del VPS (ADR-0025 §6; ADR-0024 §7 y §9)',
  { timeout: 60_000 },
  () => {
    it('da sus mismos hashes lógicos, sin guardar las partes, y la revisión pasa una de demostración', async () => {
      const { datasets, reader, series } = scenario();
      const definition = definitionWith();
      const specs = sixSpecs(definition, series);
      const keys = REVIEW_BACKTEST_KEYS;
      const vps = await runBacktests({
        backtests: keys.map((key) => ({ definition, spec: specs[key] })),
        datasets,
        environment: VPS,
        reader,
        store: new MemoryResultStore(),
      });
      const repetitions = new Map<string, ReviewRepetition>(
        vps.map((output, index) => [
          output.result.backtest_id,
          {
            logicalSha256: deriveBacktestResultLogicalSha256(output.result),
            parity: index < 2 ? 'match' : 'not_compared',
          },
        ]),
      );
      expect(vps.every((output) => output.result.status === 'completed')).toBe(true);
      const job: ReplicaJob = replicaJobSchema.parse(
        overIpc({
          groups: [
            {
              datasets,
              backtests: keys.map((key) => ({
                spec: specs[key],
                definition,
                trades: key === 'validation',
              })),
            },
          ],
        }),
      );
      const outcome = replicaOutcomeSchema.parse(overIpc(await runReplica(job, reader)));
      if (outcome.kind !== 'completed') {
        throw new TypeError('La réplica no terminó.');
      }
      expect(outcome.backtests.map((item) => item.result.environment.runner)).toEqual(
        keys.map(() => 'api'),
      );
      const outputs = new Map(outcome.backtests.map((item) => [item.result.backtest_id, item]));
      const ids = Object.fromEntries(
        keys.map((key, index) => [key, vps[index]?.result.backtest_id ?? '']),
      ) as Record<(typeof keys)[number], string>;
      const demonstration = reviewOf(readyFor(definition, ids, true), repetitions, outputs);
      expect(demonstration.outcome).toBe('passed');
      expect(demonstration.code).toBeNull();
      expect(
        demonstration.replica?.backtests.every(
          (item) => item.logical_sha256 === item.repetition_logical_sha256,
        ),
      ).toBe(true);
      expect(demonstration.results).toHaveLength(6);
      for (const result of demonstration.results) {
        expect(sha256Hex(result.jcs)).toBe(result.sha256);
      }
      // Las series de la réplica (PR 5b): los días del entrenamiento y de la validación, como los del
      // VPS, y el resultado de cada operación de la validación, como sus filas de posiciones.
      const kept = must(demonstration.replica?.series);
      expect(kept.train_daily_cents).toEqual(vps[0]?.daily?.daily_cents);
      expect(kept.validation_daily_cents).toEqual(vps[1]?.daily?.daily_cents);
      expect(kept.validation_trade_cents).toHaveLength(must(vps[1]?.result.metrics).trade_count);
      expect(kept.validation_trade_cents.reduce((sum, cents) => sum + cents, 0)).toBe(
        must(vps[1]?.result.metrics).net_result_cents,
      );
      expect(kept.validation_trade_cents.length).toBeGreaterThan(0);
      expect(outcome.backtests.map((item) => item.trade_cents === null)).toEqual(
        keys.map((key) => key !== 'validation'),
      );
      // Una de verdad tiene que pasar los filtros, y diez minutos no son 30 días.
      const real = reviewOf(readyFor(definition, ids, false), repetitions, outputs);
      expect(real.code).toBe('filters_mismatch');
      expect(real.replica?.filters?.failed).toContain('min_sample');
      // Una repetición registrada con otro hash lógico, o sin la paridad en match.
      const validationId = ids.validation;
      const other = new Map(repetitions);
      other.set(validationId, { logicalSha256: 'a'.repeat(64), parity: 'match' });
      expect(reviewOf(readyFor(definition, ids, true), other, outputs).code).toBe('hash_mismatch');
      other.set(validationId, {
        ...must(repetitions.get(validationId)),
        parity: 'mismatch',
      });
      expect(reviewOf(readyFor(definition, ids, true), other, outputs).code).toBe(
        'parity_not_matched',
      );
    });

    it('un dataset de la serie sin verificar deja la revisión fallida con su código, que vuelve a admitir las reglas', async () => {
      const { datasets, reader, series } = scenario();
      const definition = definitionWith();
      const specs = sixSpecs(definition, series);
      const keys = REVIEW_BACKTEST_KEYS;
      const job = replicaJobSchema.parse(
        overIpc({
          groups: [
            {
              datasets: datasets.map((item, index) =>
                index === 0 ? { ...item, verified: false } : item,
              ),
              backtests: keys.map((key) => ({
                spec: specs[key],
                definition,
                trades: key === 'validation',
              })),
            },
          ],
        }),
      );
      const outcome = await runReplica(job, reader);
      if (outcome.kind !== 'completed') {
        throw new TypeError('La réplica no terminó.');
      }
      const outputs = new Map(outcome.backtests.map((item) => [item.result.backtest_id, item]));
      const ids = Object.fromEntries(
        keys.map((key) => [key, outcome.backtests[keys.indexOf(key)]?.result.backtest_id ?? '']),
      ) as Record<(typeof keys)[number], string>;
      const review = reviewOf(readyFor(definition, ids, true), new Map(), outputs);
      expect(review.code).toBe('dataset_not_verified');
      expect(review.replica?.filters).toBeNull();
      expect(review.replica?.series).toBeNull();
      expect(outcome.backtests.every((item) => item.trade_cents === null)).toBe(true);
      expect(REFREEZE_CODES).toContain(review.code);
    });
  },
);

// --- Cómo sale la revisión, con resultados escritos a mano ---

const FIXTURE = JSON.parse(
  readFileSync(
    new URL('../../../packages/contracts/test/fixtures/backtest-contracts.json', import.meta.url),
    'utf8',
  ),
) as { result: BacktestResult };

const DAY_MS = 86_400_000;
const FROM = Date.parse('2026-08-03T00:00:00.000Z');

/** Una validación de 60 días con horario y 60 operaciones que gana, en tres tramos que ganan. */
function winningDaily(): NonNullable<ReplicaBacktestOutput['daily']> {
  const third = 20 * DAY_MS;
  return {
    daily_cents: Array.from({ length: 60 }, (_, day) => (day % 3 === 0 ? 40 : 100)),
    schedule_days: 60,
    trades: 60,
    subwindows: [
      { from_ms: FROM, to_ms: FROM + third, net_result_cents: 1600 },
      { from_ms: FROM + third, to_ms: FROM + 2 * third, net_result_cents: 1600 },
      { from_ms: FROM + 2 * third, to_ms: FROM + 3 * third, net_result_cents: 1600 },
    ],
  };
}

/** Los backtests de la réplica de una congelación, todos `completed`, con su resultado neto. */
function handOutputs(
  ready: ReviewReady,
  net: Partial<Record<(typeof REVIEW_BACKTEST_KEYS)[number], number>> = {},
  daily = winningDaily(),
): Map<string, ReplicaBacktestOutput> {
  const outputs = new Map<string, ReplicaBacktestOutput>();
  for (const key of REVIEW_BACKTEST_KEYS) {
    const id = ready.freeze.backtests[key];
    if (outputs.has(id)) {
      continue;
    }
    const base = structuredClone(FIXTURE.result);
    const cents = net[key] ?? 4800;
    const metrics = must(base.metrics);
    // Una ganancia y una pérdida de 5 USD, que suman el resultado neto, en % de 1000 USD.
    const win = cents + 500;
    const result = backtestResultSchema.parse({
      ...base,
      backtest_id: id,
      environment: { ...base.environment, runner: 'api' },
      metrics: {
        ...metrics,
        net_result_cents: cents,
        net_result_percent: (cents / 1000).toFixed(6),
        wins: { count: 1, sum_cents: win, mean_cents: win, median_cents: win, largest_cents: win },
      },
    });
    // Los días del entrenamiento y de la validación, y las operaciones de la validación, que guarda
    // la réplica para la prueba fuera de muestra (PR 5b).
    outputs.set(id, {
      result,
      decidable_ms: 86_400_000,
      daily: key === 'validation' || key === 'train' ? daily : null,
      trade_cents:
        key === 'validation'
          ? Array.from({ length: must(result.metrics).trade_count }, () => 80)
          : null,
    });
  }
  return outputs;
}

const repetitionsOf = (
  outputs: ReadonlyMap<string, ReplicaBacktestOutput>,
  ready: ReviewReady,
): Map<string, ReviewRepetition> =>
  new Map(
    [...outputs].map(([id, output]) => [
      id,
      {
        logicalSha256: deriveBacktestResultLogicalSha256(output.result),
        parity:
          id === ready.freeze.backtests.train || id === ready.freeze.backtests.validation
            ? 'match'
            : 'not_compared',
      },
    ]),
  );

describe('cómo sale la revisión con lo que da la réplica (ADR-0025 §4 y §6)', () => {
  const ready = readyOf(inputOf('r100-d-55'));

  it('pasa con los mismos hashes, la paridad en match y los filtros de la candidata', () => {
    const outputs = handOutputs(ready);
    const review = reviewOf(ready, repetitionsOf(outputs, ready), outputs);
    expect(review.code).toBeNull();
    expect(review.outcome).toBe('passed');
    expect(review.replica?.filters?.failed).toEqual([]);
    expect(review.replica?.filters?.sample).toEqual({ schedule_days: 60, trades: 60 });
    expect(review.replica?.backtests.map((item) => item.key)).toEqual([...REVIEW_BACKTEST_KEYS]);
    // Su identidad es el SHA-256 de su JCS, y el mismo resultado se guarda una vez.
    expect(deriveReplicaId(must(review.replica))).toBe(
      `sha256:${sha256Hex(canonicalJson(review.replica as never))}`,
    );
    expect(new Set(review.results.map((item) => item.sha256)).size).toBe(review.results.length);
  });

  it('en una confirmada, deflacta con N de la unión y la mayor varianza de tres (ADR-0033 §5)', () => {
    const confirmed = readyOf(inputOf('confirmada-d-27', confirmedVectors));
    const outputs = handOutputs(confirmed);
    const filters = reviewOf(confirmed, repetitionsOf(outputs, confirmed), outputs).replica
      ?.filters;
    const pre = confirmed.preRegistration;
    // La de la familia en velas, que es mayor que la de la unión y la de ticks.
    const candles = must(pre.confirmation).candles.validation.statistics;
    expect(filters?.deflated_sharpe.n).toBe(pre.family.validation.n);
    expect(filters?.deflated_sharpe.variance).toBe(fixed6(must(familyVariance(candles))));
    expect(must(familyVariance(candles))).toBeGreaterThan(
      must(familyVariance(pre.family.validation.statistics)),
    );
  });

  it('las vecinas las afirma el VPS: sin ellas positivas, la revisión pasa igual', () => {
    const changed: ReviewReady = {
      ...ready,
      freeze: {
        ...ready.freeze,
        neighbors: ready.freeze.neighbors.map((item) => ({
          ...item,
          validation_net_result_cents: -1,
        })),
      },
    };
    const outputs = handOutputs(changed);
    const review = reviewOf(changed, repetitionsOf(outputs, changed), outputs);
    expect(review.outcome).toBe('passed');
    expect(review.replica?.filters?.failed).toEqual(['neighbors']);
  });

  it('cada filtro de la candidata que no pasa con la réplica es filters_mismatch, en su borde', () => {
    const cases: [string, Map<string, ReplicaBacktestOutput>][] = [
      ['costs_and_latency', handOutputs(ready, { 'cost_scale_1.5': 0 })],
      ['costs_and_latency', handOutputs(ready, { latency_2000: -1 })],
      ['min_sample', handOutputs(ready, {}, { ...winningDaily(), trades: 29 })],
      ['min_sample', handOutputs(ready, {}, { ...winningDaily(), schedule_days: 29 })],
      [
        'subwindows',
        handOutputs(
          ready,
          {},
          {
            ...winningDaily(),
            subwindows:
              winningDaily().subwindows?.map((item, index) => ({
                ...item,
                net_result_cents: index === 0 ? 1 : 0,
              })) ?? null,
          },
        ),
      ],
      [
        'deflated_sharpe',
        handOutputs(
          ready,
          {},
          {
            ...winningDaily(),
            daily_cents: Array.from({ length: 60 }, (_, day) => (day % 2 === 0 ? 100 : -99)),
          },
        ),
      ],
    ];
    for (const [name, outputs] of cases) {
      const review = reviewOf(ready, repetitionsOf(outputs, ready), outputs);
      expect({ code: review.code, failed: review.replica?.filters?.failed }).toEqual({
        code: 'filters_mismatch',
        failed: [name],
      });
    }
    // En el borde: 30 operaciones, 30 días con horario y 1 centavo en dos tramos.
    const edge = handOutputs(
      ready,
      { 'cost_scale_1.5': 1, latency_2000: 1 },
      {
        ...winningDaily(),
        trades: 30,
        schedule_days: 30,
        subwindows:
          winningDaily().subwindows?.map((item, index) => ({
            ...item,
            net_result_cents: index === 0 ? 0 : 1,
          })) ?? null,
      },
    );
    expect(reviewOf(ready, repetitionsOf(edge, ready), edge).outcome).toBe('passed');
  });

  it('el orden: un backtest fallido antes que los hashes, los hashes antes que la paridad y la paridad antes que los filtros', () => {
    const outputs = handOutputs(ready, { 'cost_scale_1.5': -5 });
    const repetitions = repetitionsOf(outputs, ready);
    const train = ready.freeze.backtests.train;
    const validation = ready.freeze.backtests.validation;
    repetitions.set(validation, {
      ...must(repetitions.get(validation)),
      parity: 'mismatch',
    });
    expect(reviewOf(ready, repetitions, outputs).code).toBe('parity_not_matched');
    repetitions.set(train, { logicalSha256: 'b'.repeat(64), parity: 'match' });
    expect(reviewOf(ready, repetitions, outputs).code).toBe('hash_mismatch');
    const failed = new Map(outputs);
    const latency = ready.freeze.backtests.latency_0;
    const base = must(failed.get(latency));
    failed.set(latency, {
      daily: null,
      decidable_ms: null,
      trade_cents: null,
      result: backtestResultSchema.parse({
        ...base.result,
        status: 'failed',
        error_code: 'schedule_missing',
        metrics: null,
        assumptions: null,
        parts: [],
      }),
    });
    const review = reviewOf(ready, repetitions, failed);
    expect(review.code).toBe('schedule_missing');
    expect(review.replica?.filters).toBeNull();
    expect(resultJcs(base.result)).toBe(canonicalJson(base.result as never));
  });

  it('una réplica sin resultados deja cada repetición fallida con su código y sin resultado', () => {
    const review = failedReview(ready, new Map(), 'out_of_memory');
    expect(review.outcome).toBe('failed');
    expect(review.code).toBe('out_of_memory');
    expect(review.results).toEqual([]);
    expect(review.replica?.backtests.every((item) => item.error_code === 'out_of_memory')).toBe(
      true,
    );
    expect(review.replica?.backtests.every((item) => item.result_sha256 === null)).toBe(true);
  });
});

// --- Lo que lee el padre para lanzar la réplica (ADR-0024 §9; ADR-0025 §6) ---

const encoder = new TextEncoder();

/** Un `buoh-investigacion` en memoria, con cada documento por el SHA-256 de su JCS. */
function memoryObjects(documents: readonly unknown[], failing = false) {
  const objects = new Map<string, Uint8Array>();
  for (const document of documents) {
    const text = canonicalJson(document as never);
    objects.set(`permanente/${sha256Hex(text)}`, encoder.encode(text));
  }
  return {
    get: (key: string) => {
      if (failing) {
        return Promise.reject(new Error('sin respuesta'));
      }
      const bytes = objects.get(key);
      return bytes === undefined
        ? Promise.reject(new ObjectReadError('not_found', key))
        : Promise.resolve(bytes);
    },
    head: (key: string) => Promise.resolve(objects.get(key)?.byteLength ?? null),
  };
}

/** Los datasets publicados de la serie del ejemplo de los contratos, salvo los cambiados. */
function publishedOf(
  series: BacktestSpec['series'],
  change: (dataset: ResearchStoredDataset) => ResearchStoredDataset = (dataset) => dataset,
): ResearchStoredDataset[] {
  return series.flatMap((item, index) =>
    item.dataset_ids.map((id, position) =>
      change({
        dataset_id: id,
        sequence: item.sequence,
        log: index + 1,
        first_segment: position,
        last_segment: position,
        published_at_utc: '2026-11-30T00:00:00.000Z',
        verified: index !== 1,
        ticks: null,
        candles: null,
        manifest: {
          dataset_id: id,
          sequence: item.sequence,
          log_number: index + 1,
          first_segment: position,
          last_segment: position,
          manifest_key: `manifests/${id}/0190/${'a'.repeat(64)}.json`,
          manifest_document_sha256: 'a'.repeat(64),
          manifest_object_bytes_sha256: 'b'.repeat(64),
        },
      }),
    ),
  );
}

describe('lo que lee el padre para la réplica (ADR-0024 §9; ADR-0025 §6)', () => {
  const SPEC = (
    JSON.parse(
      readFileSync(
        new URL(
          '../../../packages/contracts/test/fixtures/backtest-contracts.json',
          import.meta.url,
        ),
        'utf8',
      ),
    ) as { spec: BacktestSpec }
  ).spec;
  const definition = definitionWith();
  const versionId = `sha256:${sha256Hex(canonicalJson(definition))}`;
  const validation: BacktestSpec = { ...SPEC, strategy_version_id: versionId };
  const specs: Record<(typeof REVIEW_BACKTEST_KEYS)[number], BacktestSpec> = {
    train: { ...validation, window_from_utc: '2026-11-01T12:00:00.000Z' },
    validation,
    'cost_scale_1.5': { ...validation, execution: { latency_ms: 1000, cost_scale: '1.5' } },
    cost_scale_2: { ...validation, execution: { latency_ms: 1000, cost_scale: '2' } },
    // La latencia de la búsqueda es 1000 ms: latency_0 es otra repetición, y no hay la de 1000.
    latency_0: { ...validation, execution: { latency_ms: 0, cost_scale: '1' } },
    latency_2000: { ...validation, execution: { latency_ms: 2000, cost_scale: '1' } },
  };
  const id = (spec: BacktestSpec) => `sha256:${sha256Hex(canonicalJson(spec))}`;
  const ids = Object.fromEntries(
    REVIEW_BACKTEST_KEYS.map((key) => [key, id(specs[key])]),
  ) as Record<(typeof REVIEW_BACKTEST_KEYS)[number], string>;
  const ready = readyFor(definition, ids, false);
  const all = Object.values(specs);

  it('agrupa los BacktestSpec por su serie, con sus datasets en su orden y su verificación', async () => {
    const asked: (readonly string[])[] = [];
    const preparation = await prepareReplica(ready, {
      objects: memoryObjects(all),
      datasets: (datasetIds) => {
        asked.push(datasetIds);
        return Promise.resolve(publishedOf(SPEC.series));
      },
    });
    // Pide solo los datasets de la serie, una vez cada uno.
    expect(asked).toEqual([SPEC.series.flatMap((item) => item.dataset_ids)]);
    expect(preparation.kind).toBe('job');
    if (preparation.kind !== 'job') {
      return;
    }
    expect(preparation.order).toEqual(REVIEW_BACKTEST_KEYS.map((key) => ids[key]));
    expect(preparation.job.groups).toHaveLength(1);
    const group = must(preparation.job.groups[0]);
    expect(group.datasets.map((item) => [item.dataset_id, item.sequence, item.verified])).toEqual(
      SPEC.series.flatMap((item, index) =>
        item.dataset_ids.map((datasetId) => [datasetId, item.sequence, index !== 1]),
      ),
    );
    expect(group.backtests.map((item) => item.definition)).toEqual(all.map(() => definition));
    // Solo la validación devuelve sus operaciones (PR 5b).
    expect(group.backtests.map((item) => item.trades)).toEqual(
      REVIEW_BACKTEST_KEYS.map((key) => key === 'validation'),
    );
    expect(replicaJobSchema.safeParse(overIpc(preparation.job)).success).toBe(true);
  });

  it('un BacktestSpec que falta o que es de otra versión es part_integrity_failed', async () => {
    const datasets = () => Promise.resolve(publishedOf(SPEC.series));
    const missing = all.filter((spec) => spec !== specs.cost_scale_2);
    expect(await prepareReplica(ready, { objects: memoryObjects(missing), datasets })).toEqual({
      kind: 'failed',
      code: 'part_integrity_failed',
    });
    const otherVersion = { ...specs.train, strategy_version_id: `sha256:${'0'.repeat(64)}` };
    const other = readyFor(definition, { ...ids, train: id(otherVersion) }, false);
    expect(
      await prepareReplica(other, {
        objects: memoryObjects([...all, otherVersion]),
        datasets,
      }),
    ).toEqual({ kind: 'failed', code: 'part_integrity_failed' });
  });

  it('un dataset que ya no está publicado, o lo está en otra secuencia, es data_unavailable', async () => {
    const objects = memoryObjects(all);
    const gone = SPEC.series[1]?.dataset_ids[0];
    const without = publishedOf(SPEC.series).filter((item) => item.dataset_id !== gone);
    expect(
      await prepareReplica(ready, { objects, datasets: () => Promise.resolve(without) }),
    ).toEqual({ kind: 'failed', code: 'data_unavailable' });
    const moved = publishedOf(SPEC.series, (item) =>
      item.dataset_id === gone ? { ...item, sequence: 'lotes_horarios' } : item,
    );
    expect(
      await prepareReplica(ready, { objects, datasets: () => Promise.resolve(moved) }),
    ).toEqual({
      kind: 'failed',
      code: 'data_unavailable',
    });
  });

  it('R2 sin responder sale como StorageUnavailableError, que la cola repite', async () => {
    await expect(
      prepareReplica(ready, {
        objects: memoryObjects(all, true),
        datasets: () => Promise.resolve(publishedOf(SPEC.series)),
      }),
    ).rejects.toBeInstanceOf(StorageUnavailableError);
  });
});

describe('los fallos del lector en el hijo (ADR-0025 §7, «Si falla»)', { timeout: 60_000 }, () => {
  it('solo un fallo del lector que no es de los datos es storage_unavailable; un objeto que falta es del backtest', async () => {
    const { datasets, series } = scenario();
    const definition = definitionWith();
    const job = replicaJobSchema.parse(
      overIpc({
        groups: [
          {
            datasets,
            backtests: [{ spec: specOf(definition, series), definition, trades: false }],
          },
        ],
      }),
    );
    const failing = { get: () => Promise.reject(new Error('sin respuesta')) };
    expect(await runReplica(job, failing)).toEqual({ kind: 'storage_unavailable' });
    const missing = {
      get: (key: string) => Promise.reject(new ObjectReadError('not_found', key)),
    };
    const outcome = await runReplica(job, missing);
    expect(outcome.kind).toBe('completed');
    if (outcome.kind === 'completed') {
      expect(outcome.backtests[0]?.result.error_code).toBe('part_integrity_failed');
    }
    const tooLarge = {
      get: (key: string) => Promise.reject(new ObjectReadError('too_large', key)),
    };
    const large = await runReplica(job, tooLarge);
    expect(large.kind === 'completed' ? large.backtests[0]?.result.error_code : large.kind).toBe(
      'part_too_large',
    );
    // Un error que no es del lector sale tal cual, y el hijo termina sin mensaje: aquí, el mismo
    // BacktestSpec dos veces en un recorrido.
    const [first] = job.groups;
    const twice = {
      groups: [{ ...must(first), backtests: [...must(first).backtests, ...must(first).backtests] }],
    };
    await expect(runReplica(twice, failing)).rejects.toBeInstanceOf(TypeError);
  });
});
