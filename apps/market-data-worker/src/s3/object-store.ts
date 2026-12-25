import {
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';

import type { WorkerConfig } from '../config.js';
import { ObjectReadError } from '../errors.js';
import { KEY_PREFIX } from '../object-keys.js';
import type { ObjectRequestOptions, ObjectStore } from '../ports.js';

function statusOf(error: unknown): number | undefined {
  return error instanceof S3ServiceException ? error.$metadata.httpStatusCode : undefined;
}

/**
 * El código con el que R2 rechaza, con 409, escribir o borrar una clave que protege una regla de
 * bloqueo del bucket. R2 comprueba la regla antes que `If-None-Match`, así que una clave protegida
 * que ya existe responde así en lugar de 412, y el objeto no cambia (ADR-0018 §10). El SDK lo deja
 * en `name`.
 */
const OBJECT_LOCKED = 'ObjectLockedByBucketPolicy';

/**
 * Si R2 rechazó la petición por la regla de bloqueo del bucket: 409 con `ObjectLockedByBucketPolicy`.
 * Con cualquier otro estado o código es otro error.
 */
export function isObjectLocked(error: unknown): boolean {
  return (
    statusOf(error) === 409 && error instanceof S3ServiceException && error.name === OBJECT_LOCKED
  );
}

/** Si la escritura condicional falló porque la clave ya existe: 412, o el 409 de la regla de bloqueo. */
function keyExists(error: unknown): boolean {
  return statusOf(error) === 412 || isObjectLocked(error);
}

/** El motivo de una señal abortada, como error: el `TimeoutError` de `AbortSignal.timeout`. */
function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('La lectura se canceló.');
}

/**
 * Lee el cuerpo con un tope de bytes. Si `signal` se aborta mientras llega, corta el flujo, y la
 * lectura falla en lugar de seguir esperando.
 */
