import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  connectionClosedSchema,
  connectionOpenedSchema,
  historyRecoveryResultSchema,
  liveDerivationCheckpointSchema,
  rawSourceFrameSchema,
  sha256Hex,
  validateDatasetConsistency,
  type MarketTick,
  type SourceEvent,
} from '@buoh/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  buildDatasetPublication,
  buildLiveDerivationCheckpoint,
  createPipelineProfile,
  deriveLiveHealthReport,
  deriveMarketData,
  emptyLiveDerivationState,
  foldLiveDerivation,
  liveDerivationView,
  RULE_SETS,
  type PipelineProfile,
} from '../src/index.js';

// Vector sintético de las reglas de calidad 5.0.0 (ADR-0031 §2 y §10; contratos de dominio,
// «Semántica ejecutable de reglas 5.0.0»): las 3.0.0 con una diferencia, un `ConnectionClosed`
// `requested` deja pendiente la continuidad de cada uno de sus `affected_symbols`, desde su
// high-watermark, como uno no pedido, sin crear `connection_lost` ni abrir su condición. Las
// expectativas salen de la ADR, escritas a mano. Fuente `synthetic`, conector `fixture-v1` y símbolo
// `SYNTH_100`; ningún precio es de mercado.
const vectorRoot = resolve(import.meta.dirname, '../../../test-vectors/market-data/v1');
const sourceSchema = readFileSync(resolve(vectorRoot, 'source-schema.json'));

/** 2026-01-01T00:00:00.000Z en segundos, como las horas de la fuente. */
const T0 = 1767225600;
const SYMBOL = 'SYNTH_100';

function profileFor(ruleVersion: '3.0.0' | '5.0.0', extra: Record<string, unknown> = {}) {
  return createPipelineProfile({
    connector_version: 'fixture-v1',
    quality_profile_bytes: Buffer.from(
      JSON.stringify({
        allowed_symbols: [SYMBOL],
        gap_detection: 'after_reconnection',
        maximum_delivery_delay_ms: 3000,
        maximum_event_gap_ms: 2000,
        non_tick_msg_types: ['history', 'ping'],
        profile_id: `synthetic-publication-${ruleVersion}`,
        quality_rule_version: ruleVersion,
        source: 'synthetic',
        ...extra,
      }),
    ),
    source_schema_bytes: sourceSchema,
    source_schema_release: 'synthetic-v1',
  });
}

const v5 = profileFor('5.0.0');
const v3 = profileFor('3.0.0');

const connection = (letter: string) => `019b76da-a800-7000-8000-00000000${letter}000`;
const [A, B, C, D, E, F] = ['a', 'b', 'c', 'd', 'e', 'f'].map(connection) as [
  string,
  string,
  string,
  string,
  string,
  string,
];

function id(sequence: number): string {
  return `019b76da-a800-7000-8000-${sequence.toString().padStart(12, '0')}`;
}

/** La hora UTC del segundo `second` desde T0, corrida `milliseconds`. */
function at(second: number, milliseconds = 0): string {
  return new Date((T0 + second) * 1000 + milliseconds).toISOString();
}

function raw(sequence: number, conn: string, payload: string, receivedAt: string): SourceEvent {
  return rawSourceFrameSchema.parse({
    connection_id: conn,
    connector_version: 'fixture-v1',
    kind: 'raw_source_frame',
    observation_id: id(sequence),
    payload_utf8: payload,
    raw_payload_sha256: sha256Hex(payload),
    received_at_utc: receivedAt,
    schema_version: '1.0.0',
    source: 'synthetic',
  });
}

/** Tick del flujo del segundo `second`, recibido 100 ms después. */
function tick(sequence: number, conn: string, second: number, quote: string): SourceEvent {
  return raw(
    sequence,
    conn,
    `{"msg_type":"tick","tick":{"epoch":${String(T0 + second)},"pip_size":3,"quote":${quote},"symbol":"${SYMBOL}"}}`,
    at(second, 100),
  );
}

