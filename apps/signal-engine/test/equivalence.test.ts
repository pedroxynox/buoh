import { gunzipSync } from 'node:zlib';

import {
  BACKTEST_VERSIONS,
  deriveStrategyVersionId,
  type BacktestSpec,
  type ShadowDecision,
  type SourceEvent,
} from '@buoh/contracts';
import { prepareHost } from '@buoh/strategy-sdk';
import { describe, expect, it } from 'vitest';

import {
  MemoryResultStore,
  readDatasetManifest,
  readParts,
  runBacktests,
  type BacktestEnvironment,
  type SeriesDataset,
} from '../../backtest/src/index.js';
import { A, at, Log, MemoryReader, publishLive, T0 } from '../../backtest/test/support/datasets.js';
import {
  offerFrame,
  publishRecords,
  quoteFrame,
  rejectionFrame,
  sessionFrame,
} from '../../backtest/test/support/records.js';
import { DAY, definitionWith, must, PROFILE, ticks } from '../../backtest/test/support/scenario.js';
import { batchHostInput, ShadowEngine, type ShadowBatchRecord } from '../src/index.js';
import { EVIDENCE, Feeder, warmupOf, Written } from './support/engine.js';

// La equivalencia (ADR-0026 §3 y §12): sin entradas distintas, `shadow` da la secuencia del backtest,
// decisión a decisión, y, desde el PR 7a de su §13, sus mismas posiciones (§7). El backtest corre de
// verdad, con `runBacktests` sobre datasets sintéticos publicados como en producción; el motor lee el
// mismo log evento a evento y los mismos registros de los lotes, leídos de esos datasets.

const ENVIRONMENT: BacktestEnvironment = {
  cpu_model: 'synthetic',
  node_version: 'v24.22.0',
  packages: [{ name: '@buoh/backtest', version: '0.0.0' }],
  runner: 'vps',
};

interface Comparable {
  readonly decision: string;
  readonly cause: string;
  readonly instant_utc: string;
  readonly place: unknown;
  readonly extra: unknown;
}

function comparable(row: Record<string, unknown>): Comparable {
  const {
    cause,
    decision,
    instant_utc,
    omitted,
    place,
    position_number,
    purchase_utc,
    result_cents,
    signal_expires_utc,
  } = row;
  return {
    cause: String(cause),
    decision: String(decision),
    extra: { omitted, position_number, purchase_utc, result_cents, signal_expires_utc },
    instant_utc: String(instant_utc),
    place,
  };
}

/** Las omisiones seguidas con la misma causa, en una, como las guarda `shadow` (ADR-0026 §6). */
function grouped(rows: readonly Comparable[]): Comparable[] {
  const out: Comparable[] = [];
  for (const row of rows) {
    const last = out.at(-1);
    if (
      last !== undefined &&
      row.decision === 'omitir' &&
      last.decision === 'omitir' &&
      last.cause === row.cause &&
      JSON.stringify(last.extra) === JSON.stringify(row.extra)
    ) {
      continue;
    }
    out.push(row);
  }
  return out;
}

async function records(reader: MemoryReader, dataset: SeriesDataset): Promise<ShadowBatchRecord[]> {
  const manifest = await readDatasetManifest(reader, dataset);
  const out: ShadowBatchRecord[] = [];
  const base = { log_number: dataset.log_number, sequence: dataset.sequence };
  const has = (role: string) =>
    manifest.manifest_core.logical_artifacts.some(
      (artifact) => artifact.role === role && artifact.record_count > 0,
    );
  if (has('trading_sessions')) {
    for await (const part of readParts(reader, manifest, 'trading_sessions')) {
      out.push(
        ...part.records.map((record) => ({
          ...base,
          record,
          record_class: 'trading_session' as const,
        })),
      );
    }
  }
  if (has('contract_offers')) {
    for await (const part of readParts(reader, manifest, 'contract_offers')) {
      out.push(
        ...part.records.map((record) => ({
          ...base,
          record,
          record_class: 'contract_offer' as const,
        })),
      );
    }
  }
  if (has('contract_quotes')) {
    for await (const part of readParts(reader, manifest, 'contract_quotes')) {
      out.push(
        ...part.records.map((record) => ({
          ...base,
          record,
          record_class: 'contract_quote' as const,
        })),
      );
    }
  }
  if (has('quality_incidents')) {
    for await (const part of readParts(reader, manifest, 'quality_incidents')) {
      for (const record of part.records) {
        if (record.incident_type === 'contract_rejected') {
          out.push({ ...base, record, record_class: 'contract_rejected' });
        }
      }
    }
  }
  return out;
}

