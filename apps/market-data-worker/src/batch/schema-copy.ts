import type { WorkerConfig } from '../config.js';
import type { ObjectStore } from '../ports.js';
import { HEALTH_CONNECTION_TIMEOUT_MS, HEALTH_REQUEST_TIMEOUT_MS } from '../runtime.js';
import { S3ObjectStore } from '../s3/object-store.js';

/**
 * El prefijo de la copia de los esquemas de la release en el bucket de la captura (ADR-0021 §3,
 * precisión del PR de las cotizaciones de los lotes): fuera de `logs/` y de `datasets/`, para que no
 * la borre la retención de un log ni la cubran sus reglas de bloqueo.
 */
export const SCHEMA_COPY_PREFIX = 'esquemas/';

/** La copia de los esquemas abierta: sus objetos, bajo `SCHEMA_COPY_PREFIX`, y cómo liberarlos. */
export interface SchemaCopy {
  close(): void;
  readonly objects: ObjectStore;
}

/**
 * Los objetos de la copia de los esquemas, con el token de la configuración (en `batch`, el token
 * `lotes`) y los plazos de `data:health` por conexión y por petición, como los almacenes de cada log
 * (`openBatchLog`).
 */
export function openSchemaCopy(config: WorkerConfig): SchemaCopy {
  const objects = S3ObjectStore.fromConfig(
    { ...config.s3, keyPrefix: SCHEMA_COPY_PREFIX },
    { connectionTimeout: HEALTH_CONNECTION_TIMEOUT_MS, requestTimeout: HEALTH_REQUEST_TIMEOUT_MS },
  );
  return {
    close: () => {
      objects.destroy();
    },
    objects,
  };
}
