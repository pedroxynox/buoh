import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

import {
  canonicalJson,
  connectionClosedSchema,
  connectionOpenedSchema,
  historyRecoveryResultSchema,
  rawSourceFrameSchema,
  sha256Hex,
  type JsonValue,
  type SourceEvent,
} from '@buoh/contracts';
import {
  BATCH_SOURCE_SCHEMA_OPERATIONS,
  batchSourceSchemaBytes,
  buildBatchDatasetPublication,
  buildDatasetPublication,
  createPipelineProfile,
  type DatasetPublication,
  type ObjectEncoder,
  type PipelineProfile,
} from '@buoh/domain';

import type { ObjectReader, SeriesDataset } from '../../src/index.js';

/**
 * Datasets sintéticos publicados como en producción, con sus objetos en gzip, en un almacén en
 * memoria. Fuente `synthetic` o `deriv_options` con símbolos `SYNTH_*`; ningún precio es de mercado.
 */

/** Un objeto que no está o pasa del tope, con el `reason` de `ObjectReadError`. */
export class MissingObjectError extends Error {
  constructor(readonly reason: 'not_found' | 'too_large') {
    super(reason);
  }
}

/** El almacén en memoria, por clave, con las lecturas que se le piden. */
export class MemoryReader implements ObjectReader {
  readonly objects = new Map<string, Uint8Array>();
  readonly reads: string[] = [];

  get(key: string, maxBytes: number): Promise<Uint8Array> {
    this.reads.push(key);
    const bytes = this.objects.get(key);
    if (bytes === undefined) {
      return Promise.reject(new MissingObjectError('not_found'));
    }
    if (bytes.byteLength > maxBytes) {
      return Promise.reject(new MissingObjectError('too_large'));
    }
    return Promise.resolve(bytes);
  }
}

/** Como la publicación de producción: gzip salvo el esquema de fuente y el perfil. */
export const gzipEncoder: ObjectEncoder = ({ logical_bytes, role }) =>
  role === 'quality_profile' || role === 'source_schema'
    ? { bytes: logical_bytes, compression: 'none' }
    : {
        bytes: gzipSync(logical_bytes, { level: 9 }),
        compression: 'gzip',
        writer_name: 'node:zlib',
        writer_version: 'synthetic',
      };

const BUCKET = 'synthetic';
export const locations = {
  locateManifest: ({
    dataset_id,
    manifest_document_sha256,
    publication_id,
  }: {
    dataset_id: string;
    manifest_document_sha256: string;
    publication_id: string;
  }) =>
    `s3://${BUCKET}/datasets/manifests/${dataset_id}/${publication_id}/${manifest_document_sha256}.json`,
  locateObject: (_id: string, { object_bytes_sha256 }: { object_bytes_sha256: string }) =>
    `s3://${BUCKET}/datasets/sha256/${object_bytes_sha256}`,
};

const keyOf = (uri: string) => uri.slice(`s3://${BUCKET}/`.length);

let publications = 0;

/** Guarda una publicación en el almacén y da su dataset con su lugar en el log. */
export function store(
  reader: MemoryReader,
  publication: Pick<
    DatasetPublication,
    'dataset_id' | 'manifest' | 'manifest_bytes' | 'objects' | 'record'
  >,
  place: { sequence: string; log_number: number; first_segment: number; segments: number },
): SeriesDataset {
  const objects = new Map(
    publication.manifest.storage_objects.map((item) => [item.artifact_id, item]),
  );
  for (const [artifactId, bytes] of publication.objects) {
    const object = objects.get(artifactId);
    if (object === undefined) {
      throw new TypeError(artifactId);
    }
    reader.objects.set(keyOf(object.uri), bytes);
  }
  const manifestKey = keyOf(publication.record.manifest_object_uri);
  reader.objects.set(manifestKey, publication.manifest_bytes);
  return {
    dataset_id: publication.dataset_id,
    first_segment: place.first_segment,
    last_segment: place.first_segment + place.segments - 1,
    log_number: place.log_number,
    manifest: {
      manifest_document_sha256: publication.record.manifest_document_sha256,
      manifest_key: manifestKey,
      manifest_object_bytes_sha256: publication.record.manifest_object_bytes_sha256,
    },
    sequence: place.sequence,
    verified: true,
  };
}

export function publicationId(): string {
  publications += 1;
  return `019b76da-a800-7000-8000-${publications.toString(16).padStart(12, '0')}`;
}

export const SYMBOL = 'SYNTH_100';
/** 2026-01-01T00:00:00.000Z en segundos, como las horas de la fuente. */
export const T0 = 1767225600;

export function at(second: number, milliseconds = 0): string {
  return new Date((T0 + second) * 1000 + milliseconds).toISOString();
}

const vectorRoot = resolve(import.meta.dirname, '../../../../test-vectors/market-data/v1');
const sourceSchema = readFileSync(resolve(vectorRoot, 'source-schema.json'));