async function readCapped(
  body: AsyncIterable<Uint8Array>,
  maxBytes: number,
  key: string,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const stream = body as AsyncIterable<Uint8Array> & { destroy?: (error?: Error) => void };
  const cut = () => {
    if (signal !== undefined) {
      stream.destroy?.(abortReason(signal));
    }
  };
  signal?.addEventListener('abort', cut, { once: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    if (signal?.aborted === true) {
      cut();
      throw abortReason(signal);
    }
    for await (const chunk of body) {
      total += chunk.byteLength;
      if (total > maxBytes) {
        throw new ObjectReadError('too_large', key);
      }
      chunks.push(chunk);
    }
  } finally {
    signal?.removeEventListener('abort', cut);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * Los plazos de cada petición del cliente S3, en milisegundos, con los nombres del SDK: el de la
 * conexión y el de la petición entera. Sin ellos ninguna tiene plazo; `data:health` los pide
 * (`openHealthStores`).
 */
export interface S3Timeouts {
  readonly connectionTimeout: number;
  readonly requestTimeout: number;
}

/**
 * El cliente S3 de la configuración, el de todo el worker: estilo de ruta, sin reintentos y con las
 * sumas de comprobación solo cuando la operación las exige, como admite R2 (ADR-0018 §10). Con
 * `timeouts`, cada petición tiene plazo: el SDK pasa esas opciones a su manejador HTTP por defecto
 * (`NodeHttpHandler`, de `@smithy/node-http-handler`, que ya trae `@aws-sdk/client-s3`), y
 * `throwOnRequestTimeout` hace que una petición vencida falle con `TimeoutError` (`ETIMEDOUT`) en
 * lugar de seguir esperando con un aviso en la consola.
 */
export function createS3Client(
  config: Omit<WorkerConfig['s3'], 'keyPrefix'>,
  timeouts?: S3Timeouts,
): S3Client {
  return new S3Client({
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
    endpoint: config.endpoint,
    forcePathStyle: true,
    maxAttempts: 1,
    region: config.region,
    requestChecksumCalculation: 'WHEN_REQUIRED',
    ...(timeouts === undefined
      ? {}
      : { requestHandler: { ...timeouts, throwOnRequestTimeout: true } }),
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
}

export interface S3ObjectStoreOptions {
  /**
   * Una señal nueva para cada lectura (`get`), como `() => AbortSignal.timeout(10_000)`: si se
   * aborta antes de que termine, la lectura se corta, también mientras llega el cuerpo, y `get`
   * rechaza con su motivo, el `TimeoutError` de `AbortSignal.timeout`. Los plazos del cliente
   * (`S3Timeouts`) solo cubren cada petición hasta sus cabeceras. Sin ella, una lectura espera lo
   * que tarde; la usa la API (ADR-0019 §8).
   */
  readonly readSignal?: () => AbortSignal;
}

/**
 * Adaptador S3-compatible (SeaweedFS en local; Cloudflare R2 en producción, ADR-0016). Con
 * `keyPrefix`, cada clave que recibe vive en el bucket bajo ese prefijo, como los objetos de un log
 * de producción bajo `logs/<n>/` (ADR-0018 §6): quien lo usa sigue pidiendo `sha256/<hash>`, y las
 * filas del log no cambian.
 */
export class S3ObjectStore implements ObjectStore {
  readonly bucket: string;
  /** El prefijo de las claves en el bucket; vacío sin prefijo. */
  readonly keyPrefix: string;
  readonly #client: S3Client;
  readonly #readSignal: (() => AbortSignal) | undefined;

  constructor(
    client: S3Client,
    bucket: string,
    keyPrefix = '',
    options: S3ObjectStoreOptions = {},
  ) {
    if (!KEY_PREFIX.test(keyPrefix)) {
      throw new TypeError(
        'El prefijo de las claves son segmentos de minúsculas, cifras, _ y -, cada uno con su /.',
      );
    }
    this.#client = client;
    this.bucket = bucket;
    this.keyPrefix = keyPrefix;
    this.#readSignal = options.readSignal;
  }

  /** El cliente de la configuración (`createS3Client`), bajo su prefijo. */
  static fromConfig(config: WorkerConfig['s3'], timeouts?: S3Timeouts): S3ObjectStore {
    return new S3ObjectStore(createS3Client(config, timeouts), config.bucket, config.keyPrefix);
  }

  /**
   * Escribe la clave con `If-None-Match: *`. Con `options.signal`, la petición se corta si la señal
   * se aborta, y rechaza con su motivo (ADR-0030 §2).
   */
  async putIfAbsent(
    key: string,
    bytes: Uint8Array,
    contentType: string,
    options?: ObjectRequestOptions,
  ): Promise<'created' | 'exists'> {
    const signal = options?.signal;
    try {
      if (signal?.aborted === true) {
        throw abortReason(signal);
      }
      await this.#client.send(
        new PutObjectCommand({
          Body: bytes,
          Bucket: this.bucket,
          ContentLength: bytes.byteLength,
          ContentType: contentType,
          IfNoneMatch: '*',
          Key: this.keyPrefix + key,
        }),
        signal === undefined ? undefined : { abortSignal: signal },
      );
      return 'created';
    } catch (error) {
      // La clave ya existe, sin regla de bloqueo (412) o con ella (409 `ObjectLockedByBucketPolicy`):
      // el objeto no cambió, y el llamador verifica sus bytes antes de confiar en ella. Cualquier
      // otro 409, como uno por escrituras simultáneas en la misma clave, sigue siendo un error.
      if (keyExists(error)) {
        return 'exists';
      }
      // El SDK rechaza una petición cortada con su propio `AbortError`: cuenta el motivo de la señal.
      if (signal?.aborted === true) {
        throw abortReason(signal);
      }
      throw error;
    }
  }

  /**
   * Los bytes de la clave, con `HeadObject` y `GetObject`: `ObjectReadError` si no existe o si pasa
   * de `maxBytes`. Con `readSignal` o con `options.signal`, las dos peticiones y el cuerpo comparten
   * una señal, que se aborta con cualquiera de las dos, y si se aborta rechaza con su motivo.
   */
  async get(key: string, maxBytes: number, options?: ObjectRequestOptions): Promise<Uint8Array> {
    const stored = this.keyPrefix + key;
    const signals = [this.#readSignal?.(), options?.signal].filter(
      (item): item is AbortSignal => item !== undefined,
    );
    const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
    const sendOptions = signal === undefined ? undefined : { abortSignal: signal };
    try {
      if (signal?.aborted === true) {
        throw abortReason(signal);
      }
      const head = await this.#client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: stored }),
        sendOptions,
      );
      if ((head.ContentLength ?? 0) > maxBytes) {
        throw new ObjectReadError('too_large', stored);
      }
      const object = await this.#client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: stored }),
        sendOptions,
      );
      const body = object.Body as AsyncIterable<Uint8Array> | undefined;
      return body === undefined
        ? new Uint8Array()
        : await readCapped(body, maxBytes, stored, signal);
    } catch (error) {
      if (error instanceof ObjectReadError) {
        throw error;
      }
      if (statusOf(error) === 404) {
        throw new ObjectReadError('not_found', stored);
      }
      // El SDK rechaza una petición cortada con su propio `AbortError`: cuenta el motivo de la señal.
      if (signal?.aborted === true) {
        throw abortReason(signal);
      }
      throw error;
    }
  }

  /**
   * Los bytes de la clave con una sola petición `GetObject`, sin `HeadObject`, para el objeto de un
   * evento del log cuyo tamaño da su fila del índice (`byteLength`): el motor de señales lee así cada
   * evento (ADR-0026 §2; precisión de ADR-0019 §8). Compara el tamaño de la respuesta
   * (`ContentLength`) con `byteLength` antes de leer el cuerpo: si no es el mismo, no lo lee y da
   * `size_mismatch`; si el cuerpo trae más bytes que `byteLength`, también. El SHA-256 lo comprueba
   * quien lee. `ObjectReadError` (`not_found`) si no existe. La señal, como en `get`.
   */
  async getSized(
    key: string,
    byteLength: number,
    options?: ObjectRequestOptions,
  ): Promise<SizedRead> {
    if (!Number.isSafeInteger(byteLength) || byteLength < 0) {
      throw new TypeError('El tamaño esperado es un entero no negativo.');
    }
    const stored = this.keyPrefix + key;
    const signals = [this.#readSignal?.(), options?.signal].filter(
      (item): item is AbortSignal => item !== undefined,
    );
    const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
    try {
      if (signal?.aborted === true) {
        throw abortReason(signal);
      }
      const object = await this.#client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: stored }),
        signal === undefined ? undefined : { abortSignal: signal },
      );
      const body = object.Body as
        (AsyncIterable<Uint8Array> & { destroy?: (error?: Error) => void }) | undefined;
      if (object.ContentLength !== byteLength) {
        body?.destroy?.();
        return { kind: 'size_mismatch' };
      }
      const bytes =
        body === undefined ? new Uint8Array() : await readCapped(body, byteLength, stored, signal);
      return bytes.byteLength === byteLength ? { bytes, kind: 'bytes' } : { kind: 'size_mismatch' };
    } catch (error) {
      if (error instanceof ObjectReadError) {
        if (error.reason === 'too_large') {
          return { kind: 'size_mismatch' };
        }
        throw error;
      }
      if (statusOf(error) === 404) {
        throw new ObjectReadError('not_found', stored);
      }
      if (signal?.aborted === true) {
        throw abortReason(signal);
      }
      throw error;
    }
  }

  /**
   * El tamaño en bytes del objeto de la clave, solo con `HeadObject`, sin leer su cuerpo, o `null` si
   * no existe. La usa la API para comprobar que existen las partes de una lista de
   * `buoh-investigacion` (ADR-0023 §6). Con `readSignal`, la petición lleva una señal nueva, y si se
   * aborta rechaza con su motivo.
   */
  async head(key: string): Promise<number | null> {
    const signal = this.#readSignal?.();
    try {
      if (signal?.aborted === true) {
        throw abortReason(signal);
      }
      const head = await this.#client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: this.keyPrefix + key }),
        signal === undefined ? undefined : { abortSignal: signal },
      );
      return head.ContentLength ?? 0;
    } catch (error) {
      if (statusOf(error) === 404) {
        return null;
      }
      if (signal?.aborted === true) {
        throw abortReason(signal);
      }
      throw error;
    }
  }

  /**
   * Los objetos bajo `prefix`, en el orden de sus claves, con `ListObjectsV2` por páginas: su clave
   * sin el prefijo de la configuración, su tamaño y su hora de escritura en el almacenamiento
   * (`LastModified`), en milisegundos UTC. Con más de `maxObjects`, `ObjectReadError` (`too_large`),
   * para no listar sin tope. La usa la API para encontrar el último estado del motor y sus informes
   * en `buoh-investigacion` (PR 6a de ADR-0023 §14) y, desde el PR 2a de ADR-0027 §9, la última nota
   * de la carpeta más nueva de `estado/notas/`. Con `readSignal`, cada página lleva una señal
   * nueva, y si se aborta rechaza con su motivo. Una página sin la forma de `ListObjectsV2` rechaza
   * con `TypeError`.
   */
  async list(prefix: string, maxObjects: number): Promise<readonly ListedObject[]> {
    const listed: ListedObject[] = [];
    let token: string | undefined;
    do {
      const signal = this.#readSignal?.();
      let page: ListPage;
      try {
        if (signal?.aborted === true) {
          throw abortReason(signal);
        }
        page = (await this.#client.send(
          new ListObjectsV2Command({
            Bucket: this.bucket,
            Prefix: this.keyPrefix + prefix,
            ...(token === undefined ? {} : { ContinuationToken: token }),
          }),
          signal === undefined ? undefined : { abortSignal: signal },
        )) as ListPage;
      } catch (error) {
        if (signal?.aborted === true) {
          throw abortReason(signal);
        }
        throw error;
      }
      for (const item of page.Contents ?? []) {
        const { Key: key, LastModified: modified, Size: bytes } = item;
        if (
          typeof key !== 'string' ||
          !key.startsWith(this.keyPrefix + prefix) ||
          typeof bytes !== 'number' ||
          !Number.isSafeInteger(bytes) ||
          bytes < 0 ||
          !(modified instanceof Date) ||
          Number.isNaN(modified.getTime())
        ) {
          throw new TypeError('La página de ListObjectsV2 no tiene la forma esperada.');
        }
        listed.push({
          key: key.slice(this.keyPrefix.length),
          bytes,
          modifiedMs: modified.getTime(),
        });
        if (listed.length > maxObjects) {
          throw new ObjectReadError('too_large', this.keyPrefix + prefix);
        }
      }
      if (page.IsTruncated === true) {
        if (typeof page.NextContinuationToken !== 'string' || page.NextContinuationToken === '') {
          throw new TypeError('La página de ListObjectsV2 no tiene la forma esperada.');
        }
        token = page.NextContinuationToken;
      } else {
        token = undefined;
      }
    } while (token !== undefined);
    return listed;
  }

  /**
   * Las carpetas directas de `prefix`, en el orden de sus claves, con `ListObjectsV2` y el
   * delimitador `/` por páginas: cada una sin el prefijo de la configuración y con su `/` final, sin
   * los objetos que están en la raíz de `prefix`. Con más de `maxFolders`, `ObjectReadError`
   * (`too_large`). La usa la API para encontrar la hora de la última nota del motor en
   * `estado/notas/` sin listar todas las notas (PR 2 de ADR-0027 §9). Las páginas, la señal y los
   * rechazos, como `list`.
   */
  async listFolders(prefix: string, maxFolders: number): Promise<readonly string[]> {
    const folders: string[] = [];
    let token: string | undefined;
    do {
      const signal = this.#readSignal?.();
      let page: FolderPage;
      try {
        if (signal?.aborted === true) {
          throw abortReason(signal);
        }
        page = (await this.#client.send(
          new ListObjectsV2Command({
            Bucket: this.bucket,
            Prefix: this.keyPrefix + prefix,
            Delimiter: '/',
            ...(token === undefined ? {} : { ContinuationToken: token }),
          }),
          signal === undefined ? undefined : { abortSignal: signal },
        )) as FolderPage;
      } catch (error) {
        if (signal?.aborted === true) {
          throw abortReason(signal);
        }
        throw error;
      }
      for (const item of page.CommonPrefixes ?? []) {
        const { Prefix: folder } = item;
        if (
          typeof folder !== 'string' ||
          !folder.startsWith(this.keyPrefix + prefix) ||
          folder.length <= (this.keyPrefix + prefix).length ||
          !folder.endsWith('/')
        ) {
          throw new TypeError('La página de ListObjectsV2 no tiene la forma esperada.');
        }
        folders.push(folder.slice(this.keyPrefix.length));
        if (folders.length > maxFolders) {
          throw new ObjectReadError('too_large', this.keyPrefix + prefix);
        }
      }
      if (page.IsTruncated === true) {
        if (typeof page.NextContinuationToken !== 'string' || page.NextContinuationToken === '') {
          throw new TypeError('La página de ListObjectsV2 no tiene la forma esperada.');
        }
        token = page.NextContinuationToken;
      } else {
        token = undefined;
      }
    } while (token !== undefined);
    return folders;
  }

  destroy(): void {
    this.#client.destroy();
  }
}

/**
 * Lo que da `getSized`: los bytes del objeto, con el tamaño esperado, o `size_mismatch` si su tamaño
 * no es ese, sin su cuerpo.
 */
export type SizedRead =
  { readonly kind: 'bytes'; readonly bytes: Uint8Array } | { readonly kind: 'size_mismatch' };

/** Un objeto de `S3ObjectStore.list`. */
export interface ListedObject {
  /** La clave, sin el prefijo de la configuración. */
  readonly key: string;
  readonly bytes: number;
  /** La hora de escritura en el almacenamiento (`LastModified`), en milisegundos UTC. */
  readonly modifiedMs: number;
}

/** Lo que `list` lee de cada página, sin confiar en sus tipos. */
interface ListPage {
  readonly Contents?: readonly { Key?: unknown; LastModified?: unknown; Size?: unknown }[];
  readonly IsTruncated?: unknown;
  readonly NextContinuationToken?: unknown;
}

/** Lo que `listFolders` lee de cada página, sin confiar en sus tipos. */
interface FolderPage {
  readonly CommonPrefixes?: readonly { Prefix?: unknown }[];
  readonly IsTruncated?: unknown;
  readonly NextContinuationToken?: unknown;
}
