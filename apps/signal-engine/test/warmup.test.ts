import { gunzipSync } from 'node:zlib';

import {
  BACKTEST_VERSIONS,
  canonicalJson,
  deriveStrategyVersionId,
  sha256Hex,
  type BacktestSpec,
  type ShadowDecision,
  type SourceEvent,
} from '@buoh/contracts';
import type { HostInput, HostItem } from '@buoh/strategy-sdk';
import { describe, expect, it } from 'vitest';

import {
  MemoryResultStore,
  readDatasetManifest,
  runBacktests,
  type BacktestEnvironment,
  type SeriesDataset,
} from '../../backtest/src/index.js';
import { MemoryReader, publishLive } from '../../backtest/test/support/datasets.js';
import {
  catalogFrame,
  offerFrame,
  publishRecords,
  quoteFrame,
  rejectionFrame,
  sessionFrame,
} from '../../backtest/test/support/records.js';
import { DAY, definitionWith } from '../../backtest/test/support/scenario.js';
import { LiveSequence, ShadowEngine, type BatchCursor } from '../src/index.js';
import { WarmupError, WarmupReader, type DatasetCatalog } from '../src/servicio.js';
import {
  A,
  at,
  B,
  EVIDENCE,
  Feeder,
  Log,
  must,
  PROFILE,
  readOf,
  T0,
  ticks,
  Written,
} from './support/engine.js';
import { catalogOf, MemoryLogs } from './support/logs.js';

/**
 * El arranque de una versión al activarse, leído de los datasets publicados y del log (ADR-0026 §2;
 * PR 3b2 de su §13): con el mismo log y los mismos registros de los lotes, la versión que arranca así
 * da las decisiones del backtest, y la vista que arma es la que habría dado `LiveSequence`. Sin red,
 * base ni reloj; ningún precio es de Deriv.
 */

const ENVIRONMENT: BacktestEnvironment = {
  cpu_model: 'synthetic',
  node_version: 'v24.22.0',
  packages: [{ name: '@buoh/backtest', version: '0.0.0' }],
  runner: 'vps',
};
const SEGMENT = 40;
const C = '019b76da-a800-7000-8000-00000000c001';
/** Un almacén de datasets vacío, para los arranques que solo leen el log. */
const reader0 = new MemoryReader();

function comparable(row: Record<string, unknown>) {
  const { cause, decision, instant_utc, omitted, place, position_number, purchase_utc } = row;
  return {
    cause: String(cause),
    decision: String(decision),
    extra: { omitted, position_number, purchase_utc },
    instant_utc: String(instant_utc),
    place,
  };
}

type Comparable = ReturnType<typeof comparable>;

/** Las omisiones seguidas con la misma causa, en una, como las guarda `shadow`. */
function grouped(rows: readonly Comparable[]): Comparable[] {
  const out: Comparable[] = [];
  for (const row of rows) {
    const last = out.at(-1);
    if (
      last?.decision === 'omitir' &&
      row.decision === 'omitir' &&
      last.cause === row.cause &&
      JSON.stringify(last.extra) === JSON.stringify(row.extra)
    ) {
      continue;
    }
    out.push(row);
  }
  return out;
}

function segments(events: readonly SourceEvent[]): SourceEvent[][] {
  const out: SourceEvent[][] = [];
  for (let start = 0; start < events.length; start += SEGMENT) {
    out.push(events.slice(start, start + SEGMENT));
  }
  return out;
}

/**
 * El escenario: un log de R_100 en segmentos de 40 eventos, publicado entero, con un silencio de 15
 * s; los horarios y los contratos del día en `lotes_horarios`; y en `lotes_cotizaciones`, una
 * cotización y un rechazo en su segmento 0 y otra cotización, a los 20 s, en su segmento 1. Todo
 * publicado como en producción, y también en los logs.
 */
