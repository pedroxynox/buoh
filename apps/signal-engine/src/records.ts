import {
  canonicalJson,
  contractOfferSchema,
  contractQuoteSchema,
  dataQualityIncidentSchema,
  sha256Hex,
  tradingSessionSchema,
  type ContractOffer,
  type ContractQuote,
  type DataQualityIncident,
  type ShadowInput,
  type SourceEvent,
  type TradingSession,
} from '@buoh/contracts';
import { deriveBatchLog, type BatchLogConfig } from '@buoh/domain';
import type { HostInput } from '@buoh/strategy-sdk';

/**
 * Un registro de los lotes que el motor lee de su log (ADR-0026 §2 y §3): un horario, los contratos
 * que se ofrecen, una cotización o el rechazo de un multiplicador, con la secuencia y el log de su
 * frame. Quien lee los logs de los lotes los da ya derivados con sus reglas (ADR-0021 §4).
 */
export type ShadowBatchRecord =
  | {
      readonly record_class: 'trading_session';
      readonly sequence: string;
      readonly log_number: number;
      readonly record: TradingSession;
    }
  | {
      readonly record_class: 'contract_offer';
      readonly sequence: string;
      readonly log_number: number;
      readonly record: ContractOffer;
    }
  | {
      readonly record_class: 'contract_quote';
      readonly sequence: string;
      readonly log_number: number;
      readonly record: ContractQuote;
    }
  | {
      readonly record_class: 'contract_rejected';
      readonly sequence: string;
      readonly log_number: number;
      readonly record: DataQualityIncident;
    };

type BatchRef = Extract<ShadowInput, { input: 'batch_record' }>['record'];

/** Valida el registro con su contrato: es una entrada externa del motor. */
export function checkBatchRecord(value: ShadowBatchRecord): ShadowBatchRecord {
  switch (value.record_class) {
    case 'trading_session':
      return { ...value, record: tradingSessionSchema.parse(value.record) };
    case 'contract_offer':
      return { ...value, record: contractOfferSchema.parse(value.record) };
    case 'contract_quote':
      return { ...value, record: contractQuoteSchema.parse(value.record) };
    case 'contract_rejected': {
      const record = dataQualityIncidentSchema.parse(value.record);
      if (record.incident_type !== 'contract_rejected') {
        throw new TypeError('La incidencia no es un contract_rejected.');
      }
      return { ...value, record };
    }
  }
}

/** La recepción del registro: la de su frame, o la observación de la incidencia. */
export function batchReceivedAt(value: ShadowBatchRecord): string {
  return value.record_class === 'contract_rejected'
    ? value.record.observed_at_utc
    : value.record.received_at_utc;
}

/** Cómo lo nombra su entrada (`ShadowInput` `batch_record`): con el SHA-256 de su JCS. */
export function batchRecordRef(value: ShadowBatchRecord): BatchRef {
  return {
    log_number: value.log_number,
    received_at_utc: batchReceivedAt(value),
    record_class: value.record_class,
    record_sha256: sha256Hex(canonicalJson(value.record)),
    sequence: value.sequence,
  };
}

/** El registro como entrada del anfitrión, como lo lee el backtest de sus datasets (ADR-0024 §4). */
export function batchHostInput(value: ShadowBatchRecord): HostInput {
  switch (value.record_class) {
    case 'trading_session':
      return {
        date: value.record.trading_date,
        intervals: value.record.intervals.map((interval) => ({
          fromMs: Date.parse(interval.opens_at_utc),
          toMs: Date.parse(interval.closes_at_utc),
        })),
        kind: 'session',
        receivedAtMs: Date.parse(value.record.received_at_utc),
        symbol: value.record.symbol,
      };
    case 'contract_offer':
      return {
        kind: 'offer',
        offers: value.record.offers,
        receivedAtMs: Date.parse(value.record.received_at_utc),
        symbol: value.record.symbol,
      };
    case 'contract_quote': {
      const quote = value.record;
      return {
        amount:
          quote.contract_category === 'multiplier'
            ? quote.commission_decimal
            : quote.payout_decimal,
        contract:
          quote.contract_category === 'multiplier'
            ? {
                category: 'multiplier',
                contractType: quote.contract_type,
                multiplier: quote.multiplier_decimal,
              }
            : {
                category: 'callput',
                contractType: quote.contract_type,
                duration: {
                  duration: quote.duration.duration,
                  durationUnit: quote.duration.duration_unit,
                },
              },
        kind: 'quote',
        place: {
          logNumber: value.log_number,
          observationId: quote.observation_id,
          sequence: value.sequence,
        },
        receivedAtMs: Date.parse(quote.received_at_utc),
        stake: quote.stake_decimal,
        symbol: quote.symbol,
      };
    }
    case 'contract_rejected': {
      const incident = value.record;
      if (incident.incident_type !== 'contract_rejected') {
        throw new TypeError('El rechazo no nombra su símbolo.');
      }
      return {
        contractType: incident.evidence.contract_type,
        kind: 'rejection',
        multiplier: incident.evidence.multiplier_decimal,
        receivedAtMs: Date.parse(incident.observed_at_utc),
        symbol: incident.symbol,
      };
    }
  }
}

/**
 * Los registros que el motor toma de un evento de un log de los lotes (ADR-0026 §2; precisión del PR
 * 3b2 de su §13), derivados con las reglas del log (ADR-0021 §4), como los de sus datasets: de los
 * horarios, sus `TradingSession` y sus `ContractOffer`; de las cotizaciones, sus `ContractQuote` y
 * sus rechazos (`contract_rejected`), como los lee el backtest (ADR-0024 §4). En el orden de cada
 * clase, que deriva `deriveBatchLog`. Un evento de conexión no da ninguno.
 */
export function batchRecordsOf(
  event: SourceEvent,
  sequence: 'lotes_cotizaciones' | 'lotes_horarios',
  logNumber: number,
  config: BatchLogConfig,
): ShadowBatchRecord[] {
  const derived = deriveBatchLog([event], config);
  const base = { log_number: logNumber, sequence };
  if (sequence === 'lotes_horarios') {
    return [
      ...derived.sessions.map((record) => ({
        ...base,
        record,
        record_class: 'trading_session' as const,
      })),
      ...derived.offers.map((record) => ({
        ...base,
        record,
        record_class: 'contract_offer' as const,
      })),
    ];
  }
  return [
    ...derived.quotes.map((record) => ({
      ...base,
      record,
      record_class: 'contract_quote' as const,
    })),
    ...derived.incidents
      .filter((record) => record.incident_type === 'contract_rejected')
      .map((record) => ({ ...base, record, record_class: 'contract_rejected' as const })),
  ];
}