/** Una página de `ticks_history`, como la manda Deriv: la petición en `echo_req`, con `end` en texto. */
function page(
  sequence: number,
  conn: string,
  input: {
    readonly end: number;
    readonly prices: readonly string[];
    readonly receivedAt: string;
    readonly reqId: number;
    readonly start: number;
    readonly times: readonly number[];
  },
): SourceEvent {
  const times = input.times.map((second) => String(T0 + second)).join(',');
  return raw(
    sequence,
    conn,
    `{"echo_req":{"count":1000,"end":"${String(T0 + input.end)}","req_id":${String(input.reqId)},"start":${String(T0 + input.start)},"style":"ticks","ticks_history":"${SYMBOL}"},"history":{"prices":[${input.prices.join(',')}],"times":[${times}]},"msg_type":"history","pip_size":3,"req_id":${String(input.reqId)}}`,
    input.receivedAt,
  );
}

function opened(sequence: number, conn: string, supersedes: string | null, occurredAt: string) {
  return connectionOpenedSchema.parse({
    connection_id: conn,
    event_id: id(sequence),
    kind: 'connection_opened',
    occurred_at_utc: occurredAt,
    schema_version: '1.0.0',
    source: 'synthetic',
    supersedes_connection_id: supersedes,
  });
}

/**
 * Un cierre: `requested` como el de una parada prevista (`SIGTERM`, ADR-0015 §3), con su símbolo
 * afectado o sin ninguno, como el del mercado cerrado; si no, uno no pedido.
 */
function closed(
  sequence: number,
  conn: string,
  occurredAt: string,
  kind: 'lost' | 'requested' | 'requested_without_symbols',
) {
  return connectionClosedSchema.parse({
    affected_symbols: kind === 'requested_without_symbols' ? [] : [SYMBOL],
    closure_type: kind === 'lost' ? 'transport_error' : 'requested',
    connection_id: conn,
    event_id: id(sequence),
    kind: 'connection_closed',
    occurred_at_utc: occurredAt,
    reason: kind === 'lost' ? 'close_code_1006' : 'operator_shutdown',
    schema_version: '1.0.0',
    source: 'synthetic',
  });
}

/** Resultado de la historia del hueco entre los segundos `from` y `to`, sin incluirlos. */
function recovered(
  sequence: number,
  conn: string,
  range: { readonly from: number; readonly to: number },
  result:
    | { readonly recovered_event_count: number; readonly status: 'complete' }
    | { readonly reason: string; readonly status: 'unavailable' },
  occurredAt: string,
) {
  return historyRecoveryResultSchema.parse({
    connection_id: conn,
    event_id: id(sequence),
    from_event_time_utc: at(range.from, 1),
    kind: 'history_recovery_result',
    occurred_at_utc: occurredAt,
    schema_version: '1.0.0',
    source: 'synthetic',
    symbol: SYMBOL,
    to_event_time_utc: at(range.to, -1),
    ...result,
  });
}

// El log del vector, en cinco segmentos. Cada caso es una parada de ADR-0031 §10.
// 1. Un despliegue: el cierre pedido a los 5,3 s deja pendiente la continuidad desde el tick de 4 s;
//    la conexión nueva llega a los 10 s, y su historia `complete` trae los ticks de 6 y 8 s.
const CASE_ONE_BEFORE = [
  opened(1, A, null, at(-1)),
  tick(2, A, 0, '100.125'),
  tick(3, A, 2, '100.250'),
  tick(4, A, 4, '100.375'),
  closed(5, A, at(5, 300), 'requested'),
];
const CASE_ONE_AFTER = [
  opened(6, B, A, at(7)),
  tick(7, B, 10, '100.875'),
  page(8, B, {
    end: 10,
    prices: ['100.375', '100.5', '100.625', '100.875'],
    receivedAt: at(12, 200),
    reqId: 1,
    start: 4,
    times: [4, 6, 8, 10],
  }),
  recovered(
    9,
    B,
    { from: 4, to: 10 },
    { recovered_event_count: 2, status: 'complete' },
    at(12, 300),
  ),
];
// 2. Una parada de 2000 ms: el primer tick posterior demuestra la continuidad sin historia.
const CASE_TWO = [
  tick(10, B, 12, '101.000'),
  closed(11, B, at(12, 500), 'requested'),
  opened(12, C, B, at(13)),
  tick(13, C, 14, '101.125'),
];
// 3. Una parada cuya historia no llega (`unavailable`): el hueco queda sin resolver, con su condición,
//    y el reintento de ADR-0029, con el mismo rango, la resuelve.
const CASE_THREE = [
  tick(14, C, 16, '101.250'),
  closed(15, C, at(16, 500), 'requested'),
  opened(16, D, C, at(29)),
  tick(17, D, 30, '101.500'),
  recovered(
    18,
    D,
    { from: 16, to: 30 },
    { reason: 'history_unavailable', status: 'unavailable' },
    at(32),
  ),
  page(19, D, {
    end: 30,
    prices: ['101.250', '101.300', '101.400', '101.500'],
    receivedAt: at(330),
    reqId: 2,
    start: 16,
    times: [16, 20, 25, 30],
  }),
  recovered(
    20,
    D,
    { from: 16, to: 30 },
    { recovered_event_count: 2, status: 'complete' },
    at(330, 100),
  ),
];
// 4. Un cierre pedido sin símbolos afectados, como el del mercado cerrado: no deja nada pendiente.
// 5. Un cierre no pedido: `connection_lost`, como con las reglas 3.0.0.
const CASES_FOUR_AND_FIVE = [
  tick(21, D, 340, '101.750'),
  closed(22, D, at(340, 500), 'requested_without_symbols'),
  opened(23, E, D, at(349)),
  tick(24, E, 350, '102.000'),
  tick(25, E, 352, '102.125'),
  closed(26, E, at(352, 500), 'lost'),
  opened(27, F, E, at(353)),
  tick(28, F, 354, '102.250'),
];
const SEGMENTS = [CASE_ONE_BEFORE, CASE_ONE_AFTER, CASE_TWO, CASE_THREE, CASES_FOUR_AND_FIVE];

