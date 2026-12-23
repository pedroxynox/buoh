import { describe, expect, it } from 'vitest';

import { warmupMs } from '../src/research/freezes.js';
import { weekStartOf } from '../src/research/service.js';
import { GOLD_DEFINITION, R100_DEFINITION } from './freeze-fixture.js';
import { useDeterminismGuards } from './support.js';

// Lo que los vectores de la congelación no recorren entero (test-vectors/evaluation-freeze/v1): la
// semana UTC del tope de 20 congelaciones (ADR-0023 §5) y el arranque mínimo con cada temporalidad
// (ADR-0024 §7), con valores escritos a mano.
useDeterminismGuards();

describe('la semana UTC del tope de las congelaciones (ADR-0023 §5)', () => {
  it('empieza el lunes a las 00:00 UTC, también en su primer y su último milisegundo', () => {
    // El 2026-12-21 es lunes; el 2027-01-01, viernes; el 1970-01-01, jueves.
    expect(weekStartOf(Date.parse('2026-12-21T00:00:00.000Z'))).toBe('2026-12-21T00:00:00.000Z');
    expect(weekStartOf(Date.parse('2026-12-27T23:59:59.999Z'))).toBe('2026-12-21T00:00:00.000Z');
    expect(weekStartOf(Date.parse('2026-12-28T00:00:00.000Z'))).toBe('2026-12-28T00:00:00.000Z');
    expect(weekStartOf(Date.parse('2027-01-01T12:00:00.000Z'))).toBe('2026-12-28T00:00:00.000Z');
    expect(weekStartOf(0)).toBe('1969-12-29T00:00:00.000Z');
  });
});

describe('el arranque mínimo de una estrategia (ADR-0024 §7)', () => {
  it('son 3 · (n + 1) intervalos de su temporalidad, con tick en 2 s y n = 1 sin parámetros', () => {
    // EMA de 21, EMA de 9 y RSI de 14 en velas de 1 minuto: 3 · 22 · 60 s.
    expect(warmupMs(R100_DEFINITION)).toBe(3_960_000);
    // La hora UTC, sin n, y un z-score de 20 en velas de 5 minutos: 3 · 21 · 300 s.
    expect(warmupMs(GOLD_DEFINITION)).toBe(18_900_000);
    const ticks = {
      ...R100_DEFINITION,
      market: { ...R100_DEFINITION.market, timeframe: 'tick' as const },
    };
    expect(warmupMs(ticks)).toBe(3 * 22 * 2000);
    const hourOnly = {
      ...GOLD_DEFINITION,
      indicators: [{ indicator: 'hour_utc' as const }],
      market: { ...GOLD_DEFINITION.market, timeframe: '60m' as const },
    };
    expect(warmupMs(hourOnly)).toBe(3 * 2 * 3_600_000);
  });
});
