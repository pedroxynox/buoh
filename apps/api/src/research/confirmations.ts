import {
  canonicalJson,
  deriveCandleVersion,
  deriveStrategyVersionId,
  RESEARCH_DOCUMENT_MAX_BYTES,
  researchConfirmationMismatches,
  researchConfirmationStatistics,
  sha256Hex,
  strategyDefinitionSchema,
  TickVersionError,
  type ResearchConfirmationRejection,
  type ResearchConfirmationSpec,
  type ResearchConfirmationSummary,
  type ResearchSearchSpec,
  type ResearchSearchSummary,
  type StrategyDefinition,
} from '@buoh/contracts';
import { failureReason, ObjectReadError } from '@buoh/market-data-worker/lectura';

import { StorageUnavailableError } from '../errors.js';
import {
  checkSummaryLists,
  ResearchSummaryRejectedError,
  type ResearchObjects,
} from './summaries.js';

/**
 * La confirmación en ticks de una búsqueda del oro en velas (ADR-0033 §3 y §4; PR 3b1 de su §9): lo
 * que la API comprueba al registrar su especificación y su resumen. El servicio lee lo que comparan
 * y las llama antes de la transacción que los registra.
 */

/** La API no registra una confirmación o su resumen, por su motivo. */
export class ResearchConfirmationRejectedError extends Error {
  readonly reason: ResearchConfirmationRejection;

  constructor(reason: ResearchConfirmationRejection) {
    super(`La confirmación se rechaza: ${reason}.`);
    this.name = 'ResearchConfirmationRejectedError';
    this.reason = reason;
  }
}

/** La PBO más alta de una búsqueda que se confirma, en millonésimas (ADR-0033 §1). */
const PBO_MAX_MICROS = 500_000;

/**
 * Las definiciones de las finalistas, por el SHA-256 de su JCS, que es su huella (PR 5a de ADR-0027
 * §9): allí guarda el motor también la versión en ticks de cada finalista que confirma.
 */
export const CONFIRMATION_DEFINITION_PREFIX = 'permanente/estrategias/';

/**
 * El primer motivo por el que la API rechaza una confirmación con lo que tiene en PostgreSQL, o
 * `null`: la especificación de la búsqueda en velas y su resumen registrado. En este orden:
 * 1. la confirmación es de su búsqueda, del oro sobre `deriv_candles` de la versión 1.1.0 del motor
 *    o posterior, con su período, sus ventanas, sus supuestos de ejecución y la serie de ticks de su
 *    serie del mercado (`confirmation_mismatch`, `researchConfirmationMismatches`);
 * 2. la búsqueda podría congelar salvo por su mercado y sus filtros, en las dos condiciones de
 *    `_eligible` de `research/python/buoh_research/freeze.py` que son de su resumen: su PBO, si la
 *    calculó, hasta 0,5, y todos sus controles calculados (`not_confirmable`). Las otras dos, los
 *    estadísticos de su familia listos y nada que detenga la versión del motor, como sus controles
 *    que fallan (ADR-0023 §14), las comprueba el motor antes de pedirla (ADR-0033 §9, precisión
 *    del PR 3b1);
 * 3. los números son todas las finalistas del resumen, en su orden (`finalists_mismatch`);
 * 4. las listas son las del resumen, por el SHA-256 de su manifiesto y en el orden de sus series
 *    (`list_mismatch`).
 */
export function confirmationRejection(
  spec: ResearchConfirmationSpec,
  searchId: string,
  search: ResearchSearchSpec,
  summary: ResearchSearchSummary,
): ResearchConfirmationRejection | null {
  if (researchConfirmationMismatches(search, searchId, spec).length > 0) {
    return 'confirmation_mismatch';
  }
  if (
    (summary.pbo !== null && Number(summary.pbo.replace('.', '')) > PBO_MAX_MICROS) ||
    summary.series.some((series) => series.control === 'not_computed')
  ) {
    return 'not_confirmable';
  }
  const finalists = summary.finalists.map((item) => item.candidate_number);
  if (finalists.join() !== spec.candidate_numbers.join()) {
    return 'finalists_mismatch';
  }
  const lists = summary.series.map((series) => `${series.role}:${series.list.manifest_sha256}`);
  const copies = spec.lists.manifests.map((item) => `${item.role}:${item.manifest_sha256}`);
  if (lists.join() !== copies.join()) {
    return 'list_mismatch';
  }
  return null;
}

/**
 * Comprueba en `buoh-investigacion` la copia de las listas de la búsqueda en `permanente/` (ADR-0033
 * §1): lo mismo que al registrar su resumen (`checkSummaryLists`), en ese prefijo. Rechaza con
 * `ResearchConfirmationRejectedError` y el mismo motivo, y con `StorageUnavailableError` si R2 no
 * responde.
 */