/** El perfil de publicación de la captura sintética, con las reglas 3.0.0. */
export function liveProfile(
  profileId = 'synthetic-backtest-3.0.0',
  symbol = SYMBOL,
): PipelineProfile {
  return createPipelineProfile({
    connector_version: 'fixture-v1',
    quality_profile_bytes: Buffer.from(
      JSON.stringify({
        allowed_symbols: [symbol],
        gap_detection: 'after_reconnection',
        maximum_delivery_delay_ms: 3000,
        maximum_event_gap_ms: 2000,
        non_tick_msg_types: ['history', 'ping'],
        profile_id: profileId,
        quality_rule_version: '3.0.0',
        source: 'synthetic',
      }),
    ),
    source_schema_bytes: symbol === SYMBOL ? sourceSchema : schemaFor(symbol),
    source_schema_release: 'synthetic-v1',
  });
}

/** El esquema de fuente sintético, con los ticks de otro símbolo. */
function schemaFor(symbol: string): Uint8Array {
  const schema = JSON.parse(sourceSchema.toString('utf8')) as {
    properties: { tick: { properties: { symbol: { const: string } } } };
  };
  schema.properties.tick.properties.symbol.const = symbol;
  return Buffer.from(JSON.stringify(schema));
}

export const A = '019b76da-a800-7000-8000-00000000a000';
export const B = '019b76da-a800-7000-8000-00000000b000';

/** Escribe un log sintético de la captura, evento a evento, con IDs seguidos. */
export class Log {
  readonly events: SourceEvent[] = [];

  constructor(
    private readonly prefix = '019b76da-a800-7000-8000-0',
    readonly symbol = SYMBOL,
  ) {}

  private id(): string {
    return `${this.prefix}${(this.events.length + 1).toString().padStart(11, '0')}`;
  }

  raw(conn: string, payload: string, receivedAt: string): this {
    this.events.push(
      rawSourceFrameSchema.parse({
        connection_id: conn,
        connector_version: 'fixture-v1',
        kind: 'raw_source_frame',
        observation_id: this.id(),
        payload_utf8: payload,
        raw_payload_sha256: sha256Hex(payload),
        received_at_utc: receivedAt,
        schema_version: '1.0.0',
        source: 'synthetic',
      }),
    );
    return this;
  }

  /** El tick del segundo `second`, recibido `delayMs` después. */
  tick(conn: string, second: number, quote = '100.125', delayMs = 100): this {
    return this.raw(
      conn,
      `{"msg_type":"tick","tick":{"epoch":${String(T0 + second)},"pip_size":3,"quote":${quote},"symbol":"${this.symbol}"}}`,
      at(second, delayMs),
    );
  }

  opened(conn: string, supersedes: string | null, occurredAt: string): this {
    this.events.push(
      connectionOpenedSchema.parse({
        connection_id: conn,
        event_id: this.id(),
        kind: 'connection_opened',
        occurred_at_utc: occurredAt,
        schema_version: '1.0.0',
        source: 'synthetic',
        supersedes_connection_id: supersedes,
      }),
    );
    return this;
  }

  closed(conn: string, occurredAt: string, requested = false): this {
    this.events.push(
      connectionClosedSchema.parse({
        affected_symbols: [this.symbol],
        closure_type: requested ? 'requested' : 'timeout',
        connection_id: conn,
        event_id: this.id(),
        kind: 'connection_closed',
        occurred_at_utc: occurredAt,
        reason: requested ? 'operator_shutdown' : 'ping_timeout',
        schema_version: '1.0.0',
        source: 'synthetic',
      }),
    );
    return this;
  }

  /** El resultado `unavailable` de la historia del hueco entre los segundos `from` y `to`. */
  unavailable(conn: string, from: number, to: number, occurredAt: string): this {
    this.events.push(
      historyRecoveryResultSchema.parse({
        connection_id: conn,
        event_id: this.id(),
        from_event_time_utc: at(from, 1),
        kind: 'history_recovery_result',
        occurred_at_utc: occurredAt,
        reason: 'synthetic',
        schema_version: '1.0.0',
        source: 'synthetic',
        status: 'unavailable',
        symbol: this.symbol,
        to_event_time_utc: at(to, -1),
      }),
    );
    return this;
  }
}

/** Publica unos segmentos de un log de la captura como un dataset y lo guarda. */
export function publishLive(
  reader: MemoryReader,
  segments: readonly (readonly SourceEvent[])[],
  place: { sequence?: string; log_number: number; first_segment: number },
  profile: PipelineProfile = liveProfile(),
): SeriesDataset {
  const publication = buildDatasetPublication({
    ...locations,
    encodeObject: gzipEncoder,
    profile,
    publication_id: publicationId(),
    published_at_utc: '2026-02-01T00:00:00.000Z',
    segments,
  });
  return store(reader, publication, {
    first_segment: place.first_segment,
    log_number: place.log_number,
    segments: segments.length,
    sequence: place.sequence ?? 'R_100',
  });
}

