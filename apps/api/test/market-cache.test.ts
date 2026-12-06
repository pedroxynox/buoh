import { Readable } from 'node:stream';

import {
  InMemoryObjectStore,
  logLocation,
  ObjectReadError,
} from '@buoh/market-data-worker/lectura';
import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';

import {
  CHART_CACHE_ITEMS,
  CHART_SEQUENCES,
  createChartSegmentsCache,
  createMarketDataReader,
  LruCache,
  ObjectBytesCache,
  OBJECT_CACHE_BYTES,
  OBJECT_CACHE_MAX_OBJECT_BYTES,
  readOnlyObjects,
  STORAGE_READ_TIMEOUT_MS,
  storageObjects,
} from '../src/data/market.js';
import { StorageUnavailableError } from '../src/errors.js';
import { useDeterminismGuards } from './support.js';

// Las piezas del lector de R2 de la API que no necesitan PostgreSQL (ADR-0019 §8): las dos cachés,
// con su tope, y el almacenamiento en solo lectura, que guarda los objetos pequeños de contenido y
// convierte un fallo de R2 en `StorageUnavailableError`.
useDeterminismGuards();

const KEY = (n: number) => `sha256/${n.toString(16).padStart(64, '0')}`;

describe('LruCache', () => {
  it('guarda hasta su tope y saca la que hace más que no se usa', () => {
    const cache = new LruCache<string>(2);
    cache.set('a', '1');
    cache.set('b', '2');
    expect(cache.get('a')).toBe('1');
    cache.set('c', '3');
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')).toBe('1');
    expect(cache.get('c')).toBe('3');
    expect(cache.size).toBe(2);
  });

  it('con pesos, saca las más viejas hasta caber, y no guarda una que pesa más que el tope', () => {
    const cache = new LruCache<number[]>(10, (items) => items.length);
    cache.set('a', [1, 2, 3, 4]);
    cache.set('b', [1, 2, 3, 4]);
    expect(cache.weight).toBe(8);
    cache.set('c', [1, 2, 3, 4, 5, 6]);
    expect(cache.get('a')).toBeUndefined();
    expect(cache.get('b')).toHaveLength(4);
    expect(cache.get('c')).toHaveLength(6);
    expect(cache.weight).toBe(10);
    // Volver a guardar una clave no suma su peso dos veces.
    cache.set('c', [1, 2]);
    expect(cache.weight).toBe(6);
    cache.set('grande', new Array<number>(11).fill(0));
    expect(cache.get('grande')).toBeUndefined();
    expect(cache.weight).toBe(6);
    expect(cache.size).toBe(2);
  });

  it('el tope del gráfico son los ticks de los 312 segmentos de 5 minutos de R_100, uno cada 2 s', () => {
    expect(CHART_CACHE_ITEMS).toBe(312 * 150);
  });

  it('la caché del gráfico pesa cada segmento por sus elementos: un segmento del oro pesa el doble', () => {
    const tick = { kind: 'stop' } as const;
    const r100 = new Array<typeof tick>(150).fill(tick);
    const gold = new Array<typeof tick>(300).fill(tick);
    const cache = createChartSegmentsCache();
    for (let index = 0; index < 312; index += 1) {
      cache.set(`r100:${String(index)}`, r100);
    }
    expect(cache.weight).toBe(CHART_CACHE_ITEMS);
    expect(cache.size).toBe(312);
    // Los 144 segmentos de 12 horas del oro sacan los de R_100 que hace más que no se usan.
    for (let index = 0; index < 144; index += 1) {
      cache.set(`oro:${String(index)}`, gold);
    }
    expect(cache.weight).toBeLessThanOrEqual(CHART_CACHE_ITEMS);
    expect(cache.size).toBe(144 + 24);
    expect(cache.get('r100:0')).toBeUndefined();
    expect(cache.get('r100:311')).toHaveLength(150);
    // Un segmento sin elementos pesa 1.
    cache.set('vacio', []);
    expect(cache.get('vacio')).toEqual([]);
  });
});