export async function checkConfirmationLists(
  summary: ResearchSearchSummary,
  objects: ResearchObjects,
): Promise<void> {
  const copy: ResearchSearchSummary = {
    ...summary,
    series: summary.series.map((series) => ({
      ...series,
      list: { ...series.list, location: 'permanente' },
    })),
  };
  try {
    await checkSummaryLists(copy, objects);
  } catch (error) {
    if (error instanceof ResearchSummaryRejectedError) {
      // `checkSummaryLists` solo rechaza por sus listas y sus partes, motivos de los dos.
      throw new ResearchConfirmationRejectedError(error.reason);
    }
    throw error;
  }
}

/** Sin quitar un BOM: los bytes tienen que ser el JCS, y un BOM delante no lo es. */
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * La definición `strategyVersionId` de `permanente/estrategias/`, con su techo de 1 MiB, su SHA-256
 * como nombre y su contrato en JCS: ausente es `definition_missing`; lo demás, `definition_invalid`.
 */
async function readDefinition(
  objects: ResearchObjects,
  strategyVersionId: string,
): Promise<StrategyDefinition> {
  const sha256 = strategyVersionId.slice('sha256:'.length);
  let bytes: Uint8Array;
  try {
    bytes = await objects.get(CONFIRMATION_DEFINITION_PREFIX + sha256, RESEARCH_DOCUMENT_MAX_BYTES);
  } catch (error) {
    if (error instanceof ObjectReadError) {
      throw new ResearchConfirmationRejectedError(
        error.reason === 'not_found' ? 'definition_missing' : 'definition_invalid',
      );
    }
    throw new StorageUnavailableError(failureReason(error), { cause: error });
  }
  if (sha256Hex(bytes) !== sha256) {
    throw new ResearchConfirmationRejectedError('definition_invalid');
  }
  let text: string;
  let parsed: unknown;
  try {
    text = UTF8.decode(bytes);
    parsed = JSON.parse(text);
  } catch {
    throw new ResearchConfirmationRejectedError('definition_invalid');
  }
  const definition = strategyDefinitionSchema.safeParse(parsed);
  if (!definition.success || canonicalJson(definition.data) !== text) {
    throw new ResearchConfirmationRejectedError('definition_invalid');
  }
  return definition.data;
}

/**
 * Comprueba que cada fila del resumen de una confirmación lleva la huella de la versión en ticks de
 * su finalista (ADR-0033 §2 y §4), en orden: su definición está en `permanente/estrategias/` por esa
 * huella (`definition_missing` o `definition_invalid`), y su inversa (`deriveCandleVersion`), con
 * el perfil de la búsqueda en velas, da la huella de la finalista de ese número en el resumen de la
 * búsqueda (`version_mismatch`). Así la confirmación mide las finalistas que dice, sin otra
 * definición. Rechaza con `ResearchConfirmationRejectedError`, y con `StorageUnavailableError` si
 * R2 no responde.
 */
export async function checkConfirmationVersions(
  summary: ResearchConfirmationSummary,
  search: ResearchSearchSpec,
  searchSummary: ResearchSearchSummary,
  objects: ResearchObjects,
): Promise<void> {
  const finalists = new Map(
    searchSummary.finalists.map((item) => [item.candidate_number, item.strategy_version_id]),
  );
  const profile = {
    quality_profile_id: search.market.quality_profile_id,
    quality_profile_sha256: search.market.quality_profile_sha256,
  };
  for (const row of summary.finalists) {
    const definition = await readDefinition(objects, row.strategy_version_id);
    let candle: StrategyDefinition;
    try {
      candle = deriveCandleVersion(definition, profile);
    } catch (error) {
      if (error instanceof TickVersionError) {
        throw new ResearchConfirmationRejectedError('version_mismatch');
      }
      throw error;
    }
    if (deriveStrategyVersionId(candle) !== finalists.get(row.candidate_number)) {
      throw new ResearchConfirmationRejectedError('version_mismatch');
    }
  }
}

/**
 * Cómo quedan los estadísticos de un resumen (ADR-0033 §4): `consistent` si son los que la API
 * recalcula desde sus filas, con aritmética entera exacta, e `inconsistent` si no.
 */
export function confirmationStatisticsOutcome(
  summary: ResearchConfirmationSummary,
): 'consistent' | 'inconsistent' {
  return canonicalJson(researchConfirmationStatistics(summary)) ===
    canonicalJson(summary.statistics)
    ? 'consistent'
    : 'inconsistent';
}
