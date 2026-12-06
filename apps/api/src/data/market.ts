import {
  DATA_CHART_MAX_HOURS,
  DATA_CHART_SYMBOLS,
  type DataCatalog,
  type DataChart,
  type DataChartSymbol,
} from '@buoh/contracts';
import {
  createDerivLogProfile,
  DERIV_SCHEMA_RELEASE,
  DERIV_SOURCE,
  failureReason,
  LiveCheckpointLookup,
  liveSequenceOf,
  LogReadError,
  ObjectReadError,
  PostgresCatalogStore,
  PostgresSourceLogStore,
  readChartWindow,
  readLogQualityProfile,
  readStoredSourceSchema,
  S3ObjectStore,
  SourceEventLog,
  type ChartItem,
  type ChartSegmentCache,
  type ExpectedSchemaArchive,
  type LogLocation,
  type ObjectStore,
  type SourceLogStore,
} from '@buoh/market-data-worker/lectura';
import type { Pool } from 'pg';

import { StorageUnavailableError } from '../errors.js';
import { activeCaptureLog, type CaptureSequence } from './reader.js';

/**
 * Las lecturas de R2 del sistema de datos (ADR-0019 §8), con el pool de `buoh_api_lectura` y el
 * token `api` de R2: el catálogo de Deriv del log activo de R_100 y el gráfico de R_100 o del oro, del
 * log activo de su secuencia (ADR-0021 §1 y §5). Ninguna escribe ni deriva el log entero: el gráfico
 * lee solo los segmentos de su ventana y parte de los puntos de control (`readChartWindow`).
 */
export interface MarketDataReader {
  /**
   * La última versión del catálogo de Deriv en el log activo de R_100 (`DataCatalog`). Rechaza con el error
   * de PostgreSQL si no responde, con `StorageUnavailableError` si R2 no responde, con
   * `LogsUnreadableError` si hay logs y el rol no puede leer ninguno, y con el error de la lectura si
   * el documento no es el de su fila.
   */
  catalog(): Promise<DataCatalog>;
  /**
   * El gráfico de `symbol` de las últimas `hours` horas del log activo de su secuencia (`DataChart`),
   * hasta la hora de la lectura; `hours` no pasa de la ventana más larga del símbolo
   * (`DATA_CHART_SYMBOL_MAX_HOURS`), que comprueba la ruta. Rechaza como `catalog`, y además con
   * `LogIntegrityError`, `LogNotDerivableError`,
   * `LogProfileUnknownError` (ADR-0020 §4) o `ChartCheckpointError` del log, y con `SourceSchemaMissingError` si el log tiene eventos y no su
   * esquema de fuente. Lee un gráfico a la vez: una petición que llega con otro en curso lo espera.
   */
  chart(hours: number, symbol: DataChartSymbol): Promise<DataChart>;
}

export interface MarketDataReaderDeps {
  /** El pool de lectura (`createReaderPool`). */
  readonly pool: Pool;
  /** El almacenamiento de objetos de la captura, con el prefijo del log (`logs/<n>/`). */
  readonly objects: (log: LogLocation) => Pick<ObjectStore, 'bucket' | 'get'>;
  /** Milisegundos de pared: la hora con que se busca el log activo y el final de la ventana. */
  readonly clock: () => number;
  /**
   * La release de los esquemas de Deriv cuyo esquema de fuente guardó `ingest`: la fijada
   * (`DERIV_SCHEMA_RELEASE`), salvo en las pruebas, que no tienen los esquemas de Deriv.
   */
  readonly schemaRelease?: ExpectedSchemaArchive;
}

/**
 * La secuencia de logs de cada símbolo del gráfico (ADR-0021 §1): la de R_100 y la del oro, en las
 * que escribe `ingest`.
 */
