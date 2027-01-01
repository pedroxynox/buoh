import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  BACKTEST_VERSIONS,
  deriveStrategyVersionId,
  type BacktestSpec,
  type StrategyDefinition,
} from '@buoh/contracts';

import type { SeriesDataset } from '../../src/index.js';
import { A, at, liveProfile, Log, MemoryReader, publishLive, T0 } from './datasets.js';
import {
  catalogFrame,
  offerFrame,
  publishRecords,
  quoteFrame,
  rejectionFrame,
  sessionFrame,
} from './records.js';

// Una serie sintética de R_100 con sus horarios y sus cotizaciones, y una estrategia que opera en
// ella: la de las pruebas del backtest y del encargo de la repetición.

export const PROFILE = liveProfile('synthetic-backtest-3.0.0', 'R_100');
export const DAY = '2026-01-01';

const vectorRoot = resolve(import.meta.dirname, '../../../../test-vectors/strategy-evaluator/v1');
/** El valor, que la prueba sabe que existe. */
export function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) {
    throw new TypeError('Falta un valor.');
  }
  return value;
}

const baseDefinition = must(
  (
    JSON.parse(readFileSync(resolve(vectorRoot, 'evaluator.json'), 'utf8')) as {
      definition: StrategyDefinition;
    }[]
  )[0]?.definition,
);

export function definitionWith(
  overrides: Partial<StrategyDefinition['market']> = {},
): StrategyDefinition {
  return {
    ...baseDefinition,
    market: {
      ...baseDefinition.market,
      quality_profile_id: 'synthetic-backtest-3.0.0',
      quality_profile_sha256: PROFILE.quality_profile_sha256,
      ...overrides,
    },
  };
}

/** Ticks de R_100 cada segundo, de `from` a `to`, que suben dos y bajan uno. */
export function ticks(log: Log, conn: string, from: number, to: number): Log {
  for (let second = from; second <= to; second += 1) {
    const step = second % 3 === 2 ? -1 : 1;
    log.tick(conn, second, (1000 + second / 3 + step / 10).toFixed(3));
  }
  return log;
}

export interface Scenario {
  readonly reader: MemoryReader;
  readonly datasets: SeriesDataset[];
  readonly series: BacktestSpec['series'];
}

/** Una serie de R_100 de 10 minutos en dos datasets del log 1, con sus horarios y cotizaciones. */
export function scenario(
  options: {
    readonly mutate?: (log: Log) => void;
    /**
     * Los horarios con el perfil v1 o el v2 y, con `catalog`, el catálogo de los lotes con un
     * `pip_size` con exponente (precisión del PR del catálogo de los horarios en ADR-0012 §7).
     */
    readonly schedules?: { readonly catalog?: boolean; readonly profile_version?: 'v1' | 'v2' };
    /** La comisión de la cotización, con el lexema que mandaría Deriv, como `0.40`. */
    readonly commission?: string;
  } = {},
): Scenario {
  const reader = new MemoryReader();
  const log = new Log('019b76da-a800-7000-8000-0', 'R_100');
  log.opened(A, null, at(0, 500));
  ticks(log, A, 1, 300);
  const first = log.events.length;
  ticks(log, A, 301, 600);
  options.mutate?.(log);
  const live = [
    publishLive(reader, [log.events.slice(0, first)], { log_number: 1, first_segment: 0 }, PROFILE),
    publishLive(reader, [log.events.slice(first)], { log_number: 1, first_segment: 1 }, PROFILE),
  ];
  const schedules = publishRecords(reader, {
    segments: [
      [
        sessionFrame(DAY, 'R_100', T0 - 3600),
        ...(options.schedules?.catalog === true ? [catalogFrame(T0 - 3600)] : []),
        offerFrame('R_100', T0 - 3600),
      ],
    ],
    sequence: 'lotes_horarios',
    symbols: ['R_100'],
    ...(options.schedules?.profile_version === undefined
      ? {}
      : { profile_version: options.schedules.profile_version }),
  });
  const quotes = publishRecords(reader, {
    segments: [
      [
        quoteFrame({
          commission: options.commission ?? '0.36',
          receivedSecond: T0 - 1800,
          symbol: 'R_100',
        }),
        rejectionFrame({ multiplier: 400, receivedSecond: T0 - 1700, symbol: 'R_100' }),
      ],
    ],
    sequence: 'lotes_cotizaciones',
  });
  const datasets = [...live, quotes, schedules];
  return {
    datasets,
    reader,
    series: [
      { dataset_ids: live.map((item) => item.dataset_id), sequence: 'R_100' },
      { dataset_ids: [quotes.dataset_id], sequence: 'lotes_cotizaciones' },
      { dataset_ids: [schedules.dataset_id], sequence: 'lotes_horarios' },
    ],
  };
}

export function specOf(
  definition: StrategyDefinition,
  series: BacktestSpec['series'],
  overrides: Partial<BacktestSpec> = {},
): BacktestSpec {
  return {
    execution: { cost_scale: '1', latency_ms: 1000 },
    indicators_from_utc: at(0),
    schema_version: '1.0.0',
    series,
    strategy_version_id: deriveStrategyVersionId(definition),
    versions: { ...BACKTEST_VERSIONS },
    window_from_utc: at(60),
    window_to_utc: at(500),
    ...overrides,
  };
}
