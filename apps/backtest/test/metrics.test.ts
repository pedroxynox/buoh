import type { BacktestPosition } from '@buoh/contracts';
import { describe, expect, it } from 'vitest';

import { divideHalfEven, fixed6, MetricsAccumulator, percentOfCapital } from '../src/metrics.js';

// Las cuentas de las métricas (ADR-0024 §10; contratos de dominio, «Backtest»), con cifras
// escritas a mano: los redondeos al par, las medias y las medianas de un número par, y la peor caída
// cuando hay más de una.

function position(result: number, overrides: Partial<BacktestPosition> = {}): BacktestPosition {
  return {
    close_decision_number: 1,
    contract: {
      contract_type: 'MULTUP',
      max_duration_ms: 60_000,
      multiplier: 100,
      stop_loss: null,
      take_profit: null,
    },
    costs: {
      applied: '0.365',
      basis: 'quote',
      kind: 'commission',
      quote: {
        log_number: 1,
        observation_id: '019b8b00-0000-7000-8000-000000000051',
        received_at_utc: '2026-01-05T00:00:00.000Z',
        sequence: 'lotes_cotizaciones',
      },
      quoted: '0.365',
    },
    entry: {
      place: {
        log_number: 1,
        observation_id: '019b8b00-0000-7000-8000-000000000001',
        sequence: 'R_100',
        source_time_utc: '2026-01-05T00:00:01.000Z',
      },
      price: '1000',
    },
    entry_decision_number: 0,
    estimated: false,
    exit: {
      cause: 'exit_rule',
      place: {
        log_number: 1,
        observation_id: '019b8b00-0000-7000-8000-000000000002',
        sequence: 'R_100',
        source_time_utc: '2026-01-05T00:00:02.000Z',
      },
      price: '1000',
    },
    liquidated_at_window_close: false,
    offer_basis: 'offer',
    position_number: 0,
    purchase_utc: '2026-01-05T00:00:01.000Z',
    result_cents: result,
    schema_version: '1.0.0',
    stake: '10',
    stale_quote: false,
    won: null,
    ...overrides,
  };
}

