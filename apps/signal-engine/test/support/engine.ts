import {
  canonicalJson,
  deriveStrategyVersionId,
  sha256Hex,
  type JsonValue,
  type ShadowChainRow,
  type ShadowDecision,
  type ShadowInput,
  type ShadowPosition,
  type SignalEvent,
  type SourceEvent,
  type StrategyDefinition,
} from '@buoh/contracts';
import type { PipelineProfile } from '@buoh/domain';
import { mergeHostInputs, prepareHost, type HostItem } from '@buoh/strategy-sdk';

import { A, at, liveProfile, Log } from '../../../backtest/test/support/datasets.js';
import { definitionWith } from '../../../backtest/test/support/scenario.js';
import {
  batchHostInput,
  LiveSequence,
  ShadowEngine,
  type Activation,
  type ClosedSegmentRead,
  type LogEventRead,
  type ShadowBatchRecord,
} from '../../src/index.js';

export { A, at, B, Log, T0 } from '../../../backtest/test/support/datasets.js';
export { must, ticks } from '../../../backtest/test/support/scenario.js';

/**
 * Lo que comparten las pruebas del motor: un log sintético de R_100 que se aplica evento a evento,
 * con segmentos de `segmentEvents` eventos, y una versión activa con su arranque. Sin red, base ni
 * reloj: cada llamada recibe la hora del reloj falso. Ningún precio es de Deriv.
 */

/** El perfil de publicación sintético de R_100, el que declara la definición. */
export const PROFILE: PipelineProfile = liveProfile('synthetic-backtest-3.0.0', 'R_100');

export function definition(
  overrides: Partial<StrategyDefinition> = {},
  market: Partial<StrategyDefinition['market']> = {},
): StrategyDefinition {
  return { ...definitionWith(market), ...overrides };
}

export const EVIDENCE = {
  approval_audit_event_id: '019b76da-a800-7000-8000-0000000e0001',
  report_id: `sha256:${'e'.repeat(64)}`,
};

/** La procedencia de los registros de los lotes sintéticos. */
export const PROVENANCE = {
  connector_version: 'fixture-v1',
  raw_payload_sha256: 'a'.repeat(64),
  schema_version: '1.0.0',
  source: 'deriv_options',
} as const;

/** El horario de un día de `symbol`, de `open` a `close` (segundos desde T0), recibido en `receivedAt`. */
export function sessionRecord(
  symbol: string,
  receivedAt: string,
  intervals: readonly (readonly [number, number])[] = [[0, 86_400]],
  observation = '019b76da-a800-7000-8000-0000000b0001',
): ShadowBatchRecord {
  return {
    log_number: 1,
    record: {
      ...PROVENANCE,
      intervals: intervals.map(([from, to]) => ({ closes_at_utc: at(to), opens_at_utc: at(from) })),
      observation_id: observation,
      received_at_utc: receivedAt,
      symbol,
      trading_date: at(0).slice(0, 10),
    },
    record_class: 'trading_session',
    sequence: 'lotes_horarios',
  };
}

/** Los horarios, la oferta y la cotización del día, como los recibió el paso de los lotes antes. */
export function dayRecords(symbol = 'R_100'): ShadowBatchRecord[] {
  const received = at(-3600);
  return [
    sessionRecord(symbol, received),
    {
      log_number: 1,
      record: {
        ...PROVENANCE,
        observation_id: '019b76da-a800-7000-8000-0000000b0002',
        offers: [
          { contract_category: 'multiplier', contract_type: 'MULTUP', expiry_type: 'no_expiry' },
        ],
        received_at_utc: received,
        symbol,
      },
      record_class: 'contract_offer',
      sequence: 'lotes_horarios',
    },
    quoteRecord(symbol, received, '0.36'),
  ];
}

/** La cotización del multiplicador ×100 de 10 USD, con su comisión. */
export function quoteRecord(
  symbol: string,
  receivedAt: string,
  commission: string,
  observation = '019b76da-a800-7000-8000-0000000b0003',
): ShadowBatchRecord {
  return {
    log_number: 1,
    record: {
      ...PROVENANCE,
      ask_price_decimal: '10',
      commission_decimal: commission,
      contract_category: 'multiplier',
      contract_type: 'MULTUP',
      currency: 'USD',
      multiplier_decimal: '100',
      observation_id: observation,
      quoted_at_utc: receivedAt,
      received_at_utc: receivedAt,
      stake_decimal: '10',
      symbol,
    },
    record_class: 'contract_quote',
    sequence: 'lotes_cotizaciones',
  };
}