describe('shadow y el backtest (ADR-0026 §3 y §12)', { timeout: 60_000 }, () => {
  it('sin entradas distintas, shadow da las decisiones del backtest, en su orden', async () => {
    const reader = new MemoryReader();
    const log = new Log('019b76da-a800-7000-8000-0', 'R_100');
    log.opened(A, null, at(0, 500));
    // Un silencio de 15 s con la conexión abierta: los datos viejos la detienen con el paso del
    // tiempo en su plazo, y vuelve sola con el tick siguiente.
    ticks(log, A, 1, 200);
    ticks(log, A, 216, 300);
    const first = log.events.length;
    ticks(log, A, 301, 600);
    const live = [
      publishLive(
        reader,
        [log.events.slice(0, first)],
        { first_segment: 0, log_number: 1 },
        PROFILE,
      ),
      publishLive(reader, [log.events.slice(first)], { first_segment: 1, log_number: 1 }, PROFILE),
    ];
    const schedules = publishRecords(reader, {
      segments: [[sessionFrame(DAY, 'R_100', T0 - 3600), offerFrame('R_100', T0 - 3600)]],
      sequence: 'lotes_horarios',
      symbols: ['R_100'],
    });
    const quotes = publishRecords(reader, {
      segments: [
        [
          quoteFrame({ commission: '0.36', receivedSecond: T0 - 1800, symbol: 'R_100' }),
          rejectionFrame({ multiplier: 400, receivedSecond: T0 - 1700, symbol: 'R_100' }),
        ],
      ],
      sequence: 'lotes_cotizaciones',
    });
    const strategy = definitionWith();
    const spec: BacktestSpec = {
      execution: { cost_scale: '1', latency_ms: 1000 },
      indicators_from_utc: at(0),
      schema_version: '1.0.0',
      series: [
        { dataset_ids: live.map((item) => item.dataset_id), sequence: 'R_100' },
        { dataset_ids: [quotes.dataset_id], sequence: 'lotes_cotizaciones' },
        { dataset_ids: [schedules.dataset_id], sequence: 'lotes_horarios' },
      ],
      strategy_version_id: deriveStrategyVersionId(strategy),
      versions: { ...BACKTEST_VERSIONS },
      window_from_utc: at(60),
      window_to_utc: at(500),
    };
    const store = new MemoryResultStore();
    const [output] = await runBacktests({
      backtests: [{ definition: strategy, spec }],
      datasets: [...live, quotes, schedules],
      environment: ENVIRONMENT,
      reader,
      store,
    });
    const result = must(output?.result);
    expect(result.error_code).toBeNull();
    const rowsOf = (partClass: 'decisions' | 'positions') =>
      result.parts
        .filter((part) => part.part_class === partClass)
        .flatMap((part) =>
          gunzipSync(must(store.objects.get(part.object_sha256)))
            .toString('utf8')
            .split('\n')
            .slice(0, -1)
            .map((line) => JSON.parse(line) as Record<string, unknown>),
        );
    const backtest = rowsOf('decisions').filter(
      (row) => Date.parse(String(row['instant_utc'])) < Date.parse(at(500)),
    );

    // El motor: lo aplicado antes de la activación, el arranque, y el resto evento a evento.
    const batch = [...(await records(reader, schedules)), ...(await records(reader, quotes))];
    const engine = new ShadowEngine();
    engine.follow('R_100');
    const written = new Written();
    const feeder = new Feeder(engine, written, { segmentEvents: first });
    const isBefore = (event: SourceEvent) =>
      Date.parse(
        event.kind === 'raw_source_frame' ? event.received_at_utc : event.occurred_at_utc,
      ) < Date.parse(at(59, 999));
    const prefix = log.events.filter(isBefore);
    feeder.feed(prefix);
    const activationAt = at(59, 999);
    const id = engine.activate(
      {
        api_recorded_at_utc: activationAt,
        context: {
          definition: strategy,
          evidence: EVIDENCE,
          source_schema_sha256: PROFILE.source_schema_sha256,
        },
        lifecycle_event_id: '019b76da-a800-7000-8000-0000000a0001',
        prelude: prepareHost(strategy, batch.map(batchHostInput)),
        start: {
          execution: { cost_scale: '1', latency_ms: 1000 },
          indicators_from_utc: at(-7 * 86_400),
        },
      },
      warmupOf(batch, prefix, PROFILE),
      Date.parse(activationAt),
    );
    written.take(engine);
    feeder.feed(log.events.slice(prefix.length));
    const shadow = written
      .decisions(id)
      .filter((row: ShadowDecision) => Date.parse(row.instant_utc) < Date.parse(at(500)));
    // Sin entradas distintas: solo la activación y los pasos del tiempo, en los plazos del backtest.
    expect(new Set(written.inputs(id).map((row) => row.input))).toEqual(
      new Set(['activation', 'time']),
    );
    expect(shadow.some((row) => row.decision === 'detener' && row.cause === 'data_stale')).toBe(
      true,
    );
    expect(backtest.length).toBeGreaterThan(5);
    expect(shadow.map((row) => comparable(row as unknown as Record<string, unknown>))).toEqual(
      grouped(backtest.map(comparable)),
    );

    // Las posiciones (§7): las del backtest que no liquidó el cierre de la ventana, con los mismos
    // campos, salvo los números de sus decisiones, que en shadow son los de la cadena, y lo que solo
    // tiene shadow: la versión, las filas de sus decisiones y la señal de su entrar.
    const closed = new Set(
      shadow.filter((row) => row.decision === 'liquidar').map((row) => row.chain_number),
    );
    const positions = written.positions.filter((item) => closed.has(item.close_decision_number));
    const common = (row: Record<string, unknown>) =>
      Object.fromEntries(
        Object.entries(row).filter(
          ([key]) =>
            ![
              'close_decision_number',
              'close_row_sha256',
              'entry_decision_number',
              'entry_row_sha256',
              'signal_id',
              'strategy_version_id',
            ].includes(key),
        ),
      );
    expect(positions.length).toBeGreaterThan(0);
    expect(positions.map((item) => common(item as unknown as Record<string, unknown>))).toEqual(
      rowsOf('positions')
        .filter((row) => row['liquidated_at_window_close'] === false)
        .map(common),
    );
    for (const position of positions) {
      const entry = must(shadow.find((row) => row.chain_number === position.entry_decision_number));
      expect(entry).toMatchObject({ decision: 'entrar', row_sha256: position.entry_row_sha256 });
      expect(
        written.signals.find((item) => item.signal_id === position.signal_id)?.decision,
      ).toEqual({ chain_number: entry.chain_number, row_sha256: entry.row_sha256 });
    }
  });
});