describe('CHART_SEQUENCES', () => {
  it('cada símbolo del gráfico lee su secuencia de logs (ADR-0021 §1)', () => {
    expect(CHART_SEQUENCES.R_100).toMatchObject({ name: 'R_100', schemaStem: 'buoh_log_' });
    expect(CHART_SEQUENCES.frxXAUUSD).toMatchObject({
      name: 'frxXAUUSD',
      schemaStem: 'buoh_frxxauusd_log_',
    });
  });
});

describe('ObjectBytesCache', () => {
  it('guarda hasta su tope de bytes, sin objetos mayores que el máximo, y saca los más viejos', () => {
    const cache = new ObjectBytesCache(10, 4);
    cache.set('a', new Uint8Array(4));
    cache.set('b', new Uint8Array(4));
    cache.set('grande', new Uint8Array(5));
    expect(cache.get('grande')).toBeUndefined();
    expect(cache.get('a')?.byteLength).toBe(4);
    cache.set('c', new Uint8Array(4));
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')?.byteLength).toBe(4);
    expect(cache.bytes).toBe(8);
  });

  it('caben los source events de unos 18 segmentos del abierto, y ningún segmento cerrado', () => {
    expect(OBJECT_CACHE_BYTES / 700 / 160).toBeGreaterThan(18);
    // Un segmento cerrado de producción pesa unos 12 KB comprimido.
    expect(OBJECT_CACHE_MAX_OBJECT_BYTES).toBeLessThan(12_000);
  });
});

describe('readOnlyObjects', () => {
  it('lee una vez cada objeto pequeño de contenido, por log, y nunca escribe', async () => {
    const store = new InMemoryObjectStore('buoh-captura');
    await store.putIfAbsent(KEY(1), new Uint8Array([1, 2, 3]));
    let reads = 0;
    const counted = {
      bucket: store.bucket,
      get: (key: string, max: number) => {
        reads += 1;
        return store.get(key, max);
      },
    };
    const cache = new ObjectBytesCache(1024, 16);
    const log2 = readOnlyObjects(counted, cache, 'logs/000002/');
    expect([...(await log2.get(KEY(1), 3))]).toEqual([1, 2, 3]);
    expect([...(await log2.get(KEY(1), 3))]).toEqual([1, 2, 3]);
    expect(reads).toBe(1);
    // El mismo hash en otro log es otro objeto.
    await readOnlyObjects(counted, cache, 'logs/000003/').get(KEY(1), 3);
    expect(reads).toBe(2);
    // Lo guardado respeta el tamaño de la fila, como el almacén.
    await expect(log2.get(KEY(1), 2)).rejects.toBeInstanceOf(ObjectReadError);
    await expect(log2.putIfAbsent(KEY(2), new Uint8Array([1]), 'application/json')).rejects.toThrow(
      TypeError,
    );
    expect(store.objects.has(KEY(2))).toBe(false);
  });

  it('una clave que no es de contenido no se guarda', async () => {
    const store = new InMemoryObjectStore('buoh-captura');
    await store.putIfAbsent('manifests/x.json', new Uint8Array([1]));
    let reads = 0;
    const objects = readOnlyObjects(
      {
        bucket: store.bucket,
        get: (key: string, max: number) => {
          reads += 1;
          return store.get(key, max);
        },
      },
      new ObjectBytesCache(1024, 16),
      'logs/000002/',
    );
    await objects.get('manifests/x.json', 1);
    await objects.get('manifests/x.json', 1);
    expect(reads).toBe(2);
  });

  it('un objeto que falta sigue siendo ObjectReadError; cualquier otro fallo de R2, StorageUnavailableError con su motivo', async () => {
    const store = new InMemoryObjectStore('buoh-captura');
    const cache = new ObjectBytesCache(1024, 16);
    await expect(readOnlyObjects(store, cache, '').get(KEY(9), 10)).rejects.toMatchObject({
      name: 'ObjectReadError',
      reason: 'not_found',
    });
    const failing = readOnlyObjects(
      {
        bucket: 'buoh-captura',
        get: () =>
          Promise.reject(
            Object.assign(new Error('https://cuenta.r2.cloudflarestorage.com no responde'), {
              name: 'TimeoutError',
            }),
          ),
      },
      cache,
      '',
    );
    const error = await failing.get(KEY(1), 10).catch((value: unknown) => value);
    expect(error).toBeInstanceOf(StorageUnavailableError);
    expect((error as StorageUnavailableError).reason).toBe('TimeoutError');
    expect((error as Error).message).not.toContain('cuenta');
  });
});

