import { historyRecoveryResultSchema, sha256Hex, type SourceEvent } from '@buoh/contracts';
import { describe, expect, it } from 'vitest';

import {
  CommitOutcomeUnknownError,
  contentKey,
  DATASETS_PREFIX,
  InMemoryObjectStore,
  InMemorySourceLogStore,
  LogIntegrityError,
  LogReadError,
  logLocation,
  logReader,
  PublicationConflictError,
  PublicationError,
  PublicationLimitError,
  publicationFailure,
  publishDatasetCommand,
  R_100_SEQUENCE,
  replayDataset,
  type CaptureLog,
  type PublicationStores,
  type PublishCommandDependencies,
} from '../src/index.js';
import { derivLogProfileRow, type LogQualityProfileRow } from '../src/deriv/log-profile.js';
import { createDerivPublicationProfile, DERIV_SOURCE } from '../src/deriv/profile.js';
import { SOURCE_SCHEMA_ENTRY } from '../src/deriv/schema-release.js';
import { buildRawSourceFrame } from '../src/ingestion/raw-first-ingestor.js';
import { GOLD_SEQUENCE, type LogSequence } from '../src/successive-logs.js';
import { syntheticSchemas } from './support/connection-harness.js';
import { syntheticSchemaArchive } from './support/deriv-fixtures.js';
import {
  MemoryDatasetStore,
  MemoryObjectStore,
  MemoryOperationalStore,
} from './support/memory-stores.js';
import { liveEvents, writeLiveLog, type LiveConnection } from './support/live-log.js';

// `datasets:publish` (ADR-0020 §7 y §8; PR 3c de su §13), sin red, reloj real ni azar: los logs
// sucesivos en almacenes en memoria, escritos con el `SourceEventLog` del worker, y `buoh_datasets`
// en memoria. Las expectativas salen de §7 y §8: como mucho un dataset por ejecución, del log de
// menor número que no venció, tiene uno pendiente y no está detenido; una línea JSON con
// `published`, `nothing_due` o `failed`.

const fixture = syntheticSchemaArchive();
const profile = createDerivPublicationProfile({ schemas: syntheticSchemas(), symbol: 'R_100' });
const profileV2 = createDerivPublicationProfile({
  schemas: syntheticSchemas(),
  symbol: 'R_100',
  version: 'v2',
});
const goldProfile = createDerivPublicationProfile({
  schemas: syntheticSchemas(),
  symbol: 'frxXAUUSD',
});
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = Date.parse('2026-11-10T00:00:30.000Z');
const ENV = {
  BUOH_DEPLOYMENT_ENVIRONMENT: 'production',
  BUOH_POSTGRES_PASSWORD: 'sintetica-0123456789',
  BUOH_POSTGRES_SSLMODE: 'verify-full',
  BUOH_POSTGRES_USER: 'buoh_publicacion',
  BUOH_S3_ACCESS_KEY_ID: 'sintetica',
  BUOH_S3_BUCKET: 'buoh-captura',
  BUOH_S3_SECRET_ACCESS_KEY: 'sintetica',
};

interface FakeLog {
  readonly number: number;
  readonly objects: MemoryObjectStore;
  /** La fila de `log_quality_profile` del log; los de R_100 de estas pruebas no la tienen. */
  readonly profile?: LogQualityProfileRow | null;
  /** Su secuencia; R_100 sin ella. */
  readonly sequence?: LogSequence;
  readonly store: InMemorySourceLogStore;
  lastWriteUtc: string | null;
  readable: boolean;
}

async function fakeLog(
  number: number,
  connections: readonly LiveConnection[],
  options: {
    profile?: LogQualityProfileRow | null;
    schema?: boolean;
    sequence?: LogSequence;
  } = {},
): Promise<FakeLog> {
  const objects = new MemoryObjectStore('buoh-captura');
  const store = new InMemorySourceLogStore();
  if (options.schema !== false) {
    await objects.putIfAbsent(
      contentKey(fixture.expected.entries_sha256[SOURCE_SCHEMA_ENTRY]),
      fixture.entries[SOURCE_SCHEMA_ENTRY],
    );
  }
  const sequence = options.sequence ?? R_100_SEQUENCE;
  const events =
    sequence === GOLD_SEQUENCE
      ? liveEvents(goldProfile, connections, GOLD_SEQUENCE.name)
      : liveEvents(
          options.profile?.profile_id.includes('-v2-') === true ? profileV2 : profile,
          connections,
        );
  if (events.length > 0) {
    await writeLiveLog({ events, objects, source: DERIV_SOURCE, store });
  }
  const last = connections.at(-1);
  return {
    lastWriteUtc: last === undefined ? null : new Date(last.toMs).toISOString(),
    number,
    objects,
    ...(options.profile === undefined ? {} : { profile: options.profile }),
    readable: true,
    sequence,
    store,
  };
}

