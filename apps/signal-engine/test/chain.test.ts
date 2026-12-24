import {
  deriveShadowRowSha256,
  shadowDecisionSchema,
  shadowInputSchema,
  signalEventSchema,
} from '@buoh/contracts';
import { describe, expect, it } from 'vitest';

import { A, definition, engineWith, Log, ticks } from './support/engine.js';

// La cadena de cada versión (ADR-0026 §6): las entradas y las decisiones comparten numeración, cada
// fila con su hash y el de la anterior, y cada `entrar` da su señal.

describe('la cadena de una versión (ADR-0026 §6)', () => {
  it('numera, encadena y valida cada fila, y cada entrar da una señal emitida', () => {
    const { feeder, id, written } = engineWith(definition(), { segmentEvents: 40 });
    const log = new Log('019b76da-a800-7000-8000-0', 'R_100');
    ticks(log, A, 1, 400);
    feeder.feed(log.events);
    const rows = written.of(id);
    expect(rows.length).toBeGreaterThan(10);
    rows.forEach((row, index) => {
      expect(row.chain_number).toBe(index);
      expect(row.previous_row_sha256).toBe(index === 0 ? null : rows[index - 1]?.row_sha256);
      expect(deriveShadowRowSha256(row)).toBe(row.row_sha256);
      const schema = 'input' in row ? shadowInputSchema : shadowDecisionSchema;
      expect(schema.safeParse(row).success).toBe(true);
    });
    expect(rows[0]).toMatchObject({ chain_number: 0, input: 'activation' });
    const entries = written.decisions(id).filter((row) => row.decision === 'entrar');
    expect(entries.length).toBeGreaterThanOrEqual(5);
    const emitted = written.signals.filter((signal) => signal.emission === 'emitted');
    expect(emitted).toHaveLength(entries.length);
    for (const signal of written.signals) {
      expect(signalEventSchema.safeParse(signal).success).toBe(true);
    }
    emitted.forEach((signal, index) => {
      const entry = entries[index];
      expect(signal.decision).toEqual({
        chain_number: entry?.chain_number,
        row_sha256: entry?.row_sha256,
      });
      expect(signal.tick).toEqual(entry?.place);
      expect(signal.execution_mode).toBe('shadow');
    });
  });

  it('el mismo log da las mismas filas y las mismas señales', () => {
    const run = () => {
      const { feeder, written } = engineWith(definition(), { segmentEvents: 25 });
      const log = new Log('019b76da-a800-7000-8000-0', 'R_100');
      ticks(log, A, 1, 90);
      feeder.feed(log.events);
      return written;
    };
    const first = run();
    const second = run();
    expect(second.rows.map((row) => row.row_sha256)).toEqual(
      first.rows.map((row) => row.row_sha256),
    );
    expect(second.signals.map((signal) => signal.signal_id)).toEqual(
      first.signals.map((signal) => signal.signal_id),
    );
  });

  it('sin la condición no hay señal: la prueba de falsos positivos (F2-SIGNAL-001)', () => {
    const never = definition({
      entry: {
        groups: [[{ left: 0, operator: 'gt', right: { kind: 'constant', value: '1000000' } }]],
        hours_utc: null,
        weekdays_utc: null,
      },
    });
    const { feeder, id, written } = engineWith(never);
    const log = new Log('019b76da-a800-7000-8000-0', 'R_100');
    ticks(log, A, 1, 120);
    feeder.feed(log.events);
    expect(written.signals).toEqual([]);
    expect(written.decisions(id).some((row) => row.decision === 'entrar')).toBe(false);
  });
});
