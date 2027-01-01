import { deriveShadowRowSha256, type ShadowChainRow, type SourceEvent } from '@buoh/contracts';
import { describe, expect, it } from 'vitest';

import { readDatasetManifest, readParts, type SeriesDataset } from '../../backtest/src/index.js';
import { MemoryReader, publishLive } from '../../backtest/test/support/datasets.js';
import {
  offerFrame,
  publishRecords,
  quoteFrame,
  rejectionFrame,
  sessionFrame,
} from '../../backtest/test/support/records.js';
import { DAY, definitionWith } from '../../backtest/test/support/scenario.js';
import { ShadowEngine, type BatchCursor, type ShadowBatchRecord } from '../src/index.js';
import {
  decisionsReplayCommand,
  parseReplayArgs,
  replayDecisions,
  ReplayUsageError,
  WarmupReader,
  type RecordedVersion,
  type ReplayDeps,
} from '../src/servicio.js';
import {
  A,
  at,
  EVIDENCE,
  Feeder,
  Log,
  must,
  PROFILE,
  T0,
  ticks,
  Written,
} from './support/engine.js';
import { catalogOf, MemoryLogs } from './support/logs.js';

/**
 * `decisions:replay` (ADR-0026 §9 y §12, «La equivalencia y la réplica»; PR 8 de su §13;
 * `F2-REPLAY-001`): una versión que corrió en vivo sobre el log se vuelve a armar solo con los
 * datasets publicados, y su cadena sale igual, fila a fila; se detectan una fila alterada, un plazo
 * falso o que falta y un registro de los lotes que no está en su dataset; lo que todavía no está
 * publicado espera su dataset; y un dato tardío no cambia las decisiones anteriores. Sin red, base ni
 * reloj; ningún precio es de Deriv.
 */

const SEGMENT = 40;
const WEEK = 7 * 86_400;
const NOW = Date.parse('2026-02-01T00:00:00.000Z');
/** La captura ya no tiene los logs: la réplica solo lee sus datasets. */
const NO_CAPTURE: ReplayDeps['capture'] = {
  logs: () => Promise.resolve([]),
  rowsAfter: () => Promise.resolve([]),
};

function segments(events: readonly SourceEvent[], size = SEGMENT): SourceEvent[][] {
  const out: SourceEvent[][] = [];
  for (let start = 0; start < events.length; start += size) {
    out.push(events.slice(start, start + size));
  }
  return out;
}

const instantOf = (event: SourceEvent): number =>
  Date.parse(event.kind === 'raw_source_frame' ? event.received_at_utc : event.occurred_at_utc);

/** El final del período de las pruebas: el log sigue hasta los 1100 s. */
const TO = at(1000);

/** Los últimos segmentos del log que se quitan para que el final del período espere: unos 320 s. */
const TAIL = 8;

/** Las filas hasta el final del período. */
const upTo = (rows: readonly ShadowChainRow[]): ShadowChainRow[] =>
  rows.filter((row) => row.instant_utc <= TO);

/** Vuelve a numerar y encadenar las filas desde la primera, con el hash de cada una. */
function rechain(rows: readonly ShadowChainRow[]): ShadowChainRow[] {
  const out: ShadowChainRow[] = [];
  for (const [index, row] of rows.entries()) {
    const draft = {
      ...row,
      chain_number: index,
      previous_row_sha256: out.at(-1)?.row_sha256 ?? null,
      row_sha256: '',
    } as ShadowChainRow;
    out.push({ ...draft, row_sha256: deriveShadowRowSha256(draft) });
  }
  return out;
}