/** Un log de R_100 con estos eventos, sin fila de perfil, como `fakeLog`. */
async function fakeLogOf(
  number: number,
  events: readonly SourceEvent[],
  lastWriteMs: number,
): Promise<FakeLog> {
  const objects = new MemoryObjectStore('buoh-captura');
  const store = new InMemorySourceLogStore();
  await objects.putIfAbsent(
    contentKey(fixture.expected.entries_sha256[SOURCE_SCHEMA_ENTRY]),
    fixture.entries[SOURCE_SCHEMA_ENTRY],
  );
  await writeLiveLog({ events, objects, source: DERIV_SOURCE, store });
  return {
    lastWriteUtc: new Date(lastWriteMs).toISOString(),
    number,
    objects,
    readable: true,
    sequence: R_100_SEQUENCE,
    store,
  };
}

function harness(logs: FakeLog[], nowUtc: string) {
  const datasets = new MemoryDatasetStore();
  const datasetObjects = new MemoryObjectStore('buoh-captura');
  const operational = new MemoryOperationalStore();
  const opened: { schema: string; keyPrefix: string; closed: number } = {
    closed: 0,
    keyPrefix: '?',
    schema: '?',
  };
  let ids = 0;
  let failList = false;
  const dependencies: PublishCommandDependencies = {
    alert: () => undefined,
    elapsedMs: () => 1234,
    maxRssBytes: () => 100 * 1048576,
    nextId: () => {
      ids += 1;
      return `019a9000-0000-7000-8000-${ids.toString().padStart(12, '0')}`;
    },
    now: () => nowUtc,
    open: (config): PublicationStores => {
      opened.schema = config.postgres.schema;
      opened.keyPrefix = config.s3.keyPrefix;
      return {
        close: () => {
          opened.closed += 1;
          return Promise.resolve();
        },
        datasetObjects,
        datasets,
        listLogs: (sequence) =>
          failList
            ? Promise.reject(Object.assign(new Error('caído'), { code: 'ECONNREFUSED' }))
            : Promise.resolve(
                logs
                  .filter((log) => (log.sequence ?? R_100_SEQUENCE) === sequence)
                  .map((log): CaptureLog => ({
                    lastWriteUtc: log.lastWriteUtc,
                    location: logLocation(log.number, sequence),
                    readable: log.readable,
                  })),
              ),
        log: (location) => {
          const found = logs.find(
            (log) =>
              logLocation(log.number, log.sequence ?? R_100_SEQUENCE).schema === location.schema,
          );
          if (found === undefined) throw new TypeError('sin log');
          return logReader({
            objects: found.objects,
            profile: () => Promise.resolve(found.profile ?? null),
            schemas: fixture.expected,
            source: DERIV_SOURCE,
            store: found.store,
          });
        },
        operational,
      };
    },
    schemas: fixture.expected,
    zlibVersion: 'test-zlib',
  };
  const run = async (argv: readonly string[] = [], env: Record<string, string> = ENV) => {
    const result = await publishDatasetCommand(argv, env, dependencies);
    return { ...result, report: JSON.parse(result.line) as Record<string, unknown> };
  };
  return {
    datasetObjects,
    datasets,
    dependencies,
    failList: () => {
      failList = true;
    },
    opened,
    operational,
    run,
  };
}

const requested = (fromMs: number, toMs: number): LiveConnection => ({
  end: 'requested',
  fromMs,
  toMs,
});