export const CHART_SEQUENCES: Readonly<Record<DataChartSymbol, CaptureSequence>> = Object.freeze(
  Object.fromEntries(
    DATA_CHART_SYMBOLS.map((symbol) => {
      const sequence = liveSequenceOf(symbol);
      if (sequence === null) {
        throw new TypeError(`El símbolo ${symbol} del gráfico no tiene secuencia de logs.`);
      }
      return [symbol, sequence];
    }),
  ) as Record<DataChartSymbol, CaptureSequence>,
);

/**
 * El plazo de cada lectura de un objeto de R2, con su `HeadObject`, su `GetObject` y su cuerpo
 * (ADR-0019 §8): al vencer se corta, y la respuesta es `storage_unavailable`. Sin él, un cuerpo que
 * deja de llegar dejaría esperando a todos los gráficos, que van de uno en uno.
 */
export const STORAGE_READ_TIMEOUT_MS = 10_000;

/**
 * El almacenamiento de objetos de cada log para estas lecturas (`MarketDataReaderDeps.objects`): el
 * bucket de la captura bajo el prefijo del log, con el plazo de cada lectura (`readSignal`).
 */
export function storageObjects(
  client: ConstructorParameters<typeof S3ObjectStore>[0],
  bucket: string,
  timeoutMs = STORAGE_READ_TIMEOUT_MS,
): (log: LogLocation) => S3ObjectStore {
  return (log) =>
    new S3ObjectStore(client, bucket, log.prefix, {
      readSignal: () => AbortSignal.timeout(timeoutMs),
    });
}

const HOUR_MS = 3_600_000;

/**
 * Lo que guarda la API de los segmentos cerrados del gráfico, entre todos los logs y los dos
 * símbolos, en elementos (`ChartItem`, casi todos ticks): los de la ventana más larga de R_100, con
 * un tick cada 2 s, y dos horas más, los 312 segmentos de 5 minutos que guardaba con un solo símbolo.
 * Se cuenta en elementos y no en segmentos porque un segmento del oro, con hasta un tick por segundo,
 * lleva hasta el doble: así la caché no pasa de la memoria medida (`evidencia-memoria-f2-4.md`).
 */
export const CHART_CACHE_ITEMS = (DATA_CHART_MAX_HOURS + 2) * 1800;

/**
 * Los objetos pequeños que guarda la API, hasta 2 MiB entre todos: los source events del segmento
 * abierto, que cada lectura del gráfico vuelve a pedir (`SourceEventLog.open`). Un frame de R_100
 * ocupa unos 700 bytes, así que caben unos 18 segmentos.
 */
export const OBJECT_CACHE_BYTES = 2 * 1024 * 1024;
/** El mayor objeto que se guarda: los source events, no los segmentos cerrados ni el catálogo. */
export const OBJECT_CACHE_MAX_OBJECT_BYTES = 8 * 1024;

/** Un log con eventos sin el esquema de fuente que guarda `ingest` al empezar (ADR-0015 §7). */
export class SourceSchemaMissingError extends Error {
  constructor() {
    super('El log tiene eventos y no tiene su esquema de fuente.');
    this.name = 'SourceSchemaMissingError';
  }
}

/** El esquema de fuente del log tiene otros bytes que los de la release fijada. */
export class SourceSchemaMismatchError extends Error {
  constructor() {
    super('El esquema de fuente del log no es el de la release fijada.');
    this.name = 'SourceSchemaMismatchError';
  }
}

/**
 * Un mapa con un tope del peso de sus entradas, por defecto 1 cada una: al pasarlo, salen las que hace
 * más que no se usan. Una entrada que pesa más que el tope no se guarda.
 */
export class LruCache<V> {
  readonly #entries = new Map<string, V>();
  readonly #limit: number;
  readonly #weightOf: (value: V) => number;
  #weight = 0;

  constructor(limit: number, weightOf: (value: V) => number = () => 1) {
    this.#limit = limit;
    this.#weightOf = weightOf;
  }

  get size(): number {
    return this.#entries.size;
  }

  /** La suma del peso de las entradas guardadas. */
  get weight(): number {
    return this.#weight;
  }