function scenario() {
  const reader = new MemoryReader();
  const log = new Log('019b76da-a800-7000-8000-0', 'R_100');
  log.opened(A, null, at(0));
  ticks(log, A, 1, 200);
  ticks(log, A, 216, 600);
  const live = segments(log.events).map((events, index) =>
    publishLive(reader, [events], { first_segment: index, log_number: 1 }, PROFILE),
  );
  const schedules = [sessionFrame(DAY, 'R_100', T0 - 3600), offerFrame('R_100', T0 - 3600)];
  const quotes = [
    quoteFrame({ commission: '0.36', receivedSecond: T0 - 1800, symbol: 'R_100' }),
    rejectionFrame({ multiplier: 400, receivedSecond: T0 - 1700, symbol: 'R_100' }),
  ];
  const lateQuote = quoteFrame({ commission: '0.36', receivedSecond: T0 + 20, symbol: 'R_100' });
  const batch: SeriesDataset[] = [
    publishRecords(reader, {
      segments: [schedules],
      sequence: 'lotes_horarios',
      symbols: ['R_100'],
    }),
    publishRecords(reader, { segments: [quotes], sequence: 'lotes_cotizaciones' }),
    publishRecords(reader, {
      first_segment: 1,
      segments: [[lateQuote]],
      sequence: 'lotes_cotizaciones',
    }),
  ];
  const logs = new MemoryLogs();
  logs.add('R_100', 1, log.events, SEGMENT);
  logs.add('lotes_horarios', 1, schedules, 2);
  logs.add('lotes_cotizaciones', 1, [...quotes, lateQuote], 2);
  return { batch, lateQuote, live, log, logs, reader, schedules };
}

const idOf = (event: SourceEvent): string =>
  event.kind === 'raw_source_frame' ? event.observation_id : event.event_id;

const CURSORS: ReadonlyMap<string, BatchCursor> = new Map([
  ['lotes_horarios', { log_number: 1, position: 1, segment_index: 0, sequence: 'lotes_horarios' }],
  [
    'lotes_cotizaciones',
    { log_number: 1, position: 0, segment_index: 1, sequence: 'lotes_cotizaciones' },
  ],
]);

const isBefore = (event: SourceEvent, ms: number) =>
  Date.parse(event.kind === 'raw_source_frame' ? event.received_at_utc : event.occurred_at_utc) <
  ms;

async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of items) {
    out.push(item);
  }
  return out;
}