describe('datasets:publish (ADR-0020 §8, paso 6)', () => {
  it('publica un dataset del log terminado de menor número, con su línea JSON, en gzip y bajo datasets/', async () => {
    // El log 1 terminó: el 2 ya tiene escrituras.
    const one = await fakeLog(1, [requested(T0, T0 + 20 * 60_000)]);
    const two = await fakeLog(2, [requested(T0 + DAY, T0 + DAY + 10 * 60_000)]);
    const { datasetObjects, datasets, opened, run } = harness(
      [one, two],
      '2026-11-11T01:00:00.000Z',
    );
    const { exitCode, report } = await run();
    expect(exitCode).toBe(0);
    const segments = one.store.closed.length;
    expect(report).toMatchObject({
      behind: null,
      clean: true,
      duration_ms: 1234,
      first_segment: 0,
      last_segment: segments - 1,
      log: 1,
      max_rss_bytes: 100 * 1048576,
      open_condition_types: [],
      pending_continuity_symbols: [],
      sequence: 'R_100',
      status: 'published',
    });
    expect(report['source_event_count']).toBe(one.store.rows.length);
    expect(report['normalized_tick_count']).toBe(600);
    expect(report['incident_count']).toBe(0);
    expect(report['elements']).toBe(one.store.rows.length);
    // En buoh_datasets, con el prefijo de los objetos en la clave.
    expect(opened).toEqual({ closed: 1, keyPrefix: '', schema: 'buoh_datasets' });
    expect(datasets.records).toHaveLength(1);
    const record = datasets.records[0]?.record;
    expect(record?.dataset_id).toBe(report['dataset_id']);
    expect(record?.publication_id).toBe(report['publication_id']);
    expect(record?.manifest_object_uri).toMatch(/^s3:\/\/buoh-captura\/datasets\/manifests\//u);
    expect([...datasetObjects.objects.keys()].every((key) => key.startsWith(DATASETS_PREFIX))).toBe(
      true,
    );
    // Con el perfil de publicación de R_100 y los derivados en gzip, y se reproduce en los dos modos.
    const root = new InMemoryObjectStore('buoh-captura', datasetObjects.objects);
    for (const mode of ['verify-only', 'recompute'] as const) {
      const replay = await replayDataset({
        datasetId: String(report['dataset_id']),
        environment: 'production',
        keyPrefix: DATASETS_PREFIX,
        metadata: datasets,
        mode,
        objects: root,
      });
      expect(replay.dataset_id).toBe(report['dataset_id']);
    }
    expect(datasets.ranges.get(String(report['dataset_id']))?.range).toEqual({
      clean: true,
      first_segment: 0,
      last_segment: segments - 1,
      log_number: 1,
      open: { open_condition_types: [], pending_continuity_symbols: [] },
      sequence: 'R_100',
    });
  });

  it('publica como mucho uno por ejecución y sigue desde el segmento siguiente al último publicado', async () => {
    // El log 1, de 7 horas: su primer dataset termina antes de las 06:00, y el siguiente empieza
    // en el segmento que sigue y termina con el log.
    const one = await fakeLog(1, [requested(T0, T0 + 7 * HOUR)]);
    const two = await fakeLog(2, [requested(T0 + DAY, T0 + DAY + 10 * 60_000)]);
    const { datasets, run } = harness([one, two], '2026-11-11T01:00:00.000Z');
    const first = await run();
    expect(first.report).toMatchObject({ first_segment: 0, log: 1, status: 'published' });
    expect(datasets.records).toHaveLength(1);
    const second = await run();
    expect(second.report).toMatchObject({
      first_segment: Number(first.report['last_segment']) + 1,
      log: 1,
      status: 'published',
    });
    expect(second.report['last_segment']).toBe(one.store.closed.length - 1);
    expect(datasets.records).toHaveLength(2);
    expect((await run()).report['status']).toBe('nothing_due');
  }, 60_000);

  it('avisa qué dataset intenta antes de leer sus segmentos, también si después falla', async () => {
    const one = await fakeLog(1, [requested(T0, T0 + 20 * 60_000)]);
    const two = await fakeLog(2, [requested(T0 + DAY, T0 + DAY + 10 * 60_000)]);
    const { dependencies } = harness([one, two], '2026-11-11T01:00:00.000Z');
    const events: unknown[] = [];
    let readBefore = -1;
    const result = await publishDatasetCommand([], ENV, {
      ...dependencies,
      open: (config) => {
        const stores = dependencies.open(config);
        return {
          ...stores,
          log: (location) => {
            const reader = stores.log(location);
            return {
              ...reader,
              readSegment: (index) => {
                readBefore = events.length;
                return reader.readSegment(index);
              },
            };
          },
        };
      },
      progress: (event) => events.push(event),
    });
    expect(result.exitCode).toBe(0);
    expect(events).toEqual([{ event: 'publication_attempt', first_segment: 0, log: 1 }]);
    expect(readBefore).toBe(1);
    // Con el log 1 publicado y el 2 sin segmentos cerrados nuevos, no avisa de nada.
    events.length = 0;
    await publishDatasetCommand([], ENV, {
      ...dependencies,
      progress: (event) => events.push(event),
    });
    expect(events.filter((item) => (item as { log: number }).log === 1)).toEqual([]);
  });

  it('sin nada pendiente: nothing_due, salida 0; el log activo espera a su marca', async () => {
    // El log 1 ya está publicado entero; el 2 es el activo y no llegó a su primera marca.
    const one = await fakeLog(1, [requested(T0, T0 + 20 * 60_000)]);
    const two = await fakeLog(2, [requested(T0 + DAY, T0 + DAY + 30 * 60_000)]);
    const { datasets, run } = harness([one, two], '2026-11-11T01:00:00.000Z');
    expect((await run()).report['status']).toBe('published');
    const { exitCode, report } = await run();
    expect(exitCode).toBe(0);
    expect(report).toEqual({
      behind: null,
      duration_ms: 1234,
      max_rss_bytes: 100 * 1048576,
      sequence: 'R_100',
      status: 'nothing_due',
    });
    expect(datasets.records).toHaveLength(1);
  });

  it('un log preparado sin escrituras no termina el anterior, y no se lee su esquema', async () => {
    // El log 2 está preparado, sin escrituras ni esquema de fuente, como antes de que ingest arranque.
    const one = await fakeLog(1, [requested(T0, T0 + 20 * 60_000)]);
    const two = await fakeLog(2, [], { schema: false });
    const { datasets, run } = harness([one, two], '2026-11-10T01:00:00.000Z');
    const { exitCode, report } = await run();
    expect(exitCode).toBe(0);
    expect(report['status']).toBe('nothing_due');
    expect(datasets.records).toHaveLength(0);
  });

  it('salta los logs vencidos, los que no se pueden leer y los detenidos de --skip', async () => {
    const one = await fakeLog(1, [requested(T0, T0 + 20 * 60_000)]);
    const two = await fakeLog(2, [requested(T0 + DAY, T0 + DAY + 20 * 60_000)]);
    const three = await fakeLog(3, [requested(T0 + 2 * DAY, T0 + 2 * DAY + 20 * 60_000)]);
    const four = await fakeLog(4, [requested(T0 + 3 * DAY, T0 + 3 * DAY + 20 * 60_000)]);
    const five = await fakeLog(5, [requested(T0 + 4 * DAY, T0 + 4 * DAY + 10 * 60_000)]);
    two.readable = false;
    // El log 1 venció: su última escritura tiene 30 días.
    const now = new Date(T0 + 20 * 60_000 + 30 * DAY).toISOString();
    const { run } = harness([one, two, three, four, five], now);
    expect((await run(['--skip', '3'])).report).toMatchObject({ log: 4, status: 'published' });
    const again = harness([one, two, three, four, five], now);
    expect((await again.run()).report).toMatchObject({ log: 3, status: 'published' });
  });

  it('avisa con behind si al log más viejo con segmentos sin publicar le quedan menos de 3 días', async () => {
    const one = await fakeLog(1, [requested(T0, T0 + 20 * 60_000)]);
    const two = await fakeLog(2, [requested(T0 + DAY, T0 + DAY + 20 * 60_000)]);
    const end = T0 + 20 * 60_000;
    const expires = new Date(end + 30 * DAY).toISOString();
    // Con 3 días justos todavía no; un milisegundo menos, sí. También si está detenido.
    const early = harness([one, two], new Date(end + 27 * DAY).toISOString());
    expect((await early.run(['--skip', '1'])).report['behind']).toBe(null);
    const late = harness([one, two], new Date(end + 27 * DAY + 1).toISOString());
    expect((await late.run(['--skip', '1'])).report['behind']).toEqual({
      expires_at_utc: expires,
      log: 1,
    });
    // Con dos logs atrasados, el más viejo.
    const three = await fakeLog(3, [requested(T0 + 2 * HOUR, T0 + 2 * HOUR + 20 * 60_000)]);
    // Los dos con menos de 3 días: el 3 terminó 2 horas después del 1.
    const both = harness(
      [one, three, two],
      new Date(T0 + 2 * HOUR + 20 * 60_000 + 27 * DAY + 1).toISOString(),
    );
    expect((await both.run(['--skip', '1,3'])).report['behind']).toEqual({
      expires_at_utc: expires,
      log: 1,
    });
    // Publicado entero, ya no está atrasado.
    expect((await late.run()).report['status']).toBe('published');
    expect((await late.run(['--skip', '1'])).report['behind']).toBe(null);
  });

  it('un final que no fue limpio queda en la línea y en la fila de rango', async () => {
    // Una caída a la 01:00 sin historia: la continuidad queda pendiente hasta el final del log.
    const one = await fakeLog(1, [
      { end: 'dropped', fromMs: T0, toMs: T0 + HOUR },
      requested(T0 + HOUR + 10_000, T0 + 2 * HOUR),
    ]);
    const two = await fakeLog(2, [requested(T0 + DAY, T0 + DAY + 10 * 60_000)]);
    const { run } = harness([one, two], '2026-11-11T01:00:00.000Z');
    expect((await run()).report).toMatchObject({
      clean: false,
      pending_continuity_symbols: ['R_100'],
      status: 'published',
    });
  });

  it('un segmento que pasa el techo por sí solo: failed con publication_segment_too_large, salida 1', async () => {
    const one = await fakeLog(1, [requested(T0, T0 + 20 * 60_000)]);
    const two = await fakeLog(2, [requested(T0 + DAY, T0 + DAY + 10 * 60_000)]);
    const { datasets, dependencies } = harness([one, two], '2026-11-11T01:00:00.000Z');
    const small: PublishCommandDependencies = { ...dependencies, ceiling: 10 };
    const result = await publishDatasetCommand([], ENV, small);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.line)).toMatchObject({
      first_segment: 0,
      log: 1,
      reason: 'publication_segment_too_large',
      stage: 'plan',
      status: 'failed',
    });
    expect(datasets.records).toHaveLength(0);
  });

  it('el segmento que pasa el techo solo con la historia de un hueco anterior se publica y se reproduce', async () => {
    // ADR-0020 §7, precisión del PR del arreglo urgente de la publicación detenida, como el
    // segmento 130 del log 10 de R_100 el 2026-12-28: la conexión A cae a los 20 s y la B abre
    // 10 minutos después; su historia trae los 290 ticks del hueco. Con un techo de 400, el primer
    // dataset es el segmento de A, con la continuidad pendiente, y el siguiente empieza en el de la
    // historia, que pasa el techo solo con esos ticks, que no entran en él.
    const events = liveEvents(profile, [
      { end: 'dropped', fromMs: T0, toMs: T0 + 20_000 },
      requested(T0 + 10 * 60_000, T0 + 20 * 60_000),
    ]);
    const second = events.filter((event) => event.kind === 'connection_opened')[1];
    const firstTickOfB = events.findIndex(
      (event) => event.kind === 'raw_source_frame' && event.connection_id === second?.connection_id,
    );
    const gapFrom = Math.floor(T0 / 1000) + 19;
    const gapTo = Math.floor(T0 / 1000) + 601;
    const times = Array.from({ length: 292 }, (_, index) => gapFrom + 2 * index);
    expect(times.at(-1)).toBe(gapTo);
    const pageAt = gapTo * 1000 + 350;
    const page = buildRawSourceFrame(
      {
        connection_id: second?.connection_id ?? '',
        observation_id: '019b76da-a800-7000-8000-00000000f001',
        payload_utf8: `{"echo_req":{"count":1000,"end":${String(gapTo)},"req_id":7,"start":${String(gapFrom)},"style":"ticks","ticks_history":"R_100"},"history":{"prices":[${times.map(() => '1234.56').join(',')}],"times":[${times.map(String).join(',')}]},"msg_type":"history","pip_size":2,"req_id":7}`,
        received_at_utc: new Date(pageAt).toISOString(),
      },
      profile,
    );
    const result = historyRecoveryResultSchema.parse({
      connection_id: second?.connection_id,
      event_id: '019b76da-a800-7000-8000-00000000f002',
      from_event_time_utc: new Date(gapFrom * 1000 + 1).toISOString(),
      kind: 'history_recovery_result',
      occurred_at_utc: new Date(pageAt + 10).toISOString(),
      recovered_event_count: 290,
      schema_version: '1.0.0',
      source: DERIV_SOURCE,
      status: 'complete',
      symbol: 'R_100',
      to_event_time_utc: new Date(gapTo * 1000 - 1).toISOString(),
    });
    events.splice(firstTickOfB + 1, 0, page, result);
    const one = await fakeLogOf(1, events, T0 + 20 * 60_000);
    const two = await fakeLog(2, [requested(T0 + DAY, T0 + DAY + 10 * 60_000)]);
    const { datasetObjects, datasets, dependencies } = harness(
      [one, two],
      '2026-11-11T01:00:00.000Z',
    );
    const small: PublishCommandDependencies = { ...dependencies, ceiling: 400 };
    const first = JSON.parse((await publishDatasetCommand([], ENV, small)).line) as Record<
      string,
      unknown
    >;
    expect(first).toMatchObject({
      clean: false,
      first_segment: 0,
      last_segment: 0,
      pending_continuity_symbols: ['R_100'],
      status: 'published',
    });
    const next = await publishDatasetCommand([], ENV, small);
    const report = JSON.parse(next.line) as Record<string, unknown>;
    expect(next.exitCode).toBe(0);
    expect(report).toMatchObject({ clean: true, first_segment: 1, status: 'published' });
    // Cuenta sus source events, sin los 290 ticks de la historia, que tampoco son ticks suyos.
    expect(report['elements']).toBe(report['source_event_count']);
    const streamTicks = events.filter(
      (event) =>
        event.kind === 'raw_source_frame' &&
        event.connection_id === second?.connection_id &&
        event.payload_utf8.includes('"msg_type":"tick"'),
    ).length;
    expect(report['normalized_tick_count']).toBe(streamTicks);
    const root = new InMemoryObjectStore('buoh-captura', datasetObjects.objects);
    for (const mode of ['verify-only', 'recompute'] as const) {
      const replay = await replayDataset({
        datasetId: String(report['dataset_id']),
        environment: 'production',
        keyPrefix: DATASETS_PREFIX,
        metadata: datasets,
        mode,
        objects: root,
      });
      expect(replay.dataset_id).toBe(report['dataset_id']);
    }
  });

  it('sin el esquema de fuente guardado, el log no se deriva: publication_not_derivable', async () => {
    const one = await fakeLog(1, [requested(T0, T0 + 20 * 60_000)], { schema: false });
    const two = await fakeLog(2, [requested(T0 + DAY, T0 + DAY + 10 * 60_000)]);
    const { run } = harness([one, two], '2026-11-11T01:00:00.000Z');
    const { exitCode, report } = await run();
    expect(exitCode).toBe(1);
    expect(report).toMatchObject({
      detail: 'source_schema_missing',
      log: 1,
      reason: 'publication_not_derivable',
      stage: 'plan',
      status: 'failed',
    });
  });

  it('un segmento alterado tampoco se deriva, y un almacén que no responde es storage_unavailable', async () => {
    const one = await fakeLog(1, [requested(T0, T0 + 20 * 60_000)]);
    const two = await fakeLog(2, [requested(T0 + DAY, T0 + DAY + 10 * 60_000)]);
    const segment = one.store.closed[0]?.object_bytes_sha256 ?? '';
    one.objects.onRead = (key, bytes) => (key === contentKey(segment) ? bytes.slice(1) : bytes);
    const altered = harness([one, two], '2026-11-11T01:00:00.000Z');
    expect((await altered.run()).report).toMatchObject({
      detail: 'LogIntegrityError',
      reason: 'publication_not_derivable',
    });
    const down = harness([one, two], '2026-11-11T01:00:00.000Z');
    down.failList();
    const { exitCode, report } = await down.run();
    expect(exitCode).toBe(1);
    expect(report).toMatchObject({
      detail: 'ECONNREFUSED',
      log: null,
      reason: 'storage_unavailable',
      stage: 'precondition',
      status: 'failed',
    });
    expect(down.opened.closed).toBe(1);
    // Sin la lista de logs no se sabe si alguno va atrasado: la línea no lo dice.
    expect(report).not.toHaveProperty('behind');
  });

  it('un fallo al leer el rango de un log no lleva el primer segmento del log anterior', async () => {
    const one = await fakeLog(1, [requested(T0, T0 + 20 * 60_000)]);
    const two = await fakeLog(2, [], { schema: false });
    const { datasets, run } = harness([one, two], '2026-11-10T01:00:00.000Z');
    const original = datasets.lastLogRange.bind(datasets);
    datasets.lastLogRange = (sequence, number) =>
      number === 2
        ? Promise.reject(Object.assign(new Error('caído'), { code: 'ECONNRESET' }))
        : original(sequence, number);
    const { report } = await run();
    expect(report).toMatchObject({
      log: 2,
      reason: 'storage_unavailable',
      sequence: 'R_100',
      status: 'failed',
    });
    expect(report).not.toHaveProperty('first_segment');
    expect(report['behind']).toBe(null);
  });

  it('un perfil que no se arma con el esquema guardado es publication_not_derivable, no unexpected', async () => {
    const one = await fakeLog(1, [requested(T0, T0 + 20 * 60_000)], { schema: false });
    const two = await fakeLog(2, [requested(T0 + DAY, T0 + DAY + 10 * 60_000)]);
    // Unos bytes con el SHA-256 que espera la release, pero que no son un esquema JSON.
    const garbage = new TextEncoder().encode('no es un esquema');
    const expected = {
      ...fixture.expected,
      entries_sha256: {
        ...fixture.expected.entries_sha256,
        [SOURCE_SCHEMA_ENTRY]: sha256Hex(garbage),
      },
    };
    await one.objects.putIfAbsent(contentKey(sha256Hex(garbage)), garbage);
    const { dependencies } = harness([one, two], '2026-11-11T01:00:00.000Z');
    const opened = dependencies.open;
    const result = await publishDatasetCommand([], ENV, {
      ...dependencies,
      open: (config) => {
        const stores = opened(config);
        return {
          ...stores,
          log: (location) =>
            logReader({
              objects: location.number === 1 ? one.objects : two.objects,
              profile: () => Promise.resolve(null),
              schemas: expected,
              source: DERIV_SOURCE,
              store: location.number === 1 ? one.store : two.store,
            }),
        };
      },
      schemas: expected,
    });
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.line)).toMatchObject({
      log: 1,
      reason: 'publication_not_derivable',
      stage: 'plan',
    });
  });

  it('una escritura que falla: failed con su etapa, y la incidencia en el registro de buoh_datasets', async () => {
    const one = await fakeLog(1, [requested(T0, T0 + 20 * 60_000)]);
    const two = await fakeLog(2, [requested(T0 + DAY, T0 + DAY + 10 * 60_000)]);
    const { datasetObjects, operational, run } = harness([one, two], '2026-11-11T01:00:00.000Z');
    datasetObjects.armNextPutFailure('ECONNRESET');
    const { exitCode, report } = await run();
    expect(exitCode).toBe(1);
    expect(report).toMatchObject({
      detail: 'ECONNRESET',
      first_segment: 0,
      log: 1,
      reason: 'storage_unavailable',
      stage: 'normalized_object_write',
      status: 'failed',
    });
    expect(operational.incidents).toHaveLength(1);
  });

  it('errores de uso y de configuración: salida 2, sin abrir nada', async () => {
    const { opened, run } = harness([], '2026-11-11T01:00:00.000Z');
    for (const argv of [
      ['--skip', 'x'],
      ['--skip', '0'],
      ['--skip', '1e2'],
      ['--skip', '01'],
      ['--skip', '1,'],
      ['--otro'],
      ['posicional'],
    ]) {
      const { exitCode, report } = await run(argv);
      expect(exitCode, argv.join(' ')).toBe(2);
      expect(report).toMatchObject({ code: 'UsageError', status: 'failed' });
    }
    const schema = await run([], { ...ENV, BUOH_POSTGRES_SCHEMA: 'buoh_log_000001' });
    expect(schema.exitCode).toBe(2);
    expect(schema.report).toMatchObject({ code: 'ConfigError' });
    expect(String(schema.report['message'])).toContain('BUOH_POSTGRES_SCHEMA');
    const missing = await run([], { BUOH_DEPLOYMENT_ENVIRONMENT: 'production' });
    expect(missing.exitCode).toBe(2);
    expect(opened.closed).toBe(0);
  });

  it('acepta el separador -- de pnpm, --skip con varios logs y --symbol R_100', async () => {
    const { run } = harness([], '2026-11-11T01:00:00.000Z');
    expect((await run(['--', '--skip', '1,2', '--symbol', 'R_100'])).report['status']).toBe(
      'nothing_due',
    );
    expect((await run(['--symbol', 'R_50'])).exitCode).toBe(2);
    // El nombre de una secuencia por lotes no es un símbolo.
    expect((await run(['--symbol', 'lotes_velas'])).exitCode).toBe(2);
  });

  it('publica el oro con su perfil desde el segmento 0 de un log sin fila de perfil, y no toca R_100 (PR 7 de ADR-0021 §9)', async () => {
    // Los logs del oro capturados con el perfil de medición no tienen fila de perfil (ADR-0021 §2):
    // se publican igual con el de publicación del oro, como los de R_100 del PR 4 de ADR-0020.
    const gold = await fakeLog(1, [requested(T0, T0 + 20 * 60_000)], { sequence: GOLD_SEQUENCE });
    const goldNext = await fakeLog(2, [requested(T0 + DAY, T0 + DAY + 10 * 60_000)], {
      sequence: GOLD_SEQUENCE,
    });
    const r100 = await fakeLog(1, [requested(T0, T0 + 20 * 60_000)]);
    const r100Next = await fakeLog(2, [requested(T0 + DAY, T0 + DAY + 10 * 60_000)]);
    const { datasetObjects, datasets, run } = harness(
      [r100, r100Next, gold, goldNext],
      '2026-11-11T01:00:00.000Z',
    );
    const { exitCode, report } = await run(['--symbol', 'frxXAUUSD']);
    expect(exitCode).toBe(0);
    expect(report).toMatchObject({
      first_segment: 0,
      last_segment: gold.store.closed.length - 1,
      log: 1,
      sequence: 'frxXAUUSD',
      status: 'published',
    });
    const datasetId = String(report['dataset_id']);
    expect(datasets.ranges.get(datasetId)?.range).toMatchObject({
      first_segment: 0,
      log_number: 1,
      sequence: 'frxXAUUSD',
    });
    const core = JSON.parse(datasets.datasets.get(datasetId) ?? '{}') as Record<string, unknown>;
    expect(core['quality_profile_id']).toBe('deriv_options-publication-v1-frxXAUUSD');
    // Se reproduce en los dos modos con el mismo dataset_id.
    const root = new InMemoryObjectStore('buoh-captura', datasetObjects.objects);
    for (const mode of ['verify-only', 'recompute'] as const) {
      const replay = await replayDataset({
        datasetId,
        environment: 'production',
        keyPrefix: DATASETS_PREFIX,
        metadata: datasets,
        mode,
        objects: root,
      });
      expect(replay.dataset_id).toBe(datasetId);
    }
    // Los de R_100 no entran en la orden del oro.
    expect((await run(['--symbol', 'frxXAUUSD'])).report).toMatchObject({
      sequence: 'frxXAUUSD',
      status: 'nothing_due',
    });
    expect(datasets.records).toHaveLength(1);
    expect((await run()).report).toMatchObject({ log: 1, sequence: 'R_100', status: 'published' });
  });
});