  get(key: string): V | undefined {
    const value = this.#entries.get(key);
    if (value !== undefined) {
      this.#entries.delete(key);
      this.#entries.set(key, value);
    }
    return value;
  }

  set(key: string, value: V): void {
    this.#remove(key);
    const weight = this.#weightOf(value);
    if (weight > this.#limit) {
      return;
    }
    this.#entries.set(key, value);
    this.#weight += weight;
    for (const oldest of this.#entries.keys()) {
      if (this.#weight <= this.#limit) {
        break;
      }
      this.#remove(oldest);
    }
  }

  #remove(key: string): void {
    const value = this.#entries.get(key);
    if (value !== undefined) {
      this.#entries.delete(key);
      this.#weight -= this.#weightOf(value);
    }
  }
}

/**
 * Objetos guardados por su clave, con un tope de bytes entre todos: al pasarlo, salen los que hace
 * más que no se usan. Solo para claves de contenido (`sha256/…`), cuyos bytes no cambian, y que quien
 * lee vuelve a comprobar contra su hash.
 */
export class ObjectBytesCache {
  readonly #entries = new Map<string, Uint8Array>();
  readonly #limit: number;
  readonly #maxObject: number;
  #bytes = 0;

  constructor(limit: number, maxObject: number) {
    this.#limit = limit;
    this.#maxObject = maxObject;
  }

  get bytes(): number {
    return this.#bytes;
  }

  get(key: string): Uint8Array | undefined {
    const value = this.#entries.get(key);
    if (value !== undefined) {
      this.#entries.delete(key);
      this.#entries.set(key, value);
    }
    return value;
  }

  set(key: string, value: Uint8Array): void {
    if (value.byteLength > this.#maxObject || this.#entries.has(key)) {
      return;
    }
    this.#entries.set(key, value);
    this.#bytes += value.byteLength;
    for (const [oldest, bytes] of this.#entries) {
      if (this.#bytes <= this.#limit) {
        break;
      }
      this.#entries.delete(oldest);
      this.#bytes -= bytes.byteLength;
    }
  }
}

/**
 * La caché de los segmentos cerrados del gráfico, entre los dos símbolos: cada segmento pesa sus
 * elementos, y uno sin ninguno, 1, con `CHART_CACHE_ITEMS` de tope.
 */
export function createChartSegmentsCache(): LruCache<readonly ChartItem[]> {
  return new LruCache<readonly ChartItem[]>(CHART_CACHE_ITEMS, (items) =>
    Math.max(1, items.length),
  );
}

/** Una escritura que estas lecturas nunca hacen: si un error de programación la pidiera, falla. */
function refuseWrite(): Promise<never> {
  return Promise.reject(new TypeError('Las lecturas de la API no escriben en ningún almacén.'));
}

/** Solo las claves de contenido se guardan: las demás no son de un log ni del catálogo. */
const CONTENT_KEY = /^sha256\/[0-9a-f]{64}$/u;

/**
 * El almacenamiento de objetos de un log para estas lecturas: sin escribir, con los objetos pequeños
 * guardados en `cache` (`prefix` los separa por log), y con cada fallo que no es un objeto ausente o
 * mayor que su fila (`ObjectReadError`) como `StorageUnavailableError`: R2 no respondió.
 */
export function readOnlyObjects(
  objects: Pick<ObjectStore, 'bucket' | 'get'>,
  cache: ObjectBytesCache,
  prefix: string,
): ObjectStore {
  return {
    bucket: objects.bucket,
    get: async (key, maxBytes) => {
      const cacheable = CONTENT_KEY.test(key);
      const cached = cacheable ? cache.get(prefix + key) : undefined;
      if (cached !== undefined) {
        if (cached.byteLength > maxBytes) {
          throw new ObjectReadError('too_large', key);
        }
        return cached;
      }
      let bytes: Uint8Array;
      try {
        bytes = await objects.get(key, maxBytes);
      } catch (error) {
        if (error instanceof ObjectReadError) {
          throw error;
        }
        throw new StorageUnavailableError(failureReason(error), { cause: error });
      }
      if (cacheable) {
        cache.set(prefix + key, bytes);
      }
      return bytes;
    },
    putIfAbsent: refuseWrite,
  };
}

