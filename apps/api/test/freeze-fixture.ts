import { readFileSync } from 'node:fs';

import {
  deriveStrategyRulesId,
  deriveStrategyVersionId,
  researchCandidateFreezeSchema,
  type ResearchCandidateFreeze,
  type StrategyDefinition,
} from '@buoh/contracts';

/**
 * Congelaciones válidas para las pruebas de la API (ADR-0025 §5), sobre las definiciones de
 * `test-vectors/strategy-definition/v1/valid.json`: la de R_100 en ticks y la del oro en ticks,
 * las dos de una candidata del motor. Sus huellas salen de `@buoh/contracts`, que prueba
 * `packages/contracts/test/evaluation.test.ts` con valores calculados fuera del paquete; los
 * vectores de la congelación (`test-vectors/evaluation-freeze/v1`) traen las suyas escritas.
 */
const VALID = JSON.parse(
  readFileSync(
    new URL('../../../test-vectors/strategy-definition/v1/valid.json', import.meta.url),
    'utf8',
  ),
) as readonly { name: string; definition: StrategyDefinition; version_id: string }[];

export function vectorDefinition(name: string): StrategyDefinition {
  const found = VALID.find((item) => item.name === name);
  if (found === undefined) {
    throw new TypeError(`Falta la definición ${name}.`);
  }
  return structuredClone(found.definition);
}

export const R100_DEFINITION = vectorDefinition('multup-r100-ticks');
export const GOLD_DEFINITION = vectorDefinition('put-oro-ticks-5-minutos');

const hash = (digit: string) => `sha256:${digit.repeat(64)}`;

/**
 * Una congelación de `definition`, con sus huellas, seis repeticiones distintas, tres vecinas con
 * dos positivas, la PBO del ejemplo de los contratos y sus controles, todos sin aprobar.
 */
export function freezeOf(
  definition: StrategyDefinition,
  overrides: Partial<ResearchCandidateFreeze> = {},
): ResearchCandidateFreeze {
  const gold = definition.market.symbol === 'frxXAUUSD';
  return researchCandidateFreezeSchema.parse({
    schema_version: '1.0.0',
    search_id: definition.origin.search_id,
    candidate_number: definition.origin.candidate_number,
    definition,
    strategy_version_id: deriveStrategyVersionId(definition),
    rules_id: deriveStrategyRulesId(definition),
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
    pbo: '0.312500',
    controls: gold
      ? [
          { role: 'shuffled', result: 'not_approved' },
          { role: 'r_100', result: 'not_approved' },
        ]
      : [{ role: 'shuffled', result: 'not_approved' }],
    recent_controls: { considered: 20, approved: 0 },
    mechanism: 'not_identified',
    demonstration: false,
    ...overrides,
  });
}