describe('la publicación con el perfil del log (ADR-0031 §3, PR 2b2)', () => {
  it('un log con la fila de la v2 se publica con la v2 y las reglas 5.0.0, y se reproduce en los dos modos', async () => {
    const log = await fakeLog(1, [requested(T0, T0 + 20 * 60_000)], {
      profile: derivLogProfileRow('R_100', 'v2'),
    });
    const next = await fakeLog(2, [requested(T0 + DAY, T0 + DAY + 10 * 60_000)]);
    const { datasetObjects, datasets, run } = harness([log, next], '2026-11-11T01:00:00.000Z');
    const { exitCode, report } = await run();
    expect(exitCode).toBe(0);
    expect(report).toMatchObject({ log: 1, sequence: 'R_100', status: 'published' });
    const datasetId = String(report['dataset_id']);
    const core = JSON.parse(datasets.datasets.get(datasetId) ?? '{}') as Record<string, unknown>;
    expect(core['quality_profile_id']).toBe('deriv_options-publication-v2-R_100');
    expect(core['quality_profile_sha256']).toBe(profileV2.quality_profile_sha256);
    expect(core['quality_rule_version']).toBe('5.0.0');
    const root = new InMemoryObjectStore('buoh-captura', datasetObjects.objects);
    for (const mode of ['verify-only', 'recompute'] as const) {
      const replay = await replayDataset({
        datasetId,
        environment: 'production',
        keyPrefix: DATASETS_PREFIX,
        metadata: datasets,
        mode,
        objects: root,
      });
      expect(replay.dataset_id).toBe(datasetId);
    }
  });

  it.each([
    ['la v1', derivLogProfileRow('R_100'), 'deriv_options-publication-v1-R_100'],
    [
      'ninguna, como los logs de antes del PR 5 de ADR-0020',
      null,
      'deriv_options-publication-v1-R_100',
    ],
  ] as const)('un log con %s se publica con la v1, como hoy', async (_name, row, expected) => {
    const log = await fakeLog(1, [requested(T0, T0 + 20 * 60_000)], { profile: row });
    const next = await fakeLog(2, [requested(T0 + DAY, T0 + DAY + 10 * 60_000)]);
    const { datasets, run } = harness([log, next], '2026-11-11T01:00:00.000Z');
    const { report } = await run();
    expect(report).toMatchObject({ status: 'published' });
    const core = JSON.parse(datasets.datasets.get(String(report['dataset_id'])) ?? '{}') as Record<
      string,
      unknown
    >;
    expect(core['quality_profile_id']).toBe(expected);
  });

  it.each([
    ['el perfil del oro', derivLogProfileRow('frxXAUUSD', 'v2')],
    [
      'un SHA-256 que no es el suyo',
      { ...derivLogProfileRow('R_100', 'v2'), quality_profile_sha256: 'a'.repeat(64) },
    ],
  ] as const)('un log con %s no se puede derivar: profile_mismatch', async (_name, row) => {
    const log = await fakeLog(1, [requested(T0, T0 + 20 * 60_000)], { profile: row });
    const next = await fakeLog(2, [requested(T0 + DAY, T0 + DAY + 10 * 60_000)]);
    const { datasets, run } = harness([log, next], '2026-11-11T01:00:00.000Z');
    const { report } = await run();
    expect(report).toMatchObject({ status: 'failed' });
    expect(JSON.stringify(report)).toContain('profile_mismatch');
    expect(datasets.records).toHaveLength(0);
  });
});