/** El objeto de un evento del log, leído entero, como lo guarda la captura: su línea JCS. */
export function readOf(
  event: SourceEvent,
  place: { log_number: number; segment_index: number; position: number },
): LogEventRead & { readonly bytes: Uint8Array } {
  const bytes = Buffer.from(canonicalJson(event as unknown as JsonValue), 'utf8');
  return {
    ...place,
    byte_length: bytes.byteLength,
    bytes,
    event_id: event.kind === 'raw_source_frame' ? event.observation_id : event.event_id,
    object_sha256: sha256Hex(bytes),
  };
}

/** Lo escrito por el motor, acumulado. */
export class Written {
  readonly rows: ShadowChainRow[] = [];
  readonly signals: SignalEvent[] = [];
  readonly positions: ShadowPosition[] = [];

  take(engine: ShadowEngine): void {
    const out = engine.takeOutput();
    this.rows.push(...out.rows);
    this.signals.push(...out.signals);
    this.positions.push(...out.positions);
  }

  of(id: string): ShadowChainRow[] {
    return this.rows.filter((row) => row.strategy_version_id === id);
  }

  decisions(id: string): ShadowDecision[] {
    return this.of(id).filter((row): row is ShadowDecision => 'decision' in row);
  }

  inputs(id: string): ShadowInput[] {
    return this.of(id).filter((row): row is ShadowInput => 'input' in row);
  }
}

/**
 * Un log de la captura que el motor aplica evento a evento: cada `segmentEvents` eventos cierra
 * su segmento, con su hash lógico y sin punto de control, antes del primer evento del siguiente.
 */
export class Feeder {
  private segment: number;
  private position: number;
  private lines: string[];

  constructor(
    readonly engine: ShadowEngine,
    readonly written: Written,
    readonly options: {
      readonly sequence?: string;
      readonly log_number?: number;
      readonly segmentEvents?: number;
      readonly profile?: PipelineProfile;
      /** Desde dónde sigue, con las líneas ya aplicadas de su segmento, tras un estado guardado. */
      readonly from?: {
        readonly segment: number;
        readonly position: number;
        readonly lines: readonly string[];
      };
    } = {},
  ) {
    this.segment = options.from?.segment ?? 0;
    this.position = options.from?.position ?? 0;
    this.lines = [...(options.from?.lines ?? [])];
  }

  /** Dónde sigue y las líneas de su segmento, para otro `Feeder` tras un reinicio. */
  where(): {
    readonly segment: number;
    readonly position: number;
    readonly lines: readonly string[];
  } {
    return { lines: [...this.lines], position: this.position, segment: this.segment };
  }

  get sequence(): string {
    return this.options.sequence ?? 'R_100';
  }

  /** Aplica los eventos con el reloj en la recepción de cada uno más `lagMs`. */
  feed(events: readonly SourceEvent[], lagMs = 50, read = readOf): void {
    for (const event of events) {
      const nowMs =
        Date.parse(
          event.kind === 'raw_source_frame' ? event.received_at_utc : event.occurred_at_utc,
        ) + lagMs;
      this.one(event, nowMs, read);
    }
  }

  one(event: SourceEvent, nowMs: number, read = readOf): 'applied' | 'halted' {
    const segmentEvents = this.options.segmentEvents ?? 1_000_000;
    if (this.position === segmentEvents) {
      this.close(nowMs);
    }
    const place = {
      log_number: this.options.log_number ?? 1,
      position: this.position,
      segment_index: this.segment,
    };
    const result = this.engine.applyEvent(
      this.sequence,
      read(event, place),
      this.options.profile ?? PROFILE,
      nowMs,
    );
    if (result === 'applied') {
      this.lines.push(canonicalJson(event));
      this.position += 1;
    }
    this.written.take(this.engine);
    return result;
  }