describe('createMarketDataReader', () => {
  it('lee un gráfico a la vez, también de otro símbolo: el siguiente no empieza hasta que termina el anterior, aunque falle', async () => {
    // Un pool que no responde hasta que la prueba lo suelta: cada gráfico empieza listando los logs
    // de su secuencia.
    const queries: unknown[] = [];
    const answers: ((failure?: Error) => void)[] = [];
    const pool = {
      query: (text: string, values: unknown[]) => {
        queries.push(values[0]);
        return new Promise((resolve, reject) => {
          answers.push((failure) => {
            if (failure === undefined) {
              resolve({ rows: [] });
            } else {
              reject(failure);
            }
          });
        });
      },
    };
    const market = createMarketDataReader({
      pool: pool as unknown as Pool,
      objects: () => {
        throw new Error('sin logs no se lee R2');
      },
      clock: () => Date.parse('2026-11-08T12:00:00.000Z'),
    });
    const settle = async () => {
      for (let turn = 0; turn < 20; turn += 1) {
        await Promise.resolve();
      }
    };
    const first = market.chart(1, 'R_100');
    const second = market.chart(6, 'frxXAUUSD');
    const third = market.chart(24, 'R_100');
    await settle();
    expect(queries).toHaveLength(1);
    answers[0]?.(Object.assign(new Error('se cortó'), { code: 'ECONNRESET' }));
    await expect(first).rejects.toMatchObject({ code: 'ECONNRESET' });
    await settle();
    expect(queries).toHaveLength(2);
    answers[1]?.();
    await expect(second).resolves.toMatchObject({
      log: null,
      symbol: 'frxXAUUSD',
      from_utc: '2026-11-08T06:00:00.000Z',
    });
    await settle();
    expect(queries).toHaveLength(3);
    answers[2]?.();
    await expect(third).resolves.toMatchObject({
      log: null,
      symbol: 'R_100',
      from_utc: '2026-11-07T12:00:00.000Z',
    });
    expect(queries[0]).toBe(queries[2]);
    expect(String(queries[1])).toContain('buoh_frxxauusd_log_');
    expect(String(queries[0])).not.toContain('frxxauusd');
  });
});

describe('storageObjects', () => {
  it('cada lectura de R2 tiene su plazo: un cuerpo que deja de llegar se corta, y la respuesta es storage_unavailable', async () => {
    // Un cliente S3 falso, sin red: `HeadObject` responde y `GetObject` deja el cuerpo a medias.
    const stalled = new Readable({ read: () => undefined });
    stalled.push(new Uint8Array(10));
    const keys: unknown[] = [];
    const client = {
      send: (command: { constructor: { name: string }; input: { Key?: unknown } }) => {
        keys.push(command.input.Key);
        return Promise.resolve(
          command.constructor.name === 'HeadObjectCommand'
            ? { ContentLength: 1000 }
            : { Body: stalled },
        );
      },
    };
    expect(STORAGE_READ_TIMEOUT_MS).toBe(10_000);
    const log = logLocation(2);
    const objects = storageObjects(client as never, 'buoh-captura', 20)(log);
    expect(objects.bucket).toBe('buoh-captura');
    const failure = await readOnlyObjects(objects, new ObjectBytesCache(1024, 16), log.prefix)
      .get(KEY(1), 5000)
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(StorageUnavailableError);
    expect((failure as StorageUnavailableError).reason).toBe('TimeoutError');
    expect(stalled.destroyed).toBe(true);
    expect(keys).toEqual([`${log.prefix}${KEY(1)}`, `${log.prefix}${KEY(1)}`]);
  });
});