describe('el arranque de una versión (PR 3b2 de ADR-0026 §13)', { timeout: 60_000 }, () => {
  it('leído de los datasets y del log, da las decisiones del backtest, en su orden', async () => {
    const { batch, lateQuote, live, log, logs, reader, schedules } = scenario();
    const strategy = definitionWith();
    const spec: BacktestSpec = {
      execution: { cost_scale: '1', latency_ms: 1000 },
      indicators_from_utc: at(0),
      schema_version: '1.0.0',
      series: [
        { dataset_ids: live.map((item) => item.dataset_id), sequence: 'R_100' },
        {
          dataset_ids: batch.slice(1).map((item) => item.dataset_id),
          sequence: 'lotes_cotizaciones',
        },
        { dataset_ids: [must(batch[0]).dataset_id], sequence: 'lotes_horarios' },
      ],
      strategy_version_id: deriveStrategyVersionId(strategy),
      versions: { ...BACKTEST_VERSIONS },
      window_from_utc: at(60),
      window_to_utc: at(500),
    };
    const store = new MemoryResultStore();
    const [output] = await runBacktests({
      backtests: [{ definition: strategy, spec }],
      datasets: [...live, ...batch],
      environment: ENVIRONMENT,
      reader,
      store,
    });
    const result = must(output?.result);
    expect(result.error_code).toBeNull();
    const backtest = result.parts
      .filter((part) => part.part_class === 'decisions')
      .flatMap((part) =>
        gunzipSync(must(store.objects.get(part.object_sha256)))
          .toString('utf8')
          .split('\n')
          .slice(0, -1)
          .map((line) => JSON.parse(line) as Record<string, unknown>),
      )
      .filter((row) => Date.parse(String(row['instant_utc'])) < Date.parse(at(500)));

    // El motor aplica el log hasta la activación, como en vivo, y arranca la versión con el arranque
    // que lee `WarmupReader`: del segmento 0, publicado, y de la cola del log, el segmento 1; de las
    // cotizaciones, el dataset del segmento 0, anterior a su cursor, y del log la de los 20 s; de los
    // horarios, cuyo cursor está en el segmento de su dataset, los dos eventos de su log.
    const engine = new ShadowEngine();
    engine.follow('R_100');
    const written = new Written();
    const feeder = new Feeder(engine, written, { segmentEvents: SEGMENT });
    const activationAt = at(59, 999);
    const prefix = log.events.filter((event) => isBefore(event, Date.parse(activationAt)));
    feeder.feed(prefix);
    const position = must(engine.sequencePosition('R_100'));
    expect(position.segment_index).toBe(1);
    const warmups = new WarmupReader({
      capture: logs,
      catalog: await catalogOf(reader, [...live, ...batch]),
      datasets: reader,
    });
    const warmup = await warmups.prepare(strategy, Date.parse(at(0)), {
      batches: CURSORS,
      position,
    });
    expect(warmup.recordsUntilMs).toBe((T0 + 20) * 1000);
    const pending = engine.beginActivation(
      {
        api_recorded_at_utc: activationAt,
        context: {
          definition: strategy,
          evidence: EVIDENCE,
          source_schema_sha256: PROFILE.source_schema_sha256,
        },
        lifecycle_event_id: '019b76da-a800-7000-8000-0000000a0001',
        prelude: warmup.prelude,
        // El contrato pide al menos 7 días; el log sintético empieza en T0, como la serie del
        // backtest, así que antes no hay nada que aplicar.
        start: {
          execution: { cost_scale: '1', latency_ms: 1000 },
          indicators_from_utc: at(-7 * 86_400),
        },
      },
      warmup.recordsUntilMs,
    );
    expect(pending.instantMs).toBe(Date.parse(activationAt));
    const items = await collect(warmup.items);
    // Del arranque, los registros de los lotes que le tocan: el horario y la oferta, del log de los
    // horarios, y las dos cotizaciones, del dataset y del log; el rechazo de otro multiplicador, del
    // dataset, no le toca.
    expect(
      items
        .map((item) => item.input)
        .filter((input) => 'receivedAtMs' in input)
        .map((input) => `${input.kind}:${String(input.receivedAtMs - T0 * 1000)}`),
    ).toEqual(['session:-3600000', 'offer:-3600000', 'quote:-1800000', 'quote:20000']);
    for (const item of items) {
      pending.add(item);
    }
    const id = pending.finish(Date.parse(activationAt));
    written.take(engine);
    // De los lotes se leyó del log lo que está en el segmento de su cursor: los dos registros de los
    // horarios y la cotización de los 20 s; del log del símbolo, solo su cola, el segmento 1 hasta la
    // activación: su principio sale de su primer dataset.
    expect(logs.reads).toEqual([
      ...schedules.map(idOf),
      idOf(lateQuote),
      ...log.events.slice(SEGMENT, prefix.length).map(idOf),
    ]);
    feeder.feed(log.events.slice(prefix.length));
    const shadow = written
      .decisions(id)
      .filter((row: ShadowDecision) => Date.parse(row.instant_utc) < Date.parse(at(500)));
    expect(shadow.some((row) => row.decision === 'detener' && row.cause === 'data_stale')).toBe(
      true,
    );
    expect(backtest.length).toBeGreaterThan(5);
    expect(shadow.map((row) => comparable(row as unknown as Record<string, unknown>))).toEqual(
      grouped(backtest.map(comparable)),
    );
  });

  it.each([
    ['con los dos logs en PostgreSQL', true],
    ['con el primero ya vencido, solo de sus datasets', false],
  ])(
    'a través de dos logs, %s, la vista es la que da LiveSequence, con lo que retenía el primero',
    async (_name, kept) => {
      const reader = new MemoryReader();
      const first = new Log('019b76da-a800-7000-8000-1', 'R_100');
      first.opened(A, null, at(0));
      ticks(first, A, 1, 60);
      // Un cierre no pedido y la reconexión, sin el resultado de su historia: la vista retiene los
      // ticks siguientes del primer log, y los da con el primer evento del log siguiente.
      first.closed(A, at(60, 500));
      first.opened(B, A, at(70));
      ticks(first, B, 71, 90);
      const second = new Log('019b76da-a800-7000-8000-2', 'R_100');
      second.opened(C, null, at(100));
      ticks(second, C, 101, 200);
      const published = segments(first.events).map((events, index) =>
        publishLive(reader, [events], { first_segment: index, log_number: 1 }, PROFILE),
      );
      // Del segundo log solo está publicado su segmento 0.
      published.push(
        publishLive(
          reader,
          [second.events.slice(0, SEGMENT)],
          { first_segment: 0, log_number: 2 },
          PROFILE,
        ),
      );
      const logs = new MemoryLogs();
      if (kept) {
        logs.add('R_100', 1, first.events, SEGMENT);
      }
      logs.add('R_100', 2, second.events, SEGMENT);
      const end = { log_number: 2, position: 9, segment_index: 2 };

      const warmup = await new WarmupReader({
        capture: logs,
        catalog: await catalogOf(reader, published),
        datasets: reader,
      }).prepare(definitionWith(), Date.parse(at(0)), { batches: new Map(), position: end });
      const items = await collect(warmup.items);

      // Lo que da `LiveSequence` aplicando los dos logs evento a evento, con cada segmento cerrado.
      const reference = LiveSequence.empty('R_100');
      const expected: HostInput[] = [];
      for (const [logNumber, events] of [
        [1, first.events],
        [2, second.events.slice(0, 2 * SEGMENT + 10)],
      ] as const) {
        events.forEach((event, index) => {
          const place = {
            log_number: logNumber,
            position: index % SEGMENT,
            segment_index: Math.floor(index / SEGMENT),
          };
          if (place.position === 0 && place.segment_index > 0) {
            const lines = events
              .slice((place.segment_index - 1) * SEGMENT, place.segment_index * SEGMENT)
              .map((item) => `${canonicalJson(item)}\n`);
            reference.closeSegment({
              checkpoint: null,
              event_count: SEGMENT,
              log_number: logNumber,
              logical_content_sha256: sha256Hex(lines.join('')),
              segment_index: place.segment_index - 1,
            });
          }
          if (place.position === 0 && place.segment_index === 0 && logNumber === 2) {
            const size = first.events.length % SEGMENT || SEGMENT;
            const last = Math.ceil(first.events.length / SEGMENT) - 1;
            const lines = first.events
              .slice(last * SEGMENT, last * SEGMENT + size)
              .map((item) => `${canonicalJson(item)}\n`);
            reference.closeSegment({
              checkpoint: null,
              event_count: size,
              log_number: 1,
              logical_content_sha256: sha256Hex(lines.join('')),
              segment_index: last,
            });
          }
          const step = reference.apply(readOf(event, place), PROFILE);
          if (step.kind === 'applied') {
            for (const item of step.items) {
              if (item.kind === 'view') {
                expected.push(item.input);
              }
            }
          }
        });
      }
      expect(items.map((item: HostItem) => item.input)).toEqual(expected);
      // Los retenidos del primer log llegan después de que empieza el segundo.
      const firstOfSecond = expected.findIndex(
        (item) => item.kind === 'view_tick' && item.place.logNumber === 2,
      );
      expect(
        expected.some(
          (item, index) =>
            index < firstOfSecond &&
            item.kind === 'view_tick' &&
            item.place.logNumber === 1 &&
            item.instantMs >= Date.parse(at(100)),
        ),
      ).toBe(true);
      // Del log solo se leyó la cola del segundo: el principio de cada log sale de su primer dataset.
      expect(logs.reads).toHaveLength(2 * SEGMENT + 10 - SEGMENT);
    },
  );

  it('de un log vencido con un hueco entre sus datasets, no se arma', async () => {
    const reader = new MemoryReader();
    const first = new Log('019b76da-a800-7000-8000-5', 'R_100');
    first.opened(A, null, at(0));
    ticks(first, A, 1, 100);
    const second = new Log('019b76da-a800-7000-8000-6', 'R_100');
    second.opened(C, null, at(110));
    ticks(second, C, 111, 120);
    // Del primer log, ya vencido, falta el dataset del segmento 1.
    const published = segments(first.events)
      .map((events, index) =>
        publishLive(reader, [events], { first_segment: index, log_number: 1 }, PROFILE),
      )
      .filter((dataset) => dataset.first_segment !== 1);
    const logs = new MemoryLogs();
    logs.add('R_100', 2, second.events, SEGMENT);
    const warmup = await new WarmupReader({
      capture: logs,
      catalog: await catalogOf(reader, published),
      datasets: reader,
    }).prepare(definitionWith(), Date.parse(at(0)), {
      batches: new Map(),
      position: { log_number: 2, position: 5, segment_index: 0 },
    });
    await expect(collect(warmup.items)).rejects.toMatchObject({ code: 'warmup_unavailable' });
  });

  it('de los lotes, lee los datasets publicados desde el principio, salta los anteriores y no se arma con un hueco en un log vencido', async () => {
    const reader = new MemoryReader();
    const live = new Log('019b76da-a800-7000-8000-7', 'R_100').opened(A, null, at(0)).events;
    const logs = new MemoryLogs();
    logs.add('R_100', 1, live);
    // Los logs 1 de los horarios y de las cotizaciones ya vencieron: solo están sus datasets. Los
    // de las cotizaciones, del segmento 0, publicado mucho antes, y del 1.
    const schedules = publishRecords(reader, {
      segments: [[sessionFrame(DAY, 'R_100', T0 - 3600), offerFrame('R_100', T0 - 3600)]],
      sequence: 'lotes_horarios',
      symbols: ['R_100'],
    });
    const old = publishRecords(reader, {
      segments: [
        [quoteFrame({ commission: '0.36', receivedSecond: T0 - 9 * 86_400, symbol: 'R_100' })],
      ],
      sequence: 'lotes_cotizaciones',
    });
    const recent = publishRecords(reader, {
      first_segment: 1,
      segments: [
        [
          quoteFrame({ commission: '0.36', receivedSecond: T0 - 1800, symbol: 'R_100' }),
          // El rechazo del multiplicador de la versión, solo en este dataset.
          rejectionFrame({ multiplier: 100, receivedSecond: T0 - 1700, symbol: 'R_100' }),
        ],
      ],
      sequence: 'lotes_cotizaciones',
    });
    logs.add('lotes_horarios', 2, [sessionFrame(DAY, 'R_100', T0 - 300)]);
    logs.add('lotes_cotizaciones', 2, [
      quoteFrame({ commission: '0.36', receivedSecond: T0 - 600, symbol: 'R_100' }),
    ]);
    const point = {
      batches: new Map([
        [
          'lotes_horarios',
          { log_number: 2, position: 0, segment_index: 0, sequence: 'lotes_horarios' },
        ],
        [
          'lotes_cotizaciones',
          { log_number: 2, position: 0, segment_index: 0, sequence: 'lotes_cotizaciones' },
        ],
      ]),
      position: { log_number: 1, position: 0, segment_index: 0 },
    };
    const catalog = await catalogOf(
      reader,
      [schedules, old, recent],
      new Map([[old.dataset_id, (T0 - 8 * 86_400) * 1000]]),
    );
    reader.reads.length = 0;
    const warmup = await new WarmupReader({ capture: logs, catalog, datasets: reader }).prepare(
      definitionWith(),
      Date.parse(at(0)),
      point,
    );
    // El dataset publicado antes del principio, menos el día de margen, ni se abre.
    expect(reader.reads).not.toContain(old.manifest.manifest_key);
    expect(reader.reads).toContain(schedules.manifest.manifest_key);
    expect(reader.reads).toContain(recent.manifest.manifest_key);
    expect(
      (await collect(warmup.items))
        .map((item) => item.input)
        .filter((input) => 'receivedAtMs' in input)
        .map((input) => `${input.kind}:${String(input.receivedAtMs - T0 * 1000)}`),
    ).toEqual([
      'session:-3600000',
      'offer:-3600000',
      'quote:-1800000',
      'rejection:-1700000',
      'quote:-600000',
      'session:-300000',
    ]);
    // Sin el dataset del segmento 0 de las cotizaciones vencidas, lo que sigue al hueco ya no está.
    const gap = await catalogOf(reader, [schedules, recent]);
    await expect(
      new WarmupReader({ capture: logs, catalog: gap, datasets: reader }).prepare(
        definitionWith(),
        Date.parse(at(0)),
        point,
      ),
    ).rejects.toMatchObject({ code: 'warmup_unavailable' });
  });

  it('de los horarios, lee igual un dataset del perfil v1 y uno del v2, los dos con el catálogo con exponente (precisión del PR del catálogo de los horarios en ADR-0012 §7)', async () => {
    const prepared = async (profile_version: 'v1' | 'v2') => {
      const reader = new MemoryReader();
      const live = new Log('019b76da-a800-7000-8000-8', 'R_100').opened(A, null, at(0)).events;
      const logs = new MemoryLogs();
      logs.add('R_100', 1, live);
      // Los logs 1 de los horarios y de las cotizaciones ya vencieron: solo están sus datasets.
      const schedules = publishRecords(reader, {
        profile_version,
        segments: [
          [
            sessionFrame(DAY, 'R_100', T0 - 3600),
            catalogFrame(T0 - 3600),
            offerFrame('R_100', T0 - 3600),
          ],
        ],
        sequence: 'lotes_horarios',
        symbols: ['R_100'],
      });
      const quotes = publishRecords(reader, {
        segments: [
          [quoteFrame({ commission: '0.36', receivedSecond: T0 - 1800, symbol: 'R_100' })],
        ],
        sequence: 'lotes_cotizaciones',
      });
      logs.add('lotes_horarios', 2, [sessionFrame(DAY, 'R_100', T0 - 300)]);
      logs.add('lotes_cotizaciones', 2, [
        quoteFrame({ commission: '0.36', receivedSecond: T0 - 600, symbol: 'R_100' }),
      ]);
      const warmup = await new WarmupReader({
        capture: logs,
        catalog: await catalogOf(reader, [schedules, quotes]),
        datasets: reader,
      }).prepare(definitionWith(), Date.parse(at(0)), {
        batches: new Map([
          [
            'lotes_horarios',
            { log_number: 2, position: 0, segment_index: 0, sequence: 'lotes_horarios' },
          ],
          [
            'lotes_cotizaciones',
            { log_number: 2, position: 0, segment_index: 0, sequence: 'lotes_cotizaciones' },
          ],
        ]),
        position: { log_number: 1, position: 0, segment_index: 0 },
      });
      const inputs = (await collect(warmup.items))
        .map((item) => item.input)
        .filter((input) => 'receivedAtMs' in input)
        .map((input) => `${input.kind}:${String(input.receivedAtMs - T0 * 1000)}`);
      const core = (await readDatasetManifest(reader, schedules)).manifest_core;
      return { core: [core.quality_rule_version, core.incident_count], inputs };
    };
    const v1 = await prepared('v1');
    const v2 = await prepared('v2');
    // El catálogo con exponente es una incidencia con las reglas 4.0.0 del v1, y no con las 4.2.0.
    expect(v1.core).toEqual(['4.0.0', 1]);
    expect(v2.core).toEqual(['4.2.0', 0]);
    expect(v1.inputs).toEqual([
      'session:-3600000',
      'offer:-3600000',
      'quote:-1800000',
      'quote:-600000',
      'session:-300000',
    ]);
    expect(v2.inputs).toEqual(v1.inputs);
  });

  it('de los lotes, solo lo que le toca, recibido desde un día antes de los indicadores, y la cotización antes que un rechazo con su misma recepción', async () => {
    const logs = new MemoryLogs();
    logs.add(
      'R_100',
      1,
      new Log('019b76da-a800-7000-8000-4', 'R_100').opened(A, null, at(0)).events,
    );
    const old = sessionFrame(DAY, 'R_100', T0 - 2 * 86_400);
    const recent = sessionFrame(DAY, 'R_100', T0 - 3600);
    // El horario de otro mercado no le toca a la versión (`hostRecordApplies`), y no se guarda.
    const other = sessionFrame(DAY, 'frxXAUUSD', T0 - 3500);
    logs.add('lotes_horarios', 1, [old, recent, other]);
    logs.add('lotes_cotizaciones', 1, [
      // El rechazo del multiplicador de la versión, con la misma recepción que su cotización.
      rejectionFrame({ multiplier: 100, receivedSecond: T0 - 1800, symbol: 'R_100' }),
      quoteFrame({ commission: '0.36', receivedSecond: T0 - 1800, symbol: 'R_100' }),
      // La cotización de otro multiplicador no le toca.
      quoteFrame({
        commission: '0.5',
        multiplier: 400,
        receivedSecond: T0 - 1700,
        symbol: 'R_100',
      }),
    ]);
    const warmup = await new WarmupReader({
      capture: logs,
      catalog: { published: () => Promise.resolve([]) },
      datasets: reader0,
    }).prepare(definitionWith(), Date.parse(at(0)), {
      batches: new Map([
        [
          'lotes_horarios',
          { log_number: 1, position: 1, segment_index: 0, sequence: 'lotes_horarios' },
        ],
        [
          'lotes_cotizaciones',
          { log_number: 1, position: 2, segment_index: 0, sequence: 'lotes_cotizaciones' },
        ],
      ]),
      position: { log_number: 1, position: 0, segment_index: 0 },
    });
    const kinds = (await collect(warmup.items))
      .map((item) => item.input)
      .filter((input) => input.kind !== 'health' && input.kind !== 'view_tick')
      .map((input) => `${input.kind}:${String('receivedAtMs' in input ? input.receivedAtMs : 0)}`);
    expect(kinds).toEqual([
      `session:${String((T0 - 3600) * 1000)}`,
      `quote:${String((T0 - 1800) * 1000)}`,
      `rejection:${String((T0 - 1800) * 1000)}`,
    ]);
    expect(warmup.recordsUntilMs).toBe((T0 - 1800) * 1000);
  });

  it('la activación va, como mínimo, en la última recepción de los registros de su arranque, y ninguno pasa de ella', () => {
    const engine = new ShadowEngine();
    engine.follow('R_100');
    const written = new Written();
    new Feeder(engine, written).feed(
      new Log('019b76da-a800-7000-8000-3', 'R_100').opened(A, null, at(0)).events,
    );
    const strategy = definitionWith();
    const activation = {
      api_recorded_at_utc: at(1),
      context: {
        definition: strategy,
        evidence: EVIDENCE,
        source_schema_sha256: PROFILE.source_schema_sha256,
      },
      lifecycle_event_id: '019b76da-a800-7000-8000-0000000a0001',
      prelude: {
        firstMultiplierQuoted: null,
        firstOffer: null,
        firstQuote: null,
        receiptFromDay: null,
        sessions: [],
      },
      start: {
        execution: { cost_scale: '1' as const, latency_ms: 1000 },
        indicators_from_utc: at(-7 * 86_400),
      },
    };
    const pending = engine.beginActivation(activation, Date.parse(at(5)));
    expect(pending.instantMs).toBe(Date.parse(at(5)));
    // Mientras está en curso, el motor no aplica nada más.
    expect(() => {
      engine.clock(Date.parse(at(5)));
    }).toThrow(TypeError);
    const quote = (second: number): HostItem => ({
      input: {
        amount: '0.36',
        contract: { category: 'multiplier', contractType: 'MULTUP', multiplier: '100' },
        kind: 'quote',
        place: {
          logNumber: 1,
          observationId: '019b76da-a800-7000-8000-0000000b0009',
          sequence: 'lotes_cotizaciones',
        },
        receivedAtMs: Date.parse(at(second)),
        stake: '10',
        symbol: 'R_100',
      },
      instantMs: Date.parse(at(second)),
    });
    pending.add(quote(5));
    expect(() => {
      pending.add(quote(6));
    }).toThrow(RangeError);
    pending.finish(Date.parse(at(6)));
    written.take(engine);
    expect(written.rows[0]).toMatchObject({ input: 'activation', instant_utc: at(5) });
  });

  it('no se arma si los logs no llegan al principio de los indicadores, ni con un objeto alterado o un dataset de otro perfil', async () => {
    const { batch, live, log, logs, reader } = scenario();
    const catalog = await catalogOf(reader, [...live, ...batch]);
    const reader_ = new WarmupReader({ capture: logs, catalog, datasets: reader });
    const position = { log_number: 1, position: 10, segment_index: 2 };
    await expect(
      reader_.prepare(definitionWith(), Date.parse(at(-1)), { batches: CURSORS, position }),
    ).rejects.toMatchObject({ code: 'warmup_unavailable', name: 'WarmupError' });

    const corrupt = must(log.events[2 * SEGMENT + 3]);
    logs.corrupt.add(idOf(corrupt));
    const warmup = await reader_.prepare(definitionWith(), Date.parse(at(0)), {
      batches: CURSORS,
      position,
    });
    await expect(collect(warmup.items)).rejects.toBeInstanceOf(WarmupError);
    logs.corrupt.clear();

    const other: DatasetCatalog = {
      published: async (sequences) =>
        (await catalog.published(sequences)).map((item) =>
          item.sequence === 'R_100' ? { ...item, source_schema_sha256: 'f'.repeat(64) } : item,
        ),
    };
    const mismatch = await new WarmupReader({
      capture: logs,
      catalog: other,
      datasets: reader,
    }).prepare(definitionWith(), Date.parse(at(0)), { batches: CURSORS, position });
    await expect(collect(mismatch.items)).rejects.toMatchObject({
      code: 'dataset_profile_mismatch',
    });
  });
});