describe('las cuentas de las métricas', () => {
  it('redondea al par y escribe 6 decimales sin -0', () => {
    expect(divideHalfEven(5n, 2n)).toBe(2n);
    expect(divideHalfEven(7n, 2n)).toBe(4n);
    expect(divideHalfEven(-5n, 2n)).toBe(-2n);
    expect(divideHalfEven(-7n, 2n)).toBe(-4n);
    expect(divideHalfEven(2n, 3n)).toBe(1n);
    expect(fixed6(-1n)).toBe('-0.000001');
    expect(fixed6(0n)).toBe('0.000000');
    expect(percentOfCapital(-1)).toBe('-0.001000');
    expect(percentOfCapital(123_456)).toBe('123.456000');
  });

  it('las medias y las medianas de un número par, la mayor y las comisiones', () => {
    const metrics = new MetricsAccumulator(0, 6);
    for (const result of [1, 4, -1, -4]) {
      metrics.position(position(result), 0, 1);
    }
    metrics.event('tick', 0);
    metrics.event('tick', 86_400_000);
    metrics.event('other', 2 * 86_400_000);
    const out = metrics.finish(new Map([['tick_gap', 2]]));
    // 2,5 → 2 y −2,5 → −2, al par.
    expect(out.wins).toEqual({
      count: 2,
      largest_cents: 4,
      mean_cents: 2,
      median_cents: 2,
      sum_cents: 5,
    });
    expect(out.losses).toEqual({
      count: 2,
      largest_cents: -4,
      mean_cents: -2,
      median_cents: -2,
      sum_cents: -5,
    });
    // 4 × 0,365 USD = 1,46 USD: 146 centavos.
    expect(out.commissions_paid_cents).toBe(146);
    // 4 ms expuestos de 6, uno por posición: 66,666666… % al par.
    expect(out.exposure_percent).toBe('66.666667');
    expect(out.trades_per_day).toBe('2.000000');
    expect(out.sample).toEqual({
      days_with_data: 2,
      event_count: 3,
      used_candles: 0,
      used_ticks: 2,
    });
    expect(out.hit_rate_percent).toBe('50.000000');
    expect(out.dataset_incidents).toEqual([{ count: 2, incident_type: 'tick_gap' }]);
  });

  it('el pago medio cotizado de un sube/baja, redondeado al centavo, al par', () => {
    const metrics = new MetricsAccumulator(0, 1000);
    for (const quoted of ['18.505', '18.5']) {
      metrics.position(
        position(850, {
          contract: { contract_type: 'CALL', duration: { duration: 15, duration_unit: 'm' } },
          costs: { ...position(0).costs, applied: quoted, kind: 'payout', quoted },
          exit: { ...position(0).exit, cause: 'expiry' },
          won: true,
        }),
        0,
        1,
      );
    }
    const out = metrics.finish(new Map());
    // (18,505 + 18,5) / 2 = 18,5025 USD: 1850 centavos.
    expect(out.mean_quoted_payout_cents).toBe(1850);
    expect(out.commissions_paid_cents).toBe(0);
  });

  it('los empates de la exposición, la comisión y el pago medio van al par', () => {
    // 1 ms de 512: 195 312,5 millonésimas de %, que van a 195 312; 3 ms, 585 937,5, a 585 938.
    for (const [ms, expected] of [
      [1, '0.195312'],
      [3, '0.585938'],
    ] as const) {
      const metrics = new MetricsAccumulator(0, 512);
      metrics.position(position(-1), 0, ms);
      const out = metrics.finish(new Map());
      expect(out.exposure_percent).toBe(expected);
      // Una comisión de 0,365 USD son 36,5 centavos: 36.
      expect(out.commissions_paid_cents).toBe(36);
    }
    const metrics = new MetricsAccumulator(0, 1000);
    metrics.position(
      position(850, {
        contract: { contract_type: 'CALL', duration: { duration: 15, duration_unit: 'm' } },
        costs: { ...position(0).costs, applied: '18.505', kind: 'payout', quoted: '18.505' },
        exit: { ...position(0).exit, cause: 'expiry' },
        won: true,
      }),
      0,
      1,
    );
    // 18,505 USD son 1850,5 centavos: 1850.
    expect(metrics.finish(new Map()).mean_quoted_payout_cents).toBe(1850);
  });

  it('la peor caída de varias, con su máximo, su valle y sin recuperar', () => {
    const metrics = new MetricsAccumulator(0, 10);
    for (const [cents, at] of [
      [0, 0],
      [-10, 1],
      [5, 2],
      [5, 3],
      [-20, 4],
      [-20, 5],
      [0, 6],
    ] as const) {
      metrics.equity(cents, at);
    }
    // La primera caída, de 10, se recuperó en 1 ms; la segunda, de 25 desde el máximo de las 3 ms,
    // es la peor y no se recupera.
    expect(metrics.finish(new Map()).max_drawdown).toEqual({
      peak_utc: new Date(3).toISOString(),
      percent: '0.025000',
      recovery_ms: null,
      trough_utc: new Date(4).toISOString(),
    });
  });

  it('el tiempo detenida por causa, también con un cambio de causa y hasta el cierre', () => {
    const metrics = new MetricsAccumulator(0, 100);
    metrics.stop('data_stale', 10);
    metrics.stop('health_not_healthy', 15);
    metrics.resume(40);
    metrics.stop('data_stale', 90);
    expect(metrics.finish(new Map()).stopped_ms_by_cause).toEqual([
      { cause: 'data_stale', ms: 15 },
      { cause: 'health_not_healthy', ms: 25 },
    ]);
  });

  it('una fila agrupada cuenta sus decisiones omitidas, y sin número cuenta una (PR 7c de ADR-0026 §13)', () => {
    const metrics = new MetricsAccumulator(0, 100);
    metrics.omit('data_stale', 3);
    metrics.omit('data_stale');
    metrics.omit('market_closed', 2);
    expect(metrics.finish(new Map()).omitted_by_cause).toEqual([
      { cause: 'data_stale', count: 4 },
      { cause: 'market_closed', count: 2 },
    ]);
    for (const count of [0, -1, 1.5, Number.NaN]) {
      expect(() => {
        metrics.omit('data_stale', count);
      }).toThrow(RangeError);
    }
  });
});
