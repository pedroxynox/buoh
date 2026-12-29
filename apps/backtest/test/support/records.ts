import { canonicalJson, type JsonValue, type SourceEvent } from '@buoh/contracts';
import { buildBatchDatasetPublication } from '@buoh/domain';

import type { SeriesDataset } from '../../src/index.js';
import {
  batchFrame,
  batchSchema,
  gzipEncoder,
  locations,
  publicationId,
  store,
  type MemoryReader,
} from './datasets.js';

/**
 * Los registros de los lotes sintéticos (reglas 4.0.0, PR 4 de ADR-0021): horarios
 * (`trading_times`), contratos (`contracts_for`) y cotizaciones y rechazos (`proposal`), en frames
 * como los de Deriv, publicados como en producción. Ningún importe es de Deriv.
 */

/** Un frame de `trading_times` de un día, con un horario de `open` a `close` (HH:MM:SS). */
export function sessionFrame(
  day: string,
  symbol: string,
  receivedSecond: number,
  open = '00:00:00',
  close = '23:59:59',
): SourceEvent {
  const text = `{"echo_req":{"req_id":1,"trading_times":"${day}"},"msg_type":"trading_times","req_id":1,"trading_times":{"markets":[{"name":"x","submarkets":[{"name":"x","symbols":[{"name":"x","times":{"close":["${close}"],"open":["${open}"]},"underlying_symbol":"${symbol}"}]}]}]}}`;
  return batchFrame(text, receivedSecond);
}

const entry = (
  symbol: string,
  contract_type: string,
  contract_category: string,
  expiry_type: string,
  min: string,
  max: string,
) => ({
  barrier: expiry_type === 'no_expiry' ? undefined : '+0.00',
  barriers: expiry_type === 'no_expiry' ? 0 : 1,
  contract_category,
  contract_type,
  expiry_type,
  market: 'synthetic_index',
  max_contract_duration: max,
  min_contract_duration: min,
  sentiment: 'up',
  submarket: 'random_index',
  underlying_symbol: symbol,
  ...(contract_category === 'multiplier' ? { multiplier_range: [40, 100] } : {}),
});

/** Un frame de `contracts_for` con los multiplicadores y los sube/baja de 15 s a 1 día. */
export function offerFrame(symbol: string, receivedSecond: number): SourceEvent {
  const available = [
    entry(symbol, 'CALL', 'callput', 'intraday', '15s', '1d'),
    entry(symbol, 'MULTDOWN', 'multiplier', 'no_expiry', '0', '0'),
    entry(symbol, 'MULTUP', 'multiplier', 'no_expiry', '0', '0'),
    entry(symbol, 'PUT', 'callput', 'intraday', '15s', '1d'),
  ];
  const text = JSON.stringify({
    contracts_for: { available, hit_count: available.length },
    echo_req: { contracts_for: symbol, req_id: 2 },
    msg_type: 'contracts_for',
    req_id: 2,
  });
  return batchFrame(text, receivedSecond);
}

/** Un frame de `proposal` de un multiplicador de 10 USD, con su comisión. */
export function quoteFrame(input: {
  readonly symbol: string;
  readonly contractType?: 'MULTUP' | 'MULTDOWN';
  readonly multiplier?: number;
  readonly commission: string;
  readonly receivedSecond: number;
}): SourceEvent {
  const request = {
    amount: 10,
    basis: 'stake',
    contract_type: input.contractType ?? 'MULTUP',
    currency: 'USD',
    multiplier: input.multiplier ?? 100,
    proposal: 1,
    req_id: 4,
    underlying_symbol: input.symbol,
  };
  const spot = String(input.receivedSecond);
  const text = `{"echo_req":${JSON.stringify(request)},"msg_type":"proposal","proposal":{"ask_price":10.00,"commission":${input.commission},"date_start":${spot},"id":"x","longcode":"x","multiplier":${String(request.multiplier)},"payout":0,"spot":100.25,"spot_time":${spot}},"req_id":4}`;
  return batchFrame(text, input.receivedSecond);
}

