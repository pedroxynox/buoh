import { readFileSync } from 'node:fs';

import {
  canonicalJson,
  deriveStrategyVersionId,
  EVALUATION_OUTCOMES,
  type StrategyDefinition,
} from '@buoh/contracts';
import { describe, expect, it } from 'vitest';

import {
  decisionRejection,
  shadowDefinitionOf,
  type DecisionContext,
} from '../src/strategies/decision.js';

// Lo que decide la aprobación o el rechazo de una versión (ADR-0025 §11; ADR-0022 §10; PR 7 de
// ADR-0025 §15), sin PostgreSQL: el motivo de cada rechazo, en su orden, y la versión de shadow que
// crea una aprobación, contra el vector de StrategyDefinition que la promueve, con su identificador
// calculado fuera de packages/contracts. Lo que escribe en la base está en
// integration/reviews.test.ts.

interface ValidCase {
  readonly name: string;
  readonly definition: StrategyDefinition;
  readonly version_id: string;
}

const VALID = JSON.parse(
  readFileSync(
    new URL('../../../test-vectors/strategy-definition/v1/valid.json', import.meta.url),
    'utf8',
  ),
) as readonly ValidCase[];

function vector(name: string): ValidCase {
  const found = VALID.find((item) => item.name === name);
  if (found === undefined) {
    throw new TypeError(`Falta el vector ${name}.`);
  }
  return found;
}

const FROZEN = vector('multup-r100-ticks');
const PROMOTED = vector('multup-r100-shadow');

/** Una versión congelada en `reviewed`, sin decidir, con su informe `passed`. */
const PENDING: DecisionContext = {
  mode: 'disabled',
  state: 'reviewed',
  promoted: false,
  outcome: 'passed',
  openShadow: 0,
};

describe('el motivo de una decisión que no se aplica (ADR-0025 §11)', () => {
  it('una versión en reviewed con su informe se rechaza siempre, y se aprueba si pasó o es de demostración', () => {
    for (const outcome of EVALUATION_OUTCOMES) {
      const context = { ...PENDING, outcome };
      expect(decisionRejection(context, 'reject'), outcome).toBeNull();
      expect(decisionRejection(context, 'approve'), outcome).toBe(
        outcome === 'passed' || outcome === 'demonstration' ? null : 'not_promotable',
      );
    }
  });

  it('una versión de shadow, una retirada o una congelada ya promovida ya están decididas', () => {
    for (const context of [
      { ...PENDING, mode: 'shadow' as const, state: 'active' },
      { ...PENDING, state: 'retired' },
      { ...PENDING, promoted: true },
      // Retirada en su revisión técnica: sin informe, pero ya en su último estado.
      { ...PENDING, state: 'retired', outcome: null },
    ]) {
      expect(decisionRejection(context, 'approve')).toBe('already_decided');
      expect(decisionRejection(context, 'reject')).toBe('already_decided');
    }
  });

  it('sin su informe, en draft o en reviewed, la decisión lo espera', () => {
    for (const state of ['draft', 'reviewed']) {
      const context = { ...PENDING, state, outcome: null };
      expect(decisionRejection(context, 'approve')).toBe('evidence_pending');
      expect(decisionRejection(context, 'reject')).toBe('evidence_pending');
    }
  });

  it('con 10 versiones de shadow sin retirar no aprueba otra, pero sí rechaza', () => {
    expect(decisionRejection({ ...PENDING, openShadow: 9 }, 'approve')).toBeNull();
    expect(decisionRejection({ ...PENDING, openShadow: 10 }, 'approve')).toBe('shadow_limit');
    expect(decisionRejection({ ...PENDING, openShadow: 10 }, 'reject')).toBeNull();
    // El criterio va antes que el tope: una que no lo superó no es promovible, con o sin sitio.
    expect(decisionRejection({ ...PENDING, outcome: 'failed', openShadow: 10 }, 'approve')).toBe(
      'not_promotable',
    );
  });
});

describe('la versión de shadow de una aprobación (ADR-0022 §10)', () => {
  it('es la congelada con execution_mode shadow y la referencia a ella y a su evaluación', () => {
    const evaluationId = PROMOTED.definition.promoted_from?.evaluation_id;
    if (evaluationId === undefined) {
      throw new TypeError('El vector de shadow nombra su evaluación.');
    }
    const shadow = shadowDefinitionOf(FROZEN.definition, FROZEN.version_id, evaluationId);
    expect(shadow).toEqual(PROMOTED.definition);
    expect(deriveStrategyVersionId(shadow)).toBe(PROMOTED.version_id);
    expect(canonicalJson(shadow)).toBe(canonicalJson(PROMOTED.definition));
  });

  it('no promueve una definición que no puede ir a shadow', () => {
    const candles = vector('multdown-bitcoin-velas');
    expect(() =>
      shadowDefinitionOf(
        candles.definition,
        candles.version_id,
        '01934f3a-7b2c-7d4e-9a11-112233445566',
      ),
    ).toThrow();
  });
});