/** El índice del log en solo lectura, para `SourceEventLog.open`. */
function readOnlyLogStore(store: PostgresSourceLogStore): SourceLogStore {
  return {
    hasSourceEvent: (source, eventId) => store.hasSourceEvent(source, eventId),
    insertClosedSegment: refuseWrite,
    insertIndexRow: refuseWrite,
    insertLiveCheckpoint: refuseWrite,
    listClosedSegments: (source, from, to) => store.listClosedSegments(source, from, to),
    readLiveCheckpoint: (source, versionsSha256, below) =>
      store.readLiveCheckpoint(source, versionsSha256, below),
    readLogState: (source) => store.readLogState(source),
  };
}

/**
 * Lo que rechaza una lectura del log, sin el envoltorio de `LogReadError`: el
 * `StorageUnavailableError` de R2 o el error de PostgreSQL, que la API clasifica con su código. Lo
 * demás, tal cual.
 */
async function unwrapped<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof LogReadError && error.cause instanceof Error) {
      throw error.cause;
    }
    throw error;
  }
}

/** Para `SourceEventLog.open`: estas lecturas nunca cierran un segmento, así que no comprimen. */
const UNUSED_WRITER_VERSION = 'api-read-only';

type LogProfile = ReturnType<typeof createDerivLogProfile>;