/** Lo que importa de un tick para el vector: hora, cotización, origen, frame y marcas. */
function summary(item: MarketTick) {
  return [
    item.event_time_utc,
    item.quote_decimal,
    item.origin,
    item.observation_id,
    item.quality_flags,
  ] as const;
}

function healthAfter(events: readonly SourceEvent[], profile: PipelineProfile) {
  return deriveLiveHealthReport({
    backlog_bytes: 0,
    backlog_count: 0,
    last_published_dataset_id: null,
    source: profile.source,
    view: liveDerivationView(foldLiveDerivation(emptyLiveDerivationState(), events, profile)),
  }).service_health;
}

/** El mismo log con cada cierre pedido con su símbolo cambiado por uno no pedido. */
function asLost(segments: readonly (readonly SourceEvent[])[]): SourceEvent[][] {
  return segments.map((segment) =>
    segment.map((event) =>
      event.kind === 'connection_closed' &&
      event.closure_type === 'requested' &&
      event.affected_symbols.length > 0
        ? connectionClosedSchema.parse({
            ...event,
            closure_type: 'transport_error',
            reason: 'close_code_1006',
          })
        : event,
    ),
  );
}

/**
 * Guardas de determinismo del vector, como las de los vectores v1: el pipeline no puede leer reloj
 * real, aleatoriedad ni red.
 */
