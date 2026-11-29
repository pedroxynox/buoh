import {
  canonicalJson,
  RESEARCH_DOCUMENT_MAX_BYTES,
  researchCandidateListSchema,
  sha256Hex,
  type ResearchSearchSummary,
  type ResearchSummaryRejection,
} from '@buoh/contracts';
import { failureReason, ObjectReadError } from '@buoh/market-data-worker/lectura';

import { StorageUnavailableError } from '../errors.js';

/**
 * Lo que lee la API de `buoh-investigacion`, con el token `api-investigacion` (ADR-0023 §7): los
 * bytes de un objeto, con su techo, y solo el tamaño de otro, sin su cuerpo (`S3ObjectStore.get` y
 * `S3ObjectStore.head`). Las claves llevan su prefijo, `permanente/` o `temporal/`.
 */
export interface ResearchObjects {
  /** Rechaza con `ObjectReadError` si no existe o pasa de `maxBytes`. */
  get(key: string, maxBytes: number): Promise<Uint8Array>;
  /** El tamaño en bytes, o `null` si no existe. */
  head(key: string): Promise<number | null>;
}

/** La API no registra un resumen, por su motivo (`RESEARCH_SUMMARY_REJECTIONS`). */
export class ResearchSummaryRejectedError extends Error {
  readonly reason: ResearchSummaryRejection;

  constructor(reason: ResearchSummaryRejection) {
    super(`El resumen se rechaza: ${reason}.`);
    this.name = 'ResearchSummaryRejectedError';
    this.reason = reason;
  }
}

/**
 * La clave de un objeto de una lista en `buoh-investigacion`: su prefijo y su SHA-256, sin
 * `sha256:`, que es su nombre (ADR-0023 §7). Así se nombran el manifiesto, por el SHA-256 de su JCS,
 * y cada parte, por el de su gzip.
 */
export function researchListKey(location: 'permanente' | 'temporal', sha256: string): string {
  return `${location}/${sha256}`;
}

/** Una lectura de R2 que no es un objeto ausente o demasiado grande: R2 no respondió. */
function unavailable(error: unknown): StorageUnavailableError {
  return new StorageUnavailableError(failureReason(error), { cause: error });
}

/** Sin quitar un BOM: los bytes tienen que ser el JCS, y un BOM delante no lo es. */
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** El manifiesto de la lista de una serie, leído de su prefijo y validado con su contrato y su hash. */
async function readList(
  objects: ResearchObjects,
  series: ResearchSearchSummary['series'][number],
): Promise<ReturnType<typeof researchCandidateListSchema.parse>> {
  const { location, manifest_sha256: sha256 } = series.list;
  let bytes: Uint8Array;
  try {
    bytes = await objects.get(researchListKey(location, sha256), RESEARCH_DOCUMENT_MAX_BYTES);
  } catch (error) {
    if (error instanceof ObjectReadError) {
      throw new ResearchSummaryRejectedError(
        error.reason === 'not_found' ? 'list_missing' : 'list_invalid',
      );
    }
    throw unavailable(error);
  }
  if (sha256Hex(bytes) !== sha256) {
    throw new ResearchSummaryRejectedError('list_invalid');
  }
  let text: string;
  let parsed: unknown;
  try {
    text = UTF8.decode(bytes);
    parsed = JSON.parse(text);
  } catch {
    throw new ResearchSummaryRejectedError('list_invalid');
  }
  const list = researchCandidateListSchema.safeParse(parsed);
  // Su nombre es el SHA-256 de su JCS: los bytes tienen que ser ese JCS, no otra escritura.
  if (!list.success || canonicalJson(list.data) !== text) {
    throw new ResearchSummaryRejectedError('list_invalid');
  }
  return list.data;
}

/**
 * Comprueba en `buoh-investigacion` las listas de un resumen (ADR-0023 §6): de cada serie, en
 * orden, que su manifiesto está en el prefijo del resumen, con su techo de 1 MiB, su nombre como el
 * SHA-256 de su JCS y su contrato; que es de la búsqueda, de la serie y con las filas del resumen; y
 * que cada parte existe en ese prefijo, con el tamaño de su manifiesto, leyendo solo su cabecera.
 * Rechaza con `ResearchSummaryRejectedError` en lo primero que no cumple, y con
 * `StorageUnavailableError` si R2 no responde. No lee las filas: recalcular los estadísticos desde
 * ellas llega con el PR 4 de ADR-0025.
 */
export async function checkSummaryLists(
  summary: ResearchSearchSummary,
  objects: ResearchObjects,
): Promise<void> {
  for (const series of summary.series) {
    const list = await readList(objects, series);
    if (
      list.search_id !== summary.search_id ||
      list.role !== series.role ||
      list.symbol !== series.symbol ||
      list.row_count !== series.list.row_count
    ) {
      throw new ResearchSummaryRejectedError('list_mismatch');
    }
    for (const part of list.parts) {
      let bytes: number | null;
      try {
        bytes = await objects.head(researchListKey(series.list.location, part.object_sha256));
      } catch (error) {
        throw unavailable(error);
      }
      if (bytes !== part.object_bytes) {
        throw new ResearchSummaryRejectedError('part_missing');
      }
    }
  }
}