export function createMarketDataReader(deps: MarketDataReaderDeps): MarketDataReader {
  const release = deps.schemaRelease ?? DERIV_SCHEMA_RELEASE;
  const objectsCache = new ObjectBytesCache(OBJECT_CACHE_BYTES, OBJECT_CACHE_MAX_OBJECT_BYTES);
  const segments = createChartSegmentsCache();
  /**
   * El perfil del último log de cada símbolo en el que se armó (ADR-0020 §4): sale de su fila de
   * `log_quality_profile` y del esquema fijado en la release, que `ingest` guardó en él. Se vuelve a
   * armar en cada log nuevo, que puede tener otro perfil.
   */
  const profiled = new Map<
    DataChartSymbol,
    { readonly schema: string; readonly profile: LogProfile }
  >();
  /** La cola de los gráficos: uno a la vez. */
  let queue: Promise<unknown> = Promise.resolve();

  const objectsOf = (log: LogLocation) =>
    readOnlyObjects(deps.objects(log), objectsCache, log.prefix);

  // El prefijo separa los logs de las dos secuencias, que cuentan cada una desde 1.
  const segmentCache = (log: LogLocation): ChartSegmentCache => ({
    get: (key) => segments.get(`${log.prefix}:${key}`),
    set: (key, items) => {
      segments.set(`${log.prefix}:${key}`, items);
    },
  });

  /**
   * El perfil del log (ADR-0020 §4), si `ingest` guardó en él el esquema de fuente de la release
   * (ADR-0015 §7), o `null` si no lo guardó: el de medición sin fila de `log_quality_profile`, y el
   * de publicación con la suya (`createDerivLogProfile`). Se arma en cada log nuevo: uno escrito con
   * otra release no tiene ese esquema, y uno preparado después del PR 5 tiene su fila. Un perfil que
   * el código no conoce rechaza con `LogProfileUnknownError`.
   */
  const profileOf = async (
    log: LogLocation,
    objects: ObjectStore,
    symbol: DataChartSymbol,
  ): Promise<LogProfile | null> => {
    const known = profiled.get(symbol);
    if (known?.schema === log.schema) {
      return known.profile;
    }
    const stored = await readStoredSourceSchema(objects, release);
    switch (stored.status) {
      case 'missing':
        return null;
      case 'mismatch':
        throw new SourceSchemaMismatchError();
      case 'found': {
        const profile = createDerivLogProfile({
          row: await readLogQualityProfile(deps.pool, log.schema),
          source_schema_bytes: stored.bytes,
          source_schema_release: release.release,
          symbol,
        });
        profiled.set(symbol, { schema: log.schema, profile });
        return profile;
      }
    }
  };

  const readChart = async (hours: number, symbol: DataChartSymbol): Promise<DataChart> => {
    const { log, now } = await activeCaptureLog(deps, CHART_SEQUENCES[symbol]);
    const from = now - hours * HOUR_MS;
    const base = {
      source: DERIV_SOURCE,
      symbol,
      from_utc: new Date(from).toISOString(),
      to_utc: new Date(now).toISOString(),
    };
    const empty = { offsets_ms: [], quotes: [] };
    if (log === null) {
      return { ...base, log: null, log_started_at_utc: null, ticks: empty, gaps: [] };
    }
    const objects = objectsOf(log);
    const store = new PostgresSourceLogStore(deps.pool, { schema: log.schema });
    const sourceLog = await unwrapped(() =>
      SourceEventLog.open({
        objects,
        source: DERIV_SOURCE,
        store: readOnlyLogStore(store),
        zlibVersion: UNUSED_WRITER_VERSION,
      }),
    );
    const started = sourceLog.firstEventTimeUtc;
    if (started === null) {
      return { ...base, log: log.number, log_started_at_utc: null, ticks: empty, gaps: [] };
    }
    const profile = await profileOf(log, objects, symbol);
    if (profile === null) {
      throw new SourceSchemaMissingError();
    }
    const window = await unwrapped(() =>
      readChartWindow({
        cache: segmentCache(log),
        fromUtc: base.from_utc,
        log: sourceLog,
        lookup: new LiveCheckpointLookup({
          // Un punto de control rechazado lo avisa `data:health` (`checkpoint_rejected`).
          alert: () => undefined,
          profile,
          symbol,
        }),
        segments: store,
        toUtc: base.to_utc,
      }),
    );
    return {
      ...base,
      log: log.number,
      log_started_at_utc: started,
      ticks: {
        offsets_ms: window.ticks.map((tick) => tick.time_ms - from),
        quotes: window.ticks.map((tick) => tick.quote_decimal),
      },
      gaps: window.gaps.map((gap) => ({
        from_utc: new Date(gap.from_ms).toISOString(),
        to_utc: gap.to_ms === null ? null : new Date(gap.to_ms).toISOString(),
        cause: gap.cause,
        history: gap.history,
        reason: gap.reason,
        recovered_ticks: gap.recovered_ticks,
      })),
    };
  };

  return {
    catalog: async () => {
      const { log } = await activeCaptureLog(deps);
      if (log === null) {
        return { log: null, catalog: null };
      }
      const latest = await new PostgresCatalogStore(deps.pool, objectsOf(log), {
        schema: log.schema,
      }).latest(DERIV_SOURCE, 'deriv_active_symbols');
      if (latest === null) {
        return { log: log.number, catalog: null };
      }
      const { snapshot, version } = latest;
      return {
        log: log.number,
        catalog: {
          source: snapshot.source,
          version,
          received_at_utc: snapshot.received_at_utc,
          source_schema_release: snapshot.source_schema_release,
          content_sha256: snapshot.content_sha256,
          // Las entradas de `SourceCatalogSnapshot` 2.0.0: de una versión 1.0.0 guardada, sin
          // `underlying_symbol_type`, que Deriv ya no manda (ADR-0012 §7).
          entries: snapshot.entries.map((entry) => ({
            underlying_symbol: entry.underlying_symbol,
            underlying_symbol_name: entry.underlying_symbol_name,
            market: entry.market,
            submarket: entry.submarket,
            subgroup: entry.subgroup,
            pip_size: entry.pip_size,
            exchange_is_open: entry.exchange_is_open,
            is_trading_suspended: entry.is_trading_suspended,
          })),
        },
      };
    },
    chart: (hours, symbol) => {
      const result = queue.then(() => readChart(hours, symbol));
      queue = result.catch(() => undefined);
      return result;
    },
  };
}
