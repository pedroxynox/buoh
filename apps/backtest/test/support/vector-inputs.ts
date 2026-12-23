import type { StrategyDefinition } from '@buoh/contracts';
import type { HostInput } from '@buoh/strategy-sdk';

// Los registros de los vectores compartidos con el motor de investigación, con la forma de los
// vectores del anfitrión (`test-vectors/backtest/v1` y `test-vectors/evaluation-filters/v1`).

type Json = Record<string, unknown>;

export const HISTORY = { id: 'deriv_options-history-v1', sha256: 'ab'.repeat(32) };

function profileOf(definition: StrategyDefinition, label: string): { id: string; sha256: string } {
  if (label === 'declared') {
    return {
      id: definition.market.quality_profile_id,
      sha256: definition.market.quality_profile_sha256,
    };
  }
  if (label === 'history') {
    return HISTORY;
  }
  throw new Error(`Perfil desconocido: ${label}`);
}

/** Cada registro del vector, con la forma de `HostInput` (README de los vectores). */
export function toInput(definition: StrategyDefinition, raw: Json): HostInput {
  const field = (name: string): never => raw[name] as never;
  const symbol = definition.market.symbol;
  switch (raw['kind']) {
    case 'view_tick':
      return {
        afterUnrecorded: field('after_unrecorded'),
        instantMs: field('instant_ms'),
        kind: 'view_tick',
        origin: field('origin'),
        place: { logNumber: field('log'), observationId: field('id'), sequence: symbol },
        price: field('price'),
        profile: profileOf(definition, field('profile')),
        sourceTimeMs: field('source_time_ms'),
        symbol,
      };
    case 'history_tick':
      return {
        kind: 'history_tick',
        place: { logNumber: 1, observationId: field('id'), sequence: 'lotes_historia_r_100' },
        price: field('price'),
        profile: profileOf(definition, field('profile')),
        sourceTimeMs: field('source_time_ms'),
        symbol,
      };
    case 'health':
      return {
        health: {
          failure: null,
          openConditionTypes: field('open_condition_types'),
          pendingContinuity: field('pending_continuity'),
          serviceHealth: field('service_health'),
        },
        instantMs: field('instant_ms'),
        kind: 'health',
      };
    case 'session':
      return {
        date: field('date'),
        intervals: (field('intervals') as [number, number][]).map(([fromMs, toMs]) => ({
          fromMs,
          toMs,
        })),
        kind: 'session',
        receivedAtMs: field('received_ms'),
        symbol,
      };
    case 'offer':
      return { kind: 'offer', offers: field('offers'), receivedAtMs: field('received_ms'), symbol };
    case 'quote': {
      const contract = raw['contract'] as Json;
      return {
        amount: field('amount'),
        contract: {
          category: 'multiplier',
          contractType: contract['contract_type'] as never,
          multiplier: contract['multiplier'] as string,
        },
        kind: 'quote',
        place: { logNumber: 1, observationId: field('id'), sequence: 'lotes_cotizaciones' },
        receivedAtMs: field('received_ms'),
        stake: field('stake'),
        symbol,
      };
    }
    default:
      throw new Error(`Registro desconocido: ${String(raw['kind'])}`);
  }
}