  /** Cierra el segmento abierto, con su hash lógico o con el que se le dé. */
  close(nowMs: number, override: Partial<ClosedSegmentRead> = {}): void {
    this.engine.closeSegment(
      this.sequence,
      {
        checkpoint: null,
        event_count: this.lines.length,
        log_number: this.options.log_number ?? 1,
        logical_content_sha256: sha256Hex(this.lines.map((line) => `${line}\n`).join('')),
        segment_index: this.segment,
        ...override,
      },
      nowMs,
    );
    this.segment += 1;
    this.position = 0;
    this.lines = [];
    this.written.take(this.engine);
  }
}

/** La activación de una versión, con su arranque y sus horarios hacia atrás. */
export function activationOf(
  strategy: StrategyDefinition,
  input: {
    readonly apiAt: string;
    readonly indicatorsFrom?: string;
    readonly latencyMs?: number;
    readonly schema?: string;
    readonly records?: readonly ShadowBatchRecord[];
  },
): Activation {
  const records = input.records ?? dayRecords(strategy.market.symbol);
  return {
    api_recorded_at_utc: input.apiAt,
    context: {
      definition: strategy,
      evidence: EVIDENCE,
      source_schema_sha256: input.schema ?? PROFILE.source_schema_sha256,
    },
    lifecycle_event_id: '019b76da-a800-7000-8000-0000000a0001',
    prelude: prepareHost(strategy, records.map(batchHostInput)),
    start: {
      execution: { cost_scale: '1', latency_ms: input.latencyMs ?? 1000 },
      indicators_from_utc:
        input.indicatorsFrom ?? new Date(Date.parse(input.apiAt) - 7 * 86_400_000).toISOString(),
    },
  };
}

/**
 * El arranque de una versión: los registros de los lotes y la vista de `events`, los del log hasta
 * la posición de la activación, unidos en el orden del backtest (ADR-0024 §3).
 */
export function warmupOf(
  records: readonly ShadowBatchRecord[],
  events: readonly SourceEvent[] = [],
  profile: PipelineProfile = PROFILE,
  sequence = 'R_100',
): HostItem[] {
  const scratch = LiveSequence.empty(sequence);
  const view = events.flatMap((event, position) => {
    const step = scratch.apply(
      readOf(event, { log_number: 1, position, segment_index: 0 }),
      profile,
    );
    return step.kind === 'applied'
      ? step.items.flatMap((item) => (item.kind === 'view' ? [item.input] : []))
      : [];
  });
  return [...mergeHostInputs([view, records.map(batchHostInput)])];
}

/**
 * Un motor que lee `sequence` y activa una versión después de aplicar `prefix`, los primeros
 * eventos del log (por defecto, la apertura de la conexión), con su arranque.
 */
export function engineWith(
  strategy: StrategyDefinition = definition(),
  options: {
    readonly apiAt?: string;
    readonly schema?: string;
    readonly prefix?: readonly SourceEvent[];
    readonly records?: readonly ShadowBatchRecord[];
    readonly segmentEvents?: number;
    readonly profile?: PipelineProfile;
  } = {},
): { engine: ShadowEngine; written: Written; id: string; feeder: Feeder } {
  const engine = new ShadowEngine();
  const symbol = strategy.market.symbol;
  engine.follow(symbol);
  const written = new Written();
  const feeder = new Feeder(engine, written, {
    sequence: symbol,
    ...(options.segmentEvents === undefined ? {} : { segmentEvents: options.segmentEvents }),
    ...(options.profile === undefined ? {} : { profile: options.profile }),
  });
  const prefix =
    options.prefix ??
    [new Log('019b76da-a800-7000-8000-9', symbol).opened(A, null, at(0, 500)).events[0]].flatMap(
      (event) => (event === undefined ? [] : [event]),
    );
  feeder.feed(prefix);
  const records = options.records ?? dayRecords(symbol);
  const apiAt = options.apiAt ?? at(0, 600);
  const id = engine.activate(
    activationOf(strategy, {
      apiAt,
      records,
      ...(options.schema === undefined ? {} : { schema: options.schema }),
    }),
    warmupOf(records, prefix, options.profile ?? PROFILE, symbol),
    Date.parse(apiAt) + 10,
  );
  if (id !== deriveStrategyVersionId(strategy)) {
    throw new TypeError('La versión activada no es la de la definición.');
  }
  written.take(engine);
  return { engine, feeder, id, written };
}
