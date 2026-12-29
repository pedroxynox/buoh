import { gzipSync } from 'node:zlib';

import {
  canonicalJson,
  sha256Hex,
  type JsonValue,
  type LogicalArtifactRef,
  type StorageObjectRef,
} from '@buoh/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  BacktestError,
  PART_MAX_LINE_BYTES,
  PART_MAX_LOGICAL_BYTES,
  PART_MAX_OBJECT_BYTES,
  readDatasetManifest,
  readPart,
  readParts,
  type BacktestErrorCode,
  type SeriesDataset,
} from '../src/index.js';
import { A, at, Log, MemoryReader, publishHistory, publishLive } from './support/datasets.js';
import { catalogFrame, publishRecords, sessionFrame } from './support/records.js';

// La lectura por partes (ADR-0024 §8): cada objeto se verifica por su hash físico antes de
// descomprimirlo, no pasa de 32 MiB físicos ni de 64 MiB lógicos (`part_too_large`), se
// descomprime en flujo con 64 KiB por línea, cada línea se valida con su contrato y al final se
// comprueban su hash lógico y su número de registros (`part_integrity_failed`). Sin red, reloj ni
// azar (F1-VECTOR-001).

beforeEach(() => {
  vi.spyOn(Date, 'now').mockImplementation(() => {
    throw new Error('El reloj real no está permitido en el backtest.');
  });
  vi.spyOn(Math, 'random').mockImplementation(() => {
    throw new Error('Math.random no está permitido en el backtest.');
  });
  vi.stubGlobal('fetch', () => {
    throw new Error('La red no está permitida en el backtest.');
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function codeOf(promise: Promise<unknown>): Promise<BacktestErrorCode | 'ok'> {
  try {
    await promise;
    return 'ok';
  } catch (error) {
    if (error instanceof BacktestError) {
      return error.code;
    }
    throw error;
  }
}

function liveLog(): Log {
  return new Log()
    .opened(A, null, at(0))
    .tick(A, 1)
    .tick(A, 2, '100.250')
    .tick(A, 3, '100.375')
    .tick(A, 4, '100.500');
}

describe('un dataset publicado', () => {
  it('da sus source events parte a parte, en su orden, verificados', async () => {
    const reader = new MemoryReader();
    const { events } = liveLog();
    const segments = [events.slice(0, 3), events.slice(3)];
    const dataset = publishLive(reader, segments, { first_segment: 0, log_number: 1 });
    const manifest = await readDatasetManifest(reader, dataset);
    expect(manifest.dataset_id).toBe(dataset.dataset_id);
    const parts = [];
    for await (const part of readParts(reader, manifest, 'source_events')) {
      parts.push(part);
    }
    expect(parts.map((part) => [part.artifact_id, part.segment_index, part.records])).toEqual([
      ['source_events:000000', 0, segments[0]],
      ['source_events:000001', 1, segments[1]],
    ]);
  });

  it('no lee normalized_ticks de la captura, que tienen las marcas del dataset (§2)', async () => {
    const reader = new MemoryReader();
    const dataset = publishLive(reader, [liveLog().events], { first_segment: 0, log_number: 1 });
    const manifest = await readDatasetManifest(reader, dataset);
    await expect(readParts(reader, manifest, 'normalized_ticks').next()).rejects.toThrow(TypeError);
  });

  it('da los ticks y las incidencias de un dataset de los lotes', async () => {
    const reader = new MemoryReader();
    const dataset = publishHistory(reader, { end: 7, endSecond: 7, start: 0, ticks: [0, 2, 6] });
    const manifest = await readDatasetManifest(reader, dataset);
    const ticks = [];
    for await (const part of readParts(reader, manifest, 'normalized_ticks')) {
      ticks.push(...part.records.map((tick) => tick.event_time_utc));
    }
    const incidents = [];
    for await (const part of readParts(reader, manifest, 'quality_incidents')) {
      incidents.push(...part.records.map((incident) => incident.incident_type));
    }
    expect(ticks).toEqual([at(0), at(2), at(6)]);
    expect(incidents).toEqual(['tick_gap']);
  });

  it('falla con un byte cambiado en una parte o con la parte que falta', async () => {
    const reader = new MemoryReader();
    const dataset = publishLive(reader, [liveLog().events], { first_segment: 0, log_number: 1 });
    const manifest = await readDatasetManifest(reader, dataset);
    const object = manifest.storage_objects.find((item) => item.role === 'source_events');
    const key = object?.uri.replace('s3://synthetic/', '') ?? '';
    const bytes = reader.objects.get(key) ?? new Uint8Array();
    const changed = Uint8Array.from(bytes);
    changed[changed.length - 1] = (changed.at(-1) ?? 0) ^ 1;
    reader.objects.set(key, changed);
    expect(await codeOf(readParts(reader, manifest, 'source_events').next())).toBe(
      'part_integrity_failed',
    );
    reader.objects.delete(key);
    expect(await codeOf(readParts(reader, manifest, 'source_events').next())).toBe(
      'part_integrity_failed',
    );
  });
});

describe('el manifiesto', () => {
  it('falla si sus bytes no son los de su SHA-256 o no es el de su dataset', async () => {
    const reader = new MemoryReader();
    const dataset = publishLive(reader, [liveLog().events], { first_segment: 0, log_number: 1 });
    const other = publishLive(reader, [liveLog().tick(A, 5).events], {
      first_segment: 0,
      log_number: 2,
    });
    expect(
      await codeOf(readDatasetManifest(reader, { ...dataset, manifest: other.manifest })),
    ).toBe('part_integrity_failed');
    for (const field of ['manifest_document_sha256', 'manifest_object_bytes_sha256'] as const) {
      expect(
        await codeOf(
          readDatasetManifest(reader, {
            ...dataset,
            manifest: { ...dataset.manifest, [field]: other.manifest[field] },
          }),
        ),
      ).toBe('part_integrity_failed');
    }
    const bytes = reader.objects.get(dataset.manifest.manifest_key) ?? new Uint8Array();
    reader.objects.set(
      dataset.manifest.manifest_key,
      Buffer.concat([Buffer.from(bytes), Buffer.from(' ')]),
    );
    expect(await codeOf(readDatasetManifest(reader, dataset))).toBe('part_integrity_failed');
  });

  it('falla con part_too_large si pasa de 16 MiB', async () => {
    const reader = new MemoryReader();
    const dataset = publishLive(reader, [liveLog().events], { first_segment: 0, log_number: 1 });
    reader.objects.set(dataset.manifest.manifest_key, new Uint8Array(16 * 1024 * 1024 + 1));
    expect(await codeOf(readDatasetManifest(reader, dataset))).toBe('part_too_large');
  });

  /** El manifiesto del dataset con su core cambiado, firmado otra vez, con su nuevo `dataset_id`. */
  function resigned(
    reader: MemoryReader,
    dataset: SeriesDataset,
    change: (core: Record<string, unknown>) => void,
  ) {
    const manifest = JSON.parse(
      Buffer.from(reader.objects.get(dataset.manifest.manifest_key) ?? []).toString('utf8'),
    ) as { manifest_core: Record<string, unknown>; dataset_id: string };
    change(manifest.manifest_core);
    manifest.dataset_id = `sha256:${sha256Hex(canonicalJson(manifest.manifest_core as JsonValue))}`;
    const bytes = Buffer.from(canonicalJson(manifest as unknown as JsonValue));
    const digest = sha256Hex(bytes);
    const key = `datasets/manifests/${digest}.json`;
    reader.objects.set(key, bytes);
    return {
      dataset_id: manifest.dataset_id,
      manifest: {
        manifest_document_sha256: digest,
        manifest_key: key,
        manifest_object_bytes_sha256: digest,
      },
    };
  }

  it('lee el manifiesto firmado otra vez sin cambios, la base de los casos siguientes', async () => {
    const reader = new MemoryReader();
    const dataset = publishLive(reader, [liveLog().events], { first_segment: 0, log_number: 1 });
    expect(
      await codeOf(
        readDatasetManifest(
          reader,
          resigned(reader, dataset, () => undefined),
        ),
      ),
    ).toBe('ok');
  });

  it.each([
    ['las reglas', { normalizer_version: '9.0.0', quality_rule_version: '9.0.0' }],
    ['el normalizador', { normalizer_version: '9.9.9' }],
    ['la segmentación', { segment_policy_version: '9.9.9' }],
    ['un contrato', { source_event_schema_version: '9.9.9' }],
    ['las condiciones', { condition_event_schema_version: '9.9.9' }],
    ['los ticks de los lotes', { market_tick_schema_version: '1.1.0' }],
    ['las incidencias', { incident_schema_version: '9.9.9' }],
    ['las incidencias de otras reglas', { incident_schema_version: '3.0.0' }],
  ])('rechaza una versión de %s que no conoce, sin adivinar (§7)', async (_name, change) => {
    const reader = new MemoryReader();
    const dataset = publishLive(reader, [liveLog().events], { first_segment: 0, log_number: 1 });
    const code = await codeOf(
      readDatasetManifest(
        reader,
        resigned(reader, dataset, (core) => Object.assign(core, change)),
      ),
    );
    expect(code).toBe('version_unsupported');
  });

  it('lee un dataset de los horarios con las reglas 6.0.0 del perfil v2, atadas a las incidencias 3.0.0 y a su normalizador', async () => {
    // Precisión del PR del catálogo de los horarios en ADR-0012 §7.
    const reader = new MemoryReader();
    const dataset = publishRecords(reader, {
      profile_version: 'v2',
      segments: [[sessionFrame('2026-01-01', 'R_100', 0), catalogFrame(0)]],
      sequence: 'lotes_horarios',
      symbols: ['R_100'],
    });
    expect(await codeOf(readDatasetManifest(reader, dataset))).toBe('ok');
    for (const change of [
      { incident_schema_version: '3.1.0' },
      { normalizer_version: '4.0.0' },
      { normalizer_version: '4.3.0', quality_rule_version: '4.3.0' },
    ]) {
      const code = await codeOf(
        readDatasetManifest(
          reader,
          resigned(reader, dataset, (core) => Object.assign(core, change)),
        ),
      );
      expect(code, JSON.stringify(change)).toBe('version_unsupported');
    }
  });

  it.each([
    ['la segmentación de la captura', { segment_policy_version: '1.0.0' }],
    ['los ticks de la captura', { market_tick_schema_version: '1.0.0' }],
    ['las ofertas', { contract_offer_schema_version: '9.9.9' }],
    ['las cotizaciones', { contract_quote_schema_version: '9.9.9' }],
    ['las velas', { market_candle_schema_version: '9.9.9' }],
    ['los horarios', { trading_session_schema_version: '9.9.9' }],
  ])('rechaza un dataset de los lotes con una versión de %s', async (_name, change) => {
    const reader = new MemoryReader();
    const dataset = publishHistory(reader, { end: 7, endSecond: 7, start: 0, ticks: [0, 2, 6] });
    const code = await codeOf(
      readDatasetManifest(
        reader,
        resigned(reader, dataset, (core) => Object.assign(core, change)),
      ),
    );
    expect(code).toBe('version_unsupported');
  });
});

describe('una parte', () => {
  const event = liveLog().events[1] as unknown as JsonValue;
  const line = `${canonicalJson(event)}\n`;

  /** Una parte de `source_events` con su texto lógico, en gzip, guardada por su SHA-256. */
  function part(
    reader: MemoryReader,
    logical: Buffer,
    options: { records?: number; logicalSha?: string; size?: number; plain?: boolean } = {},
  ): { object: StorageObjectRef; artifact: LogicalArtifactRef } {
    const bytes = options.plain === true ? logical : gzipSync(logical);
    const objectSha = sha256Hex(bytes);
    reader.objects.set(`datasets/sha256/${objectSha}`, bytes);
    const logicalSha = options.logicalSha ?? sha256Hex(logical);
    const records = options.records ?? logical.toString('utf8').split('\n').length - 1;
    return {
      artifact: {
        artifact_id: 'source_events:000000',
        logical_content_sha256: logicalSha,
        record_count: records,
        role: 'source_events',
        segment_index: 0,
      },
      object: {
        artifact_id: 'source_events:000000',
        compression: options.plain === true ? 'none' : 'gzip',
        logical_content_sha256: logicalSha,
        media_type: 'application/x-ndjson',
        object_bytes_sha256: objectSha,
        role: 'source_events',
        size_bytes: options.size ?? bytes.byteLength,
        uri: `s3://synthetic/datasets/sha256/${objectSha}`,
        ...(options.plain === true
          ? {}
          : { writer_name: 'node:zlib', writer_version: 'synthetic' }),
      },
    };
  }

  async function codeFor(
    logical: Buffer,
    options?: Parameters<typeof part>[2],
  ): Promise<BacktestErrorCode | 'ok'> {
    const reader = new MemoryReader();
    const { artifact, object } = part(reader, logical, options);
    return codeOf(readPart(reader, object, artifact, 'source_events'));
  }

  it('se lee entera con sus líneas en JCS, su contrato, su hash y su número', async () => {
    expect(await codeFor(Buffer.from(line.repeat(3)))).toBe('ok');
  });

  it('falla con un número de registros o un hash lógico que no son los suyos', async () => {
    expect(await codeFor(Buffer.from(line.repeat(3)), { records: 2 })).toBe(
      'part_integrity_failed',
    );
    expect(await codeFor(Buffer.from(line), { logicalSha: sha256Hex('otro') })).toBe(
      'part_integrity_failed',
    );
  });

  it('falla con una línea que no está en JCS, que no cumple su contrato o sin salto final', async () => {
    expect(
      await codeFor(Buffer.from(`${JSON.stringify(event, null, 1).replace(/\n/gu, '')}\n`)),
    ).toBe('part_integrity_failed');
    expect(await codeFor(Buffer.from('{"kind":"otro"}\n'))).toBe('part_integrity_failed');
    expect(await codeFor(Buffer.from(line.slice(0, -1)), { records: 1 })).toBe(
      'part_integrity_failed',
    );
    expect(await codeFor(Buffer.from('\n'), { records: 1 })).toBe('part_integrity_failed');
  });

  it('falla con una línea de más de 64 KiB, aunque cumpla su contrato', async () => {
    const frame = new Log().raw(
      A,
      `{"msg_type":"ping","x":"${'a'.repeat(PART_MAX_LINE_BYTES)}"}`,
      at(1),
    ).events[0] as unknown as JsonValue;
    expect(await codeFor(Buffer.from(`${canonicalJson(frame)}\n`), { records: 1 })).toBe(
      'part_integrity_failed',
    );
  });

  it('falla con un número sin JCS, como 1e400, con gzip o sin él', async () => {
    const logical = Buffer.from('{"a":1e400}\n');
    expect(await codeFor(logical)).toBe('part_integrity_failed');
    expect(await codeFor(logical, { plain: true })).toBe('part_integrity_failed');
  });

  it('admite una línea de 64 KiB justos, sin su salto, y no una de un byte más', async () => {
    const frame = (filler: number) =>
      canonicalJson(
        new Log().raw(A, `{"msg_type":"ping","x":"${'a'.repeat(filler)}"}`, at(1))
          .events[0] as unknown as JsonValue,
      );
    const base = Buffer.byteLength(frame(0));
    const lineOf = (length: number) => Buffer.from(`${frame(length - base)}\n`);
    expect(lineOf(PART_MAX_LINE_BYTES).byteLength).toBe(PART_MAX_LINE_BYTES + 1);
    expect(await codeFor(lineOf(PART_MAX_LINE_BYTES), { records: 1 })).toBe('ok');
    expect(await codeFor(lineOf(PART_MAX_LINE_BYTES + 1), { records: 1 })).toBe(
      'part_integrity_failed',
    );
  });

  it('falla con un texto sin salto final, aunque su hash y su número de registros cuadren', async () => {
    expect(await codeFor(Buffer.from(line.slice(0, -1)), { records: 0 })).toBe(
      'part_integrity_failed',
    );
  });

  it('falla si su URI no termina en su SHA-256', async () => {
    const reader = new MemoryReader();
    const { artifact, object } = part(reader, Buffer.from(line));
    const bytes = reader.objects.get(`datasets/sha256/${object.object_bytes_sha256}`);
    for (const key of [
      `datasets/otro/${object.object_bytes_sha256}`,
      `datasets/sha256/${'0'.repeat(64)}`,
    ]) {
      reader.objects.set(key, bytes ?? new Uint8Array());
      const moved = { ...object, uri: `s3://synthetic/${key}` };
      expect(await codeOf(readPart(reader, moved, artifact, 'source_events'))).toBe(
        'part_integrity_failed',
      );
    }
  });

  it('falla con part_too_large si pasa de 32 MiB físicos, antes de leerla', async () => {
    const reader = new MemoryReader();
    const { artifact, object } = part(reader, Buffer.from(line), {
      size: PART_MAX_OBJECT_BYTES + 1,
    });
    expect(await codeOf(readPart(reader, object, artifact, 'source_events'))).toBe(
      'part_too_large',
    );
    expect(reader.reads).toEqual([]);
  });

  it('falla con part_too_large si pasa de 64 MiB al descomprimirla', async () => {
    const copies = Math.floor(PART_MAX_LOGICAL_BYTES / Buffer.byteLength(line)) + 1;
    expect(await codeFor(Buffer.from(line.repeat(copies)))).toBe('part_too_large');
  }, 60_000);

  it('falla si sus bytes no son los de su SHA-256, aunque den las mismas líneas', async () => {
    const reader = new MemoryReader();
    const logical = Buffer.from(line.repeat(3));
    const { artifact, object } = part(reader, logical);
    // Otro gzip de las mismas líneas: el mismo hash lógico, otros bytes.
    const other = gzipSync(logical, { level: 1 });
    expect(sha256Hex(other)).not.toBe(object.object_bytes_sha256);
    reader.objects.set(`datasets/sha256/${object.object_bytes_sha256}`, other);
    expect(
      await codeOf(
        readPart(reader, { ...object, size_bytes: other.byteLength }, artifact, 'source_events'),
      ),
    ).toBe('part_integrity_failed');
  });
});