describe('publicationFailure (ADR-0020 §8)', () => {
  it('nombra la causa: lo que repetir no cambia, un almacén, el COMMIT ambiguo y lo inesperado', () => {
    const cause = Object.assign(new Error('x'), { code: 'ECONNRESET' });
    expect(publicationFailure(new PublicationLimitError('object_bytes', 'grande'))).toEqual({
      detail: 'object_bytes',
      reason: 'publication_limit_exceeded',
      stage: 'precondition',
    });
    expect(
      publicationFailure(new PublicationConflictError('sha256:x', { kind: 'log_range' })),
    ).toEqual({ detail: 'log_range', reason: 'publication_conflict', stage: 'manifest_commit' });
    expect(publicationFailure(new CommitOutcomeUnknownError('sha256:x', { cause }))).toEqual({
      detail: 'ECONNRESET',
      reason: 'commit_outcome_unknown',
      stage: 'manifest_commit',
    });
    expect(publicationFailure(new PublicationError('manifest_write', 'x', { cause }))).toEqual({
      detail: 'ECONNRESET',
      reason: 'storage_unavailable',
      stage: 'manifest_write',
    });
    expect(publicationFailure(new LogReadError('ECONNRESET', { cause }))).toEqual({
      detail: 'ECONNRESET',
      reason: 'storage_unavailable',
      stage: 'plan',
    });
    expect(publicationFailure(new LogIntegrityError('x'))).toEqual({
      detail: 'LogIntegrityError',
      reason: 'publication_not_derivable',
      stage: 'plan',
    });
    expect(publicationFailure(new RangeError('derivación'), 'plan')).toEqual({
      detail: 'RangeError',
      reason: 'publication_not_derivable',
      stage: 'plan',
    });
    expect(publicationFailure(new RangeError('otro'))).toEqual({
      detail: 'RangeError',
      reason: 'unexpected',
      stage: 'unknown',
    });
  });
});