/** El rechazo de `proposal` a un multiplicador (`ContractBuyValidationError` en `multiplier`). */
export function rejectionFrame(input: {
  readonly symbol: string;
  readonly multiplier?: number;
  readonly receivedSecond: number;
}): SourceEvent {
  const request = {
    amount: 10,
    basis: 'stake',
    contract_type: 'MULTUP',
    currency: 'USD',
    multiplier: input.multiplier ?? 100,
    proposal: 1,
    req_id: 4,
    underlying_symbol: input.symbol,
  };
  const text = JSON.stringify({
    echo_req: request,
    error: {
      code: 'ContractBuyValidationError',
      details: { field: 'multiplier' },
      message: 'synthetic',
    },
    msg_type: 'proposal',
    req_id: 4,
  });
  return batchFrame(text, input.receivedSecond);
}

/**
 * El catálogo de los lotes (`active_symbols`) con el `pip_size` de un par de divisas con exponente,
 * como lo manda Deriv desde el 2026-12-22: lo marcan las reglas 4.0.0 del perfil v1 de los horarios,
 * y no las 6.0.0 del v2 (precisión del PR del catálogo de los horarios en ADR-0012 §7).
 */
export function catalogFrame(receivedSecond: number): SourceEvent {
  const entry = (symbol: string, pip: string) =>
    `{"exchange_is_open":1,"is_trading_suspended":0,"market":"x","pip_size":${pip},"subgroup":"x","submarket":"x","underlying_symbol":"${symbol}","underlying_symbol_name":"x"}`;
  const text = `{"active_symbols":[${entry('R_100', '0.01')},${entry('frxEURUSD', '1e-05')}],"echo_req":{"active_symbols":"brief"},"msg_type":"active_symbols"}`;
  return batchFrame(text, receivedSecond);
}

/**
 * Publica unos segmentos de frames de los lotes en `lotes_horarios` (con los horarios de `symbols`)
 * o en `lotes_cotizaciones` (sin horarios) y lo guarda. Los de `lotes_horarios`, con el perfil v1,
 * con las reglas 4.0.0, o con el v2, con las 6.0.0.
 */
export function publishRecords(
  reader: MemoryReader,
  input: {
    readonly sequence: 'lotes_horarios' | 'lotes_cotizaciones' | 'lotes_historia_horarios';
    readonly segments: readonly (readonly SourceEvent[])[];
    readonly symbols?: readonly string[];
    readonly log_number?: number;
    readonly first_segment?: number;
    readonly profile_version?: 'v1' | 'v2';
  },
): SeriesDataset {
  const v2 = input.sequence === 'lotes_horarios' && input.profile_version === 'v2';
  const profile =
    input.sequence !== 'lotes_cotizaciones'
      ? {
          profile_id: v2
            ? 'deriv_options-lotes-v2-horarios'
            : input.sequence === 'lotes_horarios'
              ? 'deriv_options-lotes-v1-horarios'
              : 'deriv_options-lotes-v1-historia-horarios',
          quality_rule_version: v2 ? '6.0.0' : '4.0.0',
          source: 'deriv_options',
          symbols: input.symbols ?? [],
        }
      : {
          profile_id: 'deriv_options-lotes-v1-cotizaciones',
          quality_rule_version: '4.0.0',
          source: 'deriv_options',
        };
  const publication = buildBatchDatasetPublication({
    ...locations,
    connector_version: 'deriv-options-lotes-1.0.0',
    encodeObject: gzipEncoder,
    publication_id: publicationId(),
    published_at_utc: '2026-02-01T00:00:00.000Z',
    quality_profile_bytes: Buffer.from(canonicalJson(profile as JsonValue)),
    segments: input.segments,
    source_schema_bytes: batchSchema,
    source_schema_release: 'synthetic-v1',
  });
  return store(reader, publication, {
    first_segment: input.first_segment ?? 0,
    log_number: input.log_number ?? 1,
    segments: input.segments.length,
    sequence: input.sequence,
  });
}