const OPEN_SCHEMA = '{"$schema":"http://json-schema.org/draft-04/schema#","type":"object"}';
export const batchSchema = batchSourceSchemaBytes(
  Object.fromEntries(
    BATCH_SOURCE_SCHEMA_OPERATIONS.map((operation) => [operation, Buffer.from(OPEN_SCHEMA)]),
  ) as unknown as Parameters<typeof batchSourceSchemaBytes>[0],
);

let batchFrames = 0;

export function batchFrame(text: string, receivedSecond: number): SourceEvent {
  batchFrames += 1;
  return rawSourceFrameSchema.parse({
    connection_id: '019b76da-a800-7000-8000-00000000c000',
    connector_version: 'deriv-options-lotes-1.0.0',
    kind: 'raw_source_frame',
    observation_id: `019b76da-a800-7000-8000-${batchFrames.toString(16).padStart(12, 'f')}`,
    payload_utf8: text,
    raw_payload_sha256: sha256Hex(text),
    received_at_utc: new Date(receivedSecond * 1000).toISOString(),
    schema_version: '1.0.0',
    source: 'deriv_options',
  });
}

/**
 * Publica una historia de ticks de `SYMBOL`, u otro símbolo (reglas 4.1.0, PR 6b de ADR-0021): el horario de su
 * día, abierto todo el día, y una página de `start` a `end` (en segundos desde T0) con ticks en
 * los segundos `ticks`. Su perfil termina en `endSecond`, y su umbral es de 2 s.
 */
export function publishHistory(
  reader: MemoryReader,
  input: {
    readonly start: number;
    readonly end: number;
    readonly ticks: readonly number[];
    readonly endSecond: number;
    readonly log_number?: number;
    readonly first_segment?: number;
    readonly symbol?: string;
    /** El precio de cada tick; `100.5` si no. */
    readonly prices?: readonly string[];
  },
): SeriesDataset {
  const symbol = input.symbol ?? SYMBOL;
  const day = new Date(T0 * 1000).toISOString().slice(0, 10);
  const session = `{"echo_req":{"req_id":1,"trading_times":"${day}"},"msg_type":"trading_times","req_id":1,"trading_times":{"markets":[{"name":"x","submarkets":[{"name":"x","symbols":[{"name":"x","times":{"close":["23:59:59"],"open":["00:00:00"]},"underlying_symbol":"${symbol}"}]}]}]}}`;
  const times = input.ticks.map((second) => String(T0 + second)).join(',');
  const prices = input.ticks.map((_, index) => input.prices?.[index] ?? '100.5').join(',');
  const page = `{"echo_req":{"end":"${String(T0 + input.end)}","req_id":8,"start":${String(T0 + input.start)},"style":"ticks","ticks_history":"${symbol}"},"history":{"prices":[${prices}],"times":[${times}]},"msg_type":"history","pip_size":2,"req_id":8}`;
  const received = T0 + input.end + 60;
  const profile = {
    block_seconds: 14_400,
    count: 1000,
    end_epoch: T0 + input.endSecond,
    maximum_tick_gap_ms: 2000,
    profile_id: 'deriv_options-lotes-v1-historia-synth',
    quality_rule_version: '4.1.0',
    source: 'deriv_options',
    start_epoch: T0,
    symbol,
    tranche_seconds: 900,
  };
  const publication = buildBatchDatasetPublication({
    ...locations,
    connector_version: 'deriv-options-lotes-1.0.0',
    encodeObject: gzipEncoder,
    publication_id: publicationId(),
    published_at_utc: '2026-02-01T00:00:00.000Z',
    quality_profile_bytes: Buffer.from(canonicalJson(profile as JsonValue)),
    segments: [[batchFrame(session, received), batchFrame(page, received + 1)]],
    source_schema_bytes: batchSchema,
    source_schema_release: 'synthetic-v1',
  });
  return store(reader, publication, {
    first_segment: input.first_segment ?? 0,
    log_number: input.log_number ?? 1,
    segments: 1,
    sequence: 'lotes_historia_r_100',
  });
}

/** Un dataset de los registros de los lotes, sin leerlo: las pruebas de la forma no lo abren. */
export function recordsDataset(
  sequence: string,
  log_number: number,
  first_segment: number,
  last_segment = first_segment,
): SeriesDataset {
  const id = sha256Hex(`${sequence}:${String(log_number)}:${String(first_segment)}`);
  return {
    dataset_id: `sha256:${id}`,
    first_segment,
    last_segment,
    log_number,
    manifest: {
      manifest_document_sha256: id,
      manifest_key: `datasets/manifests/${id}.json`,
      manifest_object_bytes_sha256: id,
    },
    sequence,
    verified: true,
  };
}