/**
 * Un log de R_100 que empieza una semana antes, con su conexión, y después ticks con un silencio de
 * 15 s, hasta los 1100 s, en segmentos de 40 eventos publicados uno a uno; los horarios en `lotes_horarios`; y, en
 * `lotes_cotizaciones`, una cotización y un rechazo en su segmento 0 y otra cotización, a los 20 s,
 * en su segmento 1. La versión se activa a los 60 s, con los cursores de los lotes después de sus
 * segmentos 0, así que la cotización de los 20 s llega después, como una entrada de la cadena. Con
 * `sameSegment`, esa cotización llega a los 70 s, en el segmento 0 de las cotizaciones, después del
 * cursor. Con segmentos de 30 eventos, la activación va en el último de su segmento. Con
 * `lateSecond`, la cotización tardía llega en ese segundo, y con `retireSecond`, la versión se retira.
 */
async function scenario(
  sameSegment = false,
  segment = SEGMENT,
  options: { readonly lateSecond?: number; readonly retireSecond?: number } = {},
) {
  const reader = new MemoryReader();
  const log = new Log('019b76da-a800-7000-8000-0', 'R_100');
  log.opened(A, null, at(-WEEK - 60));
  ticks(log, A, 1, 200);
  ticks(log, A, 216, 1100);
  const live = segments(log.events, segment).map((events, index) =>
    publishLive(reader, [events], { first_segment: index, log_number: 1 }, PROFILE),
  );
  const schedules = [sessionFrame(DAY, 'R_100', T0 - 3600), offerFrame('R_100', T0 - 3600)];
  const quotes = [
    quoteFrame({ commission: '0.36', receivedSecond: T0 - 1800, symbol: 'R_100' }),
    rejectionFrame({ multiplier: 400, receivedSecond: T0 - 1700, symbol: 'R_100' }),
  ];
  const lateSecond = options.lateSecond ?? (sameSegment ? 70 : 20);
  const lateQuote = quoteFrame({
    commission: '0.36',
    receivedSecond: T0 + lateSecond,
    symbol: 'R_100',
  });
  const batch: SeriesDataset[] = [
    publishRecords(reader, {
      segments: [schedules],
      sequence: 'lotes_horarios',
      symbols: ['R_100'],
    }),
    ...(sameSegment
      ? [
          publishRecords(reader, {
            segments: [[...quotes, lateQuote]],
            sequence: 'lotes_cotizaciones',
          }),
        ]
      : [
          publishRecords(reader, { segments: [quotes], sequence: 'lotes_cotizaciones' }),
          publishRecords(reader, {
            first_segment: 1,
            segments: [[lateQuote]],
            sequence: 'lotes_cotizaciones',
          }),
        ]),
  ];
  const logs = new MemoryLogs();
  logs.add('R_100', 1, log.events, segment);
  logs.add('lotes_horarios', 1, schedules, 2);
  logs.add('lotes_cotizaciones', 1, [...quotes, lateQuote], sameSegment ? 3 : 2);
  const cursors = new Map<string, BatchCursor>([
    [
      'lotes_horarios',
      { log_number: 1, position: 1, segment_index: 0, sequence: 'lotes_horarios' },
    ],
    [
      'lotes_cotizaciones',
      { log_number: 1, position: 1, segment_index: 0, sequence: 'lotes_cotizaciones' },
    ],
  ]);
  const manifest = await readDatasetManifest(reader, must(batch.at(-1)));
  let late: ShadowBatchRecord | null = null;
  for await (const part of readParts(reader, manifest, 'contract_quotes')) {
    const record = must(part.records.at(-1));
    late = {
      log_number: 1,
      record,
      record_class: 'contract_quote',
      sequence: 'lotes_cotizaciones',
    };
  }

  // En vivo: el motor aplica el log, activa la versión con el arranque de `WarmupReader`, del log y
  // de los datasets, y recibe la cotización de los 20 s cuando llega.
  const strategy = definitionWith();
  const context = {
    definition: strategy,
    evidence: EVIDENCE,
    source_schema_sha256: PROFILE.source_schema_sha256,
  };
  const engine = new ShadowEngine();
  engine.follow('R_100');
  const written = new Written();
  const feeder = new Feeder(engine, written, { segmentEvents: segment });
  const activationAt = at(59, 999);
  const indicatorsFrom = at(-WEEK - 60);
  const prefix = log.events.filter((event) => instantOf(event) < Date.parse(activationAt));
  feeder.feed(prefix);
  const position = must(engine.sequencePosition('R_100'));
  const warmup = await new WarmupReader({
    capture: logs,
    catalog: await catalogOf(reader, [...live, ...batch]),
    datasets: reader,
  }).prepare(strategy, Date.parse(indicatorsFrom), { batches: cursors, position });
  const pending = engine.beginActivation(
    {
      api_recorded_at_utc: activationAt,
      context,
      lifecycle_event_id: '019b76da-a800-7000-8000-0000000a0001',
      prelude: warmup.prelude,
      start: {
        execution: { cost_scale: '1', latency_ms: 1000 },
        indicators_from_utc: indicatorsFrom,
      },
    },
    warmup.recordsUntilMs,
  );
  for await (const item of warmup.items) {
    pending.add(item);
  }
  const id = pending.finish(Date.parse(activationAt));
  written.take(engine);
  const rest = log.events.slice(prefix.length);
  const beforeLate = rest.filter((event) => instantOf(event) < (T0 + lateSecond) * 1000);
  feeder.feed(beforeLate);
  engine.applyBatch(must(late), (T0 + lateSecond) * 1000 + 50);
  written.take(engine);
  const after = rest.slice(beforeLate.length);
  const retireSecond = options.retireSecond;
  if (retireSecond === undefined) {
    feeder.feed(after);
  } else {
    const beforeRetirement = after.filter((event) => instantOf(event) < (T0 + retireSecond) * 1000);
    feeder.feed(beforeRetirement);
    engine.applyAction(
      id,
      {
        api_recorded_at_utc: at(retireSecond),
        kind: 'retirement',
        lifecycle_event_id: '019b76da-a800-7000-8000-0000000a0002',
      },
      (T0 + retireSecond) * 1000 + 50,
    );
    written.take(engine);
    feeder.feed(after.slice(beforeRetirement.length));
  }

  const rows = written.of(id);
  const batchRow = must(rows.find((row) => 'input' in row && row.input === 'batch_record'));
  const recorded: RecordedVersion = {
    activation: { batches: cursors, context },
    batchEvents: new Map([
      [
        batchRow.chain_number,
        sameSegment ? { position: 2, segment_index: 0 } : { position: 0, segment_index: 1 },
      ],
    ]),
    rows,
    strategy_version_id: id,
  };
  return { batch, batchRow, id, live, reader, recorded };
}