function forbidAmbientEffects(): void {
  vi.useFakeTimers({ now: new Date('2099-12-31T23:59:59.999Z'), toFake: ['Date'] });
  vi.spyOn(Math, 'random').mockImplementation(() => {
    throw new Error('Math.random no está permitido en el pipeline.');
  });
  vi.spyOn(globalThis.crypto, 'randomUUID').mockImplementation(() => {
    throw new Error('crypto.randomUUID no está permitido en el pipeline.');
  });
  vi.stubGlobal('fetch', () => {
    throw new Error('La red no está permitida en el pipeline.');
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('conjunto de reglas 5.0.0', () => {
  it('fija normalizador 5.0.0, esquema de incidencias 2.0.0 y la continuidad tras un cierre pedido', () => {
    expect(v5.rules).toEqual(RULE_SETS['5.0.0']);
    expect(RULE_SETS['5.0.0']).toEqual({
      classifies_msg_type: true,
      derived_part_records: 5000,
      history_ticks: true,
      incident_schema_version: '2.0.0',
      normalizer_version: '5.0.0',
      quality_rule_version: '5.0.0',
      requested_close_pending: true,
    });
    // Las 5.0.0 son las 3.0.0 con esa diferencia, y ninguna regla anterior la tiene.
    expect({
      ...RULE_SETS['5.0.0'],
      normalizer_version: '3.0.0',
      quality_rule_version: '3.0.0',
      requested_close_pending: false,
    }).toEqual(RULE_SETS['3.0.0']);
    for (const version of ['1.0.0', '2.0.0', '3.0.0'] as const) {
      expect(RULE_SETS[version].requested_close_pending).toBe(false);
    }
  });

  it('exige history entre las respuestas que no son ticks, como las 3.0.0', () => {
    expect(() => profileFor('5.0.0', { non_tick_msg_types: ['ping'] })).toThrow(
      /reglas 5\.0\.0 exigen history/u,
    );
  });

  it('un perfil de medición no puede usar las reglas 5.0.0: el de medición sigue con las 2.0.0', () => {
    expect(() =>
      profileFor('5.0.0', {
        maximum_delivery_delay_ms: undefined,
        maximum_event_gap_ms: undefined,
        purpose: 'measurement',
      }),
    ).toThrow(/perfil de medición usa las reglas 2\.0\.0/u);
  });
});

describe('vector sintético de las reglas 5.0.0 (ADR-0031 §2)', () => {
  const ids = (...sequences: number[]) => sequences.map(id);

  it('un cierre pedido con su símbolo deja pendiente la continuidad, sin connection_lost', () => {
    forbidAmbientEffects();
    const derived = deriveMarketData([CASE_ONE_BEFORE], v5);
    expect(derived.pendingContinuitySymbols).toEqual([SYMBOL]);
    expect(derived.pendingGaps).toEqual([
      { from_event_time_utc: at(4, 1), symbol: SYMBOL, to_event_time_utc: null },
    ]);
    expect(derived.incidents).toEqual([]);
    expect(derived.conditions).toEqual([]);
    expect(derived.openConditionTypes).toEqual([]);
    // Con las 3.0.0, el mismo cierre no deja nada pendiente.
    expect(deriveMarketData([CASE_ONE_BEFORE], v3).pendingContinuitySymbols).toEqual([]);
  });

  it('un cierre pedido de un símbolo sin high-watermark en el log no deja nada pendiente', () => {
    const derived = deriveMarketData(
      [[opened(101, A, null, at(-1)), closed(102, A, at(0), 'requested')]],
      v5,
    );
    expect(derived.pendingContinuitySymbols).toEqual([]);
    expect(derived.incidents).toEqual([]);
  });

  it('un cierre pedido dentro de un hueco pendiente lo alarga, y una sola historia lo cubre entero', () => {
    // Una caída deja el hueco desde 0 s; el tick de 5 s fija su fin, y una parada prevista antes del
    // resultado lo quita: el tick de 8 s fija el nuevo, y la historia de 0 a 8 s lo resuelve.
    const events = [
      opened(111, A, null, at(-1)),
      tick(112, A, 0, '100.000'),
      closed(113, A, at(0, 500), 'lost'),
      opened(114, B, A, at(1)),
      tick(115, B, 5, '100.500'),
      closed(116, B, at(5, 500), 'requested'),
      opened(117, C, B, at(7)),
      tick(118, C, 8, '100.800'),
    ];
    const pending = deriveMarketData([events], v5);
    expect(pending.pendingGaps).toEqual([
      { from_event_time_utc: at(0, 1), symbol: SYMBOL, to_event_time_utc: at(8, -1) },
    ]);
    const derived = deriveMarketData(
      [
        [
          ...events,
          page(119, C, {
            end: 8,
            prices: ['100.000', '100.200', '100.700', '100.800'],
            receivedAt: at(10),
            reqId: 1,
            start: 0,
            times: [0, 2, 7, 8],
          }),
          recovered(
            120,
            C,
            { from: 0, to: 8 },
            { recovered_event_count: 2, status: 'complete' },
            at(10, 100),
          ),
        ],
      ],
      v5,
    );
    expect(derived.pendingContinuitySymbols).toEqual([]);
    expect(derived.ticks.filter((item) => item.origin === 'history_recovery').map(summary)).toEqual(
      [
        [at(2), '100.200', 'history_recovery', id(119), []],
        [at(7), '100.700', 'history_recovery', id(119), []],
      ],
    );
    // Solo la caída es una pérdida de la conexión.
    expect(derived.incidents.map((incident) => incident.observed_ref)).toEqual(ids(113));
  });

  it('desde el cierre pedido hasta el resultado de su historia, la salud es recovering (§7)', () => {
    const events = SEGMENTS.flat();
    // Tras el cierre pedido (evento 5) y con la conexión nueva y su tick, hasta el resultado.
    for (const count of [5, 6, 7, 8]) {
      expect(healthAfter(events.slice(0, count), v5), `evento ${String(count)}`).toBe('recovering');
    }
    expect(healthAfter(events.slice(0, 9), v5)).toBe('healthy');
    // Con las 3.0.0, el cierre pedido deja paused hasta la conexión siguiente.
    expect(healthAfter(events.slice(0, 5), v3)).toBe('paused');
    // Un cierre pedido sin símbolos afectados no deja nada pendiente: paused, como hoy.
    const four = events.findIndex(
      (event) => event.kind !== 'raw_source_frame' && event.event_id === id(22),
    );
    expect(healthAfter(events.slice(0, four + 1), v5)).toBe('paused');
  });

  it('el complete de su historia convierte en MarketTick los ticks de la parada', () => {
    forbidAmbientEffects();
    const derived = deriveMarketData(SEGMENTS, v5);
    expect(derived.ticks.filter((item) => item.origin === 'history_recovery').map(summary)).toEqual(
      [
        [at(6), '100.500', 'history_recovery', id(8), []],
        [at(8), '100.625', 'history_recovery', id(8), []],
      ],
    );
  });

  it('una parada de 2000 ms queda demostrada sin historia', () => {
    const derived = deriveMarketData([...SEGMENTS.slice(0, 2), CASE_TWO], v5);
    expect(derived.pendingContinuitySymbols).toEqual([]);
    const after = derived.ticks.find((item) => item.observation_id === id(13));
    expect(after?.quality_flags).toEqual([]);
  });

  it('un unavailable deja event_gap_unresolved, y el reintento de ADR-0029 lo resuelve', () => {
    const unresolved = deriveMarketData([...SEGMENTS.slice(0, 3), CASE_THREE.slice(0, 5)], v5);
    expect(
      unresolved.incidents.map((incident) => [
        incident.incident_type,
        incident.observed_ref,
        incident.related_refs,
      ]),
    ).toEqual([['event_gap_unresolved', id(18), ids(14, 17)]]);
    expect(unresolved.openConditionTypes).toEqual(['event_gap_unresolved']);
    expect(unresolved.pendingContinuitySymbols).toEqual([]);
    const derived = deriveMarketData(SEGMENTS, v5);
    expect(derived.openConditionTypes).toEqual([]);
    expect(
      derived.conditions
        .filter((item) => item.condition_type === 'event_gap_unresolved')
        .map((item) => item.action),
    ).toEqual(['opened', 'resolved']);
    // El tick que cierra el hueco lleva la marca; los demás del flujo, ninguna.
    expect(derived.ticks.filter((item) => item.quality_flags.length > 0).map(summary)).toEqual([
      [at(30), '101.500', 'stream', id(17), ['event_gap_unresolved']],
    ]);
  });

  it('un cierre pedido sin símbolos afectados no deja nada pendiente, y uno no pedido abre connection_lost', () => {
    const derived = deriveMarketData(SEGMENTS, v5);
    const lost = derived.incidents.filter(
      (incident) => incident.incident_type === 'connection_lost',
    );
    expect(lost.map((incident) => incident.observed_ref)).toEqual(ids(26));
    expect(
      derived.conditions
        .filter((item) => item.condition_type === 'connection_lost')
        .map((item) => item.action),
    ).toEqual(['opened', 'resolved']);
    expect(derived.ticks.find((item) => item.observation_id === id(24))?.quality_flags).toEqual([]);
    expect(derived.pendingContinuitySymbols).toEqual([]);
  });

  it('un cierre pedido da lo mismo que uno no pedido, salvo connection_lost', () => {
    const requested = deriveMarketData(SEGMENTS, v5);
    const lost = deriveMarketData(asLost(SEGMENTS), v5);
    // Las 3.0.0 dan lo mismo con cierres no pedidos.
    const lostV3 = deriveMarketData(asLost(SEGMENTS), v3);
    expect(requested.ticks).toEqual(lost.ticks);
    expect(lostV3.ticks).toEqual(lost.ticks);
    const strip = (items: readonly object[], fields: string[]) =>
      items.map((item) =>
        Object.fromEntries(Object.entries(item).filter(([key]) => !fields.includes(key))),
      );
    // Los tres cierres que pasaron a no pedidos dan un connection_lost cada uno, con su condición.
    const changed = new Set(ids(5, 11, 15));
    expect(
      lost.incidents
        .filter((incident) => changed.has(incident.observed_ref))
        .map((incident) => incident.incident_type),
    ).toEqual(['connection_lost', 'connection_lost', 'connection_lost']);
    expect(strip(requested.incidents, ['incident_id'])).toEqual(
      strip(
        lost.incidents.filter((incident) => !changed.has(incident.observed_ref)),
        ['incident_id'],
      ),
    );
    const conditionFields = ['cause_refs', 'condition_event_id'];
    const keys = new Set(requested.conditions.map((item) => item.condition_key));
    expect(strip(requested.conditions, conditionFields)).toEqual(
      strip(
        lost.conditions.filter(
          (item) => item.condition_type !== 'connection_lost' || keys.has(item.condition_key),
        ),
        conditionFields,
      ),
    );
    expect(requested.pendingGaps).toEqual(lost.pendingGaps);
  });

  it('el pliegue del estado vivo, en cada límite de segmento, da los huecos y las condiciones de la derivación completa; en cada evento, retomado desde su punto de control, da el del log entero (ADR-0017 §3)', () => {
    const events = SEGMENTS.flat();
    const whole = liveDerivationView(foldLiveDerivation(emptyLiveDerivationState(), events, v5));
    for (let boundary = 0; boundary <= SEGMENTS.length; boundary += 1) {
      const before = SEGMENTS.slice(0, boundary);
      const view = liveDerivationView(
        foldLiveDerivation(emptyLiveDerivationState(), before.flat(), v5),
      );
      const derived = deriveMarketData(before, v5);
      const label = `límite de segmento ${String(boundary)}`;
      expect(view.pendingGaps, label).toEqual(derived.pendingGaps);
      expect(view.openConditionTypes, label).toEqual(derived.openConditionTypes);
      expect(view.pendingContinuitySymbols, label).toEqual(derived.pendingContinuitySymbols);
    }
    for (let index = 0; index <= events.length; index += 1) {
      const prefix = events.slice(0, index);
      const folded = liveDerivationView(foldLiveDerivation(emptyLiveDerivationState(), prefix, v5));
      const derived = deriveMarketData([prefix], v5);
      expect(folded.pendingContinuitySymbols, `evento ${String(index)}`).toEqual(
        derived.pendingContinuitySymbols,
      );
      expect(folded.openConditionTypes, `evento ${String(index)}`).toEqual(
        derived.openConditionTypes,
      );
      const state = foldLiveDerivation(emptyLiveDerivationState(), prefix, v5);
      // El estado pasa por su contrato y por JSON, como al guardarse y leerse (ADR-0017 §5).
      const stored = liveDerivationCheckpointSchema.parse(
        JSON.parse(
          JSON.stringify(
            buildLiveDerivationCheckpoint({
              event_count: Math.max(index, 1),
              profile: v5,
              raw_frame_count: 0,
              segment_index: 0,
              segment_logical_content_sha256: 'a'.repeat(64),
              state,
              symbol: SYMBOL,
            }),
          ),
        ),
      );
      expect(stored.versions.quality_rule_version).toBe('5.0.0');
      expect(
        liveDerivationView(foldLiveDerivation(stored.state, events.slice(index), v5)),
        `evento ${String(index)}`,
      ).toEqual(whole);
    }
  });

  it('el dataset del vector es coherente y su identidad queda fijada', () => {
    forbidAmbientEffects();
    const publication = buildDatasetPublication({
      locateManifest: () => 's3://buoh-test/manifest',
      locateObject: () => 's3://buoh-test/object',
      profile: v5,
      publication_id: '019b76da-cb28-7003-8000-0000000000a5',
      published_at_utc: '2026-01-01T00:10:00.000Z',
      segments: SEGMENTS,
    });
    expect(publication.core).toMatchObject({
      event_time_from_utc: at(0),
      event_time_to_utc: at(354),
      incident_count: 2,
      incident_schema_version: '2.0.0',
      normalized_tick_count: 14,
      normalizer_version: '5.0.0',
      quality_rule_version: '5.0.0',
    });
    validateDatasetConsistency({
      conditions: publication.derived.conditions,
      core: publication.core,
      incidents: publication.derived.incidents,
      sourceEvents: SEGMENTS.flat(),
      ticks: publication.derived.ticks,
    });
    expect(publication.dataset_id).toBe(VECTOR_DATASET_ID);
  });
});

/**
 * La identidad del dataset del vector. Fija los bytes de todos sus artefactos: si cambia, cambió lo
 * que derivan las reglas 5.0.0, y eso necesita otra versión.
 */
const VECTOR_DATASET_ID = 'sha256:a47e83ab3476360bcd5b57fa3de9460619493c4f1148ac35e385471d9b376967';