type Scenario = Awaited<ReturnType<typeof scenario>>;

async function replay(
  input: Scenario,
  recorded: RecordedVersion = input.recorded,
  datasets: readonly SeriesDataset[] = [...input.live, ...input.batch],
  period = { fromUtc: at(-WEEK - 60), toUtc: TO },
) {
  return replayDecisions(period, {
    capture: NO_CAPTURE,
    catalog: await catalogOf(input.reader, datasets),
    datasets: input.reader,
    now: () => NOW,
    source: {
      recorded: () => Promise.resolve(recorded),
      versionsIn: () => Promise.resolve([recorded.strategy_version_id]),
    },
  });
}

describe('decisions:replay (PR 8 de ADR-0026 §13)', { timeout: 60_000 }, () => {
  it('desde los datasets publicados, la cadena sale igual, fila a fila', async () => {
    const input = await scenario();
    const rows = input.recorded.rows;
    const decisions = rows.filter((row) => 'decision' in row);
    expect(decisions.length).toBeGreaterThan(5);
    expect(rows.some((row) => 'input' in row && row.input === 'time')).toBe(true);
    const report = await replay(input);
    expect(report.status).toBe('matched');
    expect(report.api_actions_checked_with).toBe('engine_rows');
    const [version] = report.versions;
    expect(report.covers_period).toBe(true);
    expect(version).toMatchObject({
      covers_period: true,
      decisions: { matched: upTo(decisions).length, mismatched: 0, pending: 0 },
      divergence: null,
      rows: { matched: upTo(rows).length, mismatched: 0, pending: 0 },
      status: 'matched',
      strategy_version_id: input.id,
    });
  });

  it('con el cursor de los lotes dentro de un segmento, el arranque no lleva lo que la cadena aplicó después', async () => {
    const input = await scenario(true);
    const report = await replay(input);
    expect(report.status).toBe('matched');
    expect(must(report.versions[0]).rows).toEqual({
      matched: upTo(input.recorded.rows).length,
      mismatched: 0,
      pending: 0,
    });
  });

  it('con la activación en el último evento de su segmento, el segmento se cierra una sola vez', async () => {
    const input = await scenario(false, 30);
    const activation = must(input.recorded.rows[0]);
    expect(activation.log_position).toMatchObject({ position: 29, segment_index: 1 });
    const report = await replay(input);
    expect(report.status).toBe('matched');
    expect(must(report.versions[0]).rows.mismatched).toBe(0);
  });

  it('sin los datasets del log de un cursor de los lotes, la versión espera, no sale distinta', async () => {
    const input = await scenario();
    const report = await replay(input, input.recorded, [...input.live, must(input.batch[0])]);
    expect(report.status).toBe('matched');
    expect(report.versions[0]).toMatchObject({
      rows: { matched: 0, mismatched: 0, pending: upTo(input.recorded.rows).length },
      status: 'pending',
    });
  });

  it('una fila que falta al final del período, o después de la última registrada, sale distinta', async () => {
    const input = await scenario();
    const rows = input.recorded.rows;
    const index = rows.findIndex(
      (row, at_) => at_ > input.batchRow.chain_number && 'decision' in row,
    );
    expect(index).toBeGreaterThan(0);
    const removed = must(rows[index]);
    const middle = rechain(rows.filter((_row, at_) => at_ !== index));
    const cut = await replay(input, { ...input.recorded, rows: middle }, undefined, {
      fromUtc: at(-WEEK - 60),
      toUtc: removed.instant_utc,
    });
    expect(cut.status).toBe('mismatched');
    expect(must(cut.versions[0]).divergence?.chain_number).toBe(index);
    const last = await replay(input, { ...input.recorded, rows: rows.slice(0, -1) }, undefined, {
      fromUtc: at(-WEEK - 60),
      toUtc: at(1200),
    });
    expect(last.status).toBe('mismatched');
    expect(must(last.versions[0]).divergence).toMatchObject({
      chain_number: rows.length - 1,
      reason: 'not_recorded',
      recorded_row_sha256: null,
      replayed_row_sha256: must(rows.at(-1)).row_sha256,
    });
    expect(must(last.versions[0]).rows).toEqual({
      matched: rows.length - 1,
      mismatched: 1,
      pending: 0,
    });
  });

  it('cuenta solo las filas del período, aunque compare desde la activación', async () => {
    const input = await scenario();
    const report = await replay(input, input.recorded, undefined, {
      fromUtc: at(100),
      toUtc: at(300),
    });
    const inside = input.recorded.rows.filter(
      (row) => row.instant_utc >= at(100) && row.instant_utc <= at(300),
    );
    expect(report.status).toBe('matched');
    expect(report.rows).toEqual({ matched: inside.length, mismatched: 0, pending: 0 });
  });

  it.each([
    [
      'una fila alterada',
      (rows: ShadowChainRow[], index: number) =>
        rows.map((row, at_) =>
          at_ === index
            ? ({ ...row, instant_utc: rows[index - 1]?.instant_utc } as ShadowChainRow)
            : row,
        ),
      'decision',
    ],
    [
      'un plazo que falta',
      (rows: ShadowChainRow[], index: number) => rows.filter((_row, at_) => at_ !== index),
      'time',
    ],
    [
      'un plazo falso',
      (rows: ShadowChainRow[], index: number) =>
        rows.map((row, at_) =>
          at_ === index
            ? {
                ...row,
                instant_utc: new Date(Date.parse(row.instant_utc) - 1).toISOString(),
              }
            : row,
        ),
      'time',
    ],
  ])('detecta %s: desde ella, las filas no coinciden', async (_name, change, kind) => {
    const input = await scenario();
    const rows = input.recorded.rows;
    const index = rows.findIndex(
      (row, at_) =>
        at_ > 0 && (kind === 'time' ? 'input' in row && row.input === 'time' : 'decision' in row),
    );
    expect(index).toBeGreaterThan(0);
    const changed = rechain(change([...rows], index));
    const batchIndex = changed.findIndex((row) => 'input' in row && row.input === 'batch_record');
    const batchEvents = new Map([[batchIndex, { position: 0, segment_index: 1 }]]);
    const report = await replay(input, { ...input.recorded, batchEvents, rows: changed });
    expect(report.status).toBe('mismatched');
    const version = must(report.versions[0]);
    expect(version.status).toBe('mismatched');
    expect(version.divergence?.chain_number).toBe(index);
    expect(version.divergence?.recorded_row_sha256).toBe(must(changed[index]).row_sha256);
    expect(version.rows.matched).toBe(index);
    expect(version.rows.mismatched).toBe(upTo(changed).length - index);
  });

  it('detecta un registro de los lotes que no está en el dataset de su segmento', async () => {
    const input = await scenario();
    const number = input.batchRow.chain_number;
    const report = await replay(input, {
      ...input.recorded,
      batchEvents: new Map([[number, { position: 0, segment_index: 0 }]]),
    });
    const version = must(report.versions[0]);
    expect(report.status).toBe('mismatched');
    expect(version.divergence).toMatchObject({
      chain_number: number,
      reason: 'batch_record_not_in_dataset',
      replayed_row_sha256: null,
    });
    expect(version.rows.matched).toBe(number);
  });

  it('detecta un registro de los lotes recibido después del instante de su entrada', async () => {
    const input = await scenario();
    const number = input.batchRow.chain_number;
    const rows = rechain(
      input.recorded.rows.map((row) =>
        row.chain_number === number ? { ...row, instant_utc: at(19, 999) } : row,
      ),
    );
    const version = must((await replay(input, { ...input.recorded, rows })).versions[0]);
    expect(version.divergence).toMatchObject({
      chain_number: number,
      reason: 'batch_record_after_instant',
    });
  });

  it('tras una fila distinta, también las que esperan su dataset cuentan como distintas', async () => {
    const input = await scenario(false, SEGMENT, { lateSecond: 90 });
    const number = input.batchRow.chain_number;
    const rows = input.recorded.rows;
    // Una fila entre la activación y la cotización tardía, un milisegundo antes.
    const index = 1;
    expect(number).toBeGreaterThan(index);
    const changed = rechain(
      rows.map((row, at_) =>
        at_ === index
          ? {
              ...row,
              instant_utc: new Date(Date.parse(row.instant_utc) - 1).toISOString(),
            }
          : row,
      ),
    );
    // Sin el dataset de la cotización tardía, lo de después de ella esperaría su dataset.
    const report = await replay(input, { ...input.recorded, rows: changed }, [
      ...input.live,
      ...input.batch.slice(0, 2),
    ]);
    expect(must(report.versions[0]).rows).toEqual({
      matched: index,
      mismatched: upTo(rows).length - index,
      pending: 0,
    });
  });

  it('una retirada reproducida cubre el período; detrás de un registro sin publicar, no', async () => {
    const input = await scenario(false, SEGMENT, { retireSecond: 700 });
    const last = must(input.recorded.rows.at(-1));
    expect(last).toMatchObject({ input: 'retirement' });
    // Los datasets llegan más allá de la retirada, pero no hasta el final del período.
    const retired = await replay(input, input.recorded, [
      ...input.live.slice(0, -TAIL),
      ...input.batch,
    ]);
    expect(retired.status).toBe('matched');
    expect(retired.versions[0]).toMatchObject({
      covers_period: true,
      rows: { matched: input.recorded.rows.length, mismatched: 0, pending: 0 },
    });
    const behind = await replay(input, input.recorded, [
      ...input.live.slice(0, -TAIL),
      ...input.batch.slice(0, 2),
    ]);
    expect(behind.versions[0]).toMatchObject({ covers_period: false, status: 'matched' });
    expect(behind.covers_period).toBe(false);
  });

  it('un hueco en los datasets de un log vencido después de la activación para la réplica ahí', async () => {
    const input = await scenario();
    const report = await replay(input, input.recorded, [
      ...input.live.slice(0, 10),
      ...input.live.slice(11),
      ...input.batch,
    ]);
    const version = must(report.versions[0]);
    expect(report.status).toBe('matched');
    expect(version.status).toBe('matched');
    expect(version.covers_period).toBe(false);
    expect(version.rows.mismatched).toBe(0);
    expect(version.rows.matched).toBeGreaterThan(input.batchRow.chain_number);
    expect(version.rows.pending).toBeGreaterThan(0);
  });

  it('lo que todavía no está publicado espera su dataset, y un dato tardío no cambia lo anterior', async () => {
    const input = await scenario();
    const number = input.batchRow.chain_number;
    // Sin el dataset de la cotización de los 20 s: lo anterior coincide igual, y desde ella espera.
    const withoutLate = await replay(input, input.recorded, [
      ...input.live,
      ...input.batch.slice(0, 2),
    ]);
    const version = must(withoutLate.versions[0]);
    expect(withoutLate.status).toBe('matched');
    expect(version.rows).toEqual({
      matched: number,
      mismatched: 0,
      pending: upTo(input.recorded.rows).length - number,
    });
    // Sin los últimos segmentos del log: lo de después de los publicados espera su dataset.
    const withoutTail = await replay(input, input.recorded, [
      ...input.live.slice(0, -TAIL),
      ...input.batch,
    ]);
    const tail = must(withoutTail.versions[0]);
    expect(withoutTail.status).toBe('matched');
    expect(tail.rows.mismatched).toBe(0);
    expect(tail.rows.pending).toBeGreaterThan(0);
    expect(tail.rows.matched).toBeGreaterThan(number);
    expect(tail.covers_period).toBe(false);
    // Lo mismo si el motor dejó de escribir donde acaban los datasets: nada queda por comparar, pero
    // el final del período no se reprodujo.
    const matchedRows = tail.rows.matched;
    const stopped = await replay(
      input,
      { ...input.recorded, rows: input.recorded.rows.slice(0, matchedRows) },
      [...input.live.slice(0, -TAIL), ...input.batch],
    );
    expect(stopped.status).toBe('matched');
    expect(stopped.covers_period).toBe(false);
    expect(stopped.versions[0]).toMatchObject({
      covers_period: false,
      rows: { matched: matchedRows, mismatched: 0, pending: 0 },
    });
    expect(Date.parse(String(stopped.versions[0]?.reproduced_until_utc))).toBeLessThan(
      Date.parse(at(1000)),
    );
  });

  it('un dataset de otro perfil después de la activación deja la versión sin poder armarse', async () => {
    const input = await scenario();
    const catalog = await catalogOf(input.reader, [...input.live, ...input.batch]);
    const other = must(input.live[10]).dataset_id;
    const report = await replayDecisions(
      { fromUtc: at(-WEEK - 60), toUtc: TO },
      {
        capture: NO_CAPTURE,
        catalog: {
          published: async (sequences) =>
            (await catalog.published(sequences)).map((item) =>
              item.dataset_id === other
                ? { ...item, quality_profile_sha256: 'f'.repeat(64) }
                : item,
            ),
        },
        datasets: input.reader,
        now: () => NOW,
        source: {
          recorded: () => Promise.resolve(input.recorded),
          versionsIn: () => Promise.resolve([input.id]),
        },
      },
    );
    expect(report.status).toBe('mismatched');
    expect(report.versions[0]).toMatchObject({
      reason: 'dataset_profile_mismatch',
      status: 'unavailable',
    });
  });

  it('sin la activación guardada o con otra definición, la versión no se puede armar', async () => {
    const input = await scenario();
    const missing = await replay(input, { ...input.recorded, activation: null });
    expect(missing.status).toBe('mismatched');
    expect(missing.versions[0]).toMatchObject({
      reason: 'activation_state_missing',
      status: 'unavailable',
    });
    const activation = must(input.recorded.activation);
    const other = await replay(input, {
      ...input.recorded,
      activation: {
        ...activation,
        context: {
          ...activation.context,
          definition: definitionWith({ quality_profile_id: 'otro-perfil-1.0.0' }),
        },
      },
    });
    expect(other.versions[0]).toMatchObject({
      reason: 'definition_mismatch',
      status: 'unavailable',
    });
  });

  it('el comando: su uso, su configuración y su código de salida', async () => {
    expect(parseReplayArgs(['--from', at(0), '--to', at(1), '--json'])).toEqual({
      fromUtc: at(0),
      toUtc: at(1),
    });
    for (const argv of [
      ['--from', at(0)],
      ['--from', 'ayer', '--to', at(1)],
      ['--from', at(1), '--to', at(0)],
      ['--desde', at(0)],
    ]) {
      expect(() => parseReplayArgs(argv)).toThrow(ReplayUsageError);
    }
    const input = await scenario();
    const env = {
      BUOH_DEPLOYMENT_ENVIRONMENT: 'test',
      BUOH_POSTGRES_PASSWORD: 'x',
      BUOH_S3_ACCESS_KEY_ID: 'x',
      BUOH_S3_SECRET_ACCESS_KEY: 'x',
    };
    const argv = ['--from', at(-WEEK - 60), '--to', at(1000), '--json'];
    const open = async (recorded: RecordedVersion) => {
      const catalog = await catalogOf(input.reader, [...input.live, ...input.batch]);
      return () => ({
        capture: NO_CAPTURE,
        catalog,
        close: () => Promise.resolve(),
        datasets: input.reader,
        now: () => NOW,
        source: {
          recorded: () => Promise.resolve(recorded),
          versionsIn: () => Promise.resolve([recorded.strategy_version_id]),
        },
      });
    };
    const deps = { maxRssBytes: () => 1, open: await open(input.recorded) };
    const usage = await decisionsReplayCommand(['--from', 'ayer'], env, deps);
    expect(usage.exitCode).toBe(2);
    const config = await decisionsReplayCommand(argv, {}, deps);
    expect(config.exitCode).toBe(2);
    expect(config.line).not.toContain('x');
    const good = await decisionsReplayCommand(argv, env, deps);
    expect(good.exitCode).toBe(0);
    expect(JSON.parse(good.line)).toMatchObject({ max_rss_bytes: 1, status: 'matched' });
    const bad = await decisionsReplayCommand(argv, env, {
      ...deps,
      open: await open({ ...input.recorded, activation: null }),
    });
    expect(bad.exitCode).toBe(1);
    const broken = await decisionsReplayCommand(argv, env, {
      ...deps,
      open: () => {
        throw new Error('secreto');
      },
    });
    expect(broken.exitCode).toBe(1);
    expect(broken.line).not.toContain('secreto');
  });
});
