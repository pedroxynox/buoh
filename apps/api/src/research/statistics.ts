import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';

import {
  canonicalJson,
  RESEARCH_DOCUMENT_MAX_BYTES,
  RESEARCH_SERIES_ROLES,
  researchCandidateListSchema,
  researchCandidateRowSchema,
  sha256Hex,
  STRATEGY_MARKETS,
  type RESEARCH_FAMILY_FAILURES,
  type ResearchCandidateList,
  type ResearchSearchSummary,
} from '@buoh/contracts';
import { ObjectReadError } from '@buoh/market-data-worker/lectura';
import { z } from 'zod';

import { researchListKey, type ResearchObjects } from './summaries.js';

/**
 * Los estadísticos suficientes de una búsqueda recalculados desde sus listas (ADR-0025 §3): por
 * serie, el número de mediciones y la suma y la suma de cuadrados de la métrica en millonésimas, en
 * entrenamiento y en validación, con aritmética entera exacta (`bigint`). Es lo que corre el proceso
 * hijo de los estadísticos (ADR-0019 §12), con el token `api-investigacion`, por partes: lee cada
 * parte en gzip, de 16 MiB como mucho, y la descomprime como un flujo, línea a línea, sin guardar
 * sus filas.
 *
 * La API comprueba los hashes, los recuentos y las sumas, no cada valor: la métrica de cada fila la
 * calculó Python en el VPS (ADR-0025 §3, «Lo que no puede comprobar la API»). Cada fila tiene que
 * cumplir `ResearchCandidateRow`, con sus reglas, y estar escrita en JCS.
 */

type SeriesSymbol = ResearchSearchSummary['series'][number]['symbol'];
/** Los símbolos de `StrategyDefinition`, los de las series de una búsqueda. */
const SYMBOLS = Object.keys(STRATEGY_MARKETS) as [SeriesSymbol, ...SeriesSymbol[]];

const statisticsSchema = z.strictObject({
  count: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  sum_micros: z.string().regex(/^(?:0|-?[1-9][0-9]{0,39})$/u),
  sum_squares_micros: z.string().regex(/^(?:0|[1-9][0-9]{0,39})$/u),
});

export type ResearchStatistics = z.infer<typeof statisticsSchema>;

/** Lo que calcula la API de una serie: su papel, su símbolo y sus dos ventanas. */
export const searchSeriesStatisticsSchema = z.strictObject({
  role: z.enum(RESEARCH_SERIES_ROLES),
  symbol: z.enum(SYMBOLS),
  train: statisticsSchema,
  validation: statisticsSchema,
});

export type SearchSeriesStatistics = z.infer<typeof searchSeriesStatisticsSchema>;

/**
 * Los estadísticos de una búsqueda que guarda la API (migración `0009_familias.sql`), en JCS, cuya
 * identidad es `deriveResearchSearchStatisticsId`.
 */
export const searchStatisticsSchema = z.strictObject({
  search_id: z.string().regex(/^sha256:[0-9a-f]{64}$/u),
  series: z.array(searchSeriesStatisticsSchema).min(2).max(3),
});

export type SearchStatistics = z.infer<typeof searchStatisticsSchema>;

/** La lista de una serie que lee el hijo: la del resumen. */
const jobSeriesSchema = z.strictObject({
  role: z.enum(RESEARCH_SERIES_ROLES),
  symbol: z.enum(SYMBOLS),
  location: z.enum(['permanente', 'temporal']),
  manifest_sha256: z.string().regex(/^[0-9a-f]{64}$/u),
  row_count: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
});

/** El trabajo que el padre da al hijo de los estadísticos, por IPC. */
export const statisticsJobSchema = z.strictObject({
  search_id: z.string().regex(/^sha256:[0-9a-f]{64}$/u),
  series: z.array(jobSeriesSchema).min(2).max(3),
});

export type StatisticsJob = z.infer<typeof statisticsJobSchema>;

/**
 * Lo que devuelve el hijo, por IPC: `computed`, los estadísticos de cada serie, en el orden del
 * trabajo; `lists_missing`, un manifiesto o una parte de `temporal/` que ya no está, porque sus
 * listas vencieron (ADR-0023 §6); `part_integrity_failed`, un manifiesto o una parte que no es la de
 * su nombre o de su manifiesto, que falta en `permanente/`, o una fila que no cumple su contrato; y
 * `storage_unavailable`, R2 no respondió.
 */
export const statisticsOutcomeSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('computed'),
    series: z.array(searchSeriesStatisticsSchema).min(2).max(3),
  }),
  z.strictObject({ kind: z.literal('lists_missing') }),
  z.strictObject({ kind: z.literal('part_integrity_failed') }),
  z.strictObject({ kind: z.literal('storage_unavailable') }),
]);

export type StatisticsOutcome = z.infer<typeof statisticsOutcomeSchema>;

/** El código de un cálculo fallido (`RESEARCH_FAMILY_FAILURES`). */
export type ResearchFamilyFailure = (typeof RESEARCH_FAMILY_FAILURES)[number];

/**
 * Las variables del entorno del hijo de los estadísticos, las únicas que recibe: el token
 * `api-investigacion` y dónde está `buoh-investigacion` (ADR-0019 §12).
 */
export const STATISTICS_CHILD_VARIABLES = {
  endpoint: 'BUOH_HIJO_S3_ENDPOINT',
  region: 'BUOH_HIJO_S3_REGION',
  bucket: 'BUOH_HIJO_S3_BUCKET',
  accessKeyId: 'BUOH_HIJO_S3_ACCESS_KEY_ID',
  secretAccessKey: 'BUOH_HIJO_S3_SECRET_ACCESS_KEY',
} as const;

/**
 * Una línea de una parte no pasa de 64 KiB antes de `JSON.parse` (ADR-0023 §7): una fila con su
 * genoma de 256 enteros ocupa unos 3 KiB.
 */
export const LIST_LINE_MAX_BYTES = 64 * 1024;

/** Lo que hay que leer de un resumen: la lista de cada serie, en su orden. */
export function statisticsJobOf(summary: ResearchSearchSummary): StatisticsJob {
  return {
    search_id: summary.search_id,
    series: summary.series.map((series) => ({
      role: series.role,
      symbol: series.symbol,
      location: series.list.location,
      manifest_sha256: series.list.manifest_sha256,
      row_count: series.list.row_count,
    })),
  };
}

/** Los estadísticos que afirma el resumen, en la misma forma. */
export function summaryStatistics(summary: ResearchSearchSummary): SearchStatistics {
  return {
    search_id: summary.search_id,
    series: summary.series.map((series) => ({
      role: series.role,
      symbol: series.symbol,
      train: series.statistics.train,
      validation: series.statistics.validation,
    })),
  };
}

class ListMissingError extends Error {
  constructor() {
    super('Una lista ya no está.');
    this.name = 'ListMissingError';
  }
}

class PartIntegrityError extends Error {
  constructor() {
    super('Una lista no es la de su manifiesto.');
    this.name = 'PartIntegrityError';
  }
}

/** Sin quitar un BOM: los bytes tienen que ser el JCS, y un BOM delante no lo es. */
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * Lee un objeto de una lista. Uno que falta en `temporal/` venció (ADR-0023 §6); en `permanente/`,
 * que no se borra (ADR-0023 §7), no es la lista de su resumen.
 */
async function read(
  objects: ResearchObjects,
  location: StatisticsJob['series'][number]['location'],
  sha256: string,
  maxBytes: number,
): Promise<Uint8Array> {
  try {
    return await objects.get(researchListKey(location, sha256), maxBytes);
  } catch (error) {
    if (error instanceof ObjectReadError) {
      throw error.reason === 'not_found' && location === 'temporal'
        ? new ListMissingError()
        : new PartIntegrityError();
    }
    throw error;
  }
}

async function readManifest(
  objects: ResearchObjects,
  searchId: string,
  series: StatisticsJob['series'][number],
): Promise<ResearchCandidateList> {
  const bytes = await read(
    objects,
    series.location,
    series.manifest_sha256,
    RESEARCH_DOCUMENT_MAX_BYTES,
  );
  if (sha256Hex(bytes) !== series.manifest_sha256) {
    throw new PartIntegrityError();
  }
  let text: string;
  let parsed: unknown;
  try {
    text = UTF8.decode(bytes);
    parsed = JSON.parse(text);
  } catch {
    throw new PartIntegrityError();
  }
  const list = researchCandidateListSchema.safeParse(parsed);
  if (
    !list.success ||
    canonicalJson(list.data) !== text ||
    list.data.search_id !== searchId ||
    list.data.role !== series.role ||
    list.data.symbol !== series.symbol ||
    list.data.row_count !== series.row_count
  ) {
    throw new PartIntegrityError();
  }
  return list.data;
}

/** Las sumas de una ventana, en `bigint`. */
class Sums {
  count = 0;
  sum = 0n;
  squares = 0n;

  add(value: number): void {
    const micros = BigInt(value);
    this.count += 1;
    this.sum += micros;
    this.squares += micros * micros;
  }

  statistics(): ResearchStatistics {
    return {
      count: this.count,
      sum_micros: this.sum.toString(),
      sum_squares_micros: this.squares.toString(),
    };
  }
}

/**
 * Suma las filas de una parte: su gzip tiene el tamaño y el SHA-256 de su manifiesto, y su NDJSON,
 * descomprimido como un flujo, los suyos y una fila válida en cada línea, con su salto de línea.
 */
async function addPart(
  objects: ResearchObjects,
  location: StatisticsJob['series'][number]['location'],
  part: ResearchCandidateList['parts'][number],
  train: Sums,
  validation: Sums,
): Promise<void> {
  const bytes = await read(objects, location, part.object_sha256, part.object_bytes);
  if (bytes.byteLength !== part.object_bytes || sha256Hex(bytes) !== part.object_sha256) {
    throw new PartIntegrityError();
  }
  const logical = createHash('sha256');
  let logicalBytes = 0;
  let rows = 0;
  let pending: Buffer = Buffer.alloc(0);
  const addLine = (line: Buffer): void => {
    if (line.byteLength > LIST_LINE_MAX_BYTES) {
      throw new PartIntegrityError();
    }
    let text: string;
    let row: unknown;
    try {
      text = UTF8.decode(line);
      row = JSON.parse(text);
    } catch {
      throw new PartIntegrityError();
    }
    // Cada línea es la fila en JCS (`ResearchCandidateList`), como la escribe el motor.
    const parsed = researchCandidateRowSchema.safeParse(row);
    if (!parsed.success || canonicalJson(parsed.data) !== text) {
      throw new PartIntegrityError();
    }
    rows += 1;
    if (parsed.data.train !== null) {
      train.add(parsed.data.train.metric_micros);
    }
    if (parsed.data.validation !== null) {
      validation.add(parsed.data.validation.metric_micros);
    }
  };
  const gunzip = createGunzip();
  try {
    for await (const chunk of Readable.from([bytes]).pipe(gunzip)) {
      const data = chunk as Buffer;
      logicalBytes += data.byteLength;
      // Un gzip que descomprime más de lo que dice su manifiesto se corta ahí, sin seguir.
      if (logicalBytes > part.logical_bytes) {
        throw new PartIntegrityError();
      }
      logical.update(data);
      let buffer = pending.byteLength === 0 ? data : Buffer.concat([pending, data]);
      let start = 0;
      for (let end = buffer.indexOf(10, start); end !== -1; end = buffer.indexOf(10, start)) {
        addLine(buffer.subarray(start, end));
        start = end + 1;
      }
      buffer = buffer.subarray(start);
      if (buffer.byteLength > LIST_LINE_MAX_BYTES) {
        throw new PartIntegrityError();
      }
      pending = Buffer.from(buffer);
    }
  } catch (error) {
    gunzip.destroy();
    if (error instanceof PartIntegrityError) {
      throw error;
    }
    // Un gzip roto o truncado no es la parte de su manifiesto.
    throw new PartIntegrityError();
  }
  if (
    pending.byteLength !== 0 ||
    rows !== part.row_count ||
    logicalBytes !== part.logical_bytes ||
    logical.digest('hex') !== part.logical_sha256
  ) {
    throw new PartIntegrityError();
  }
}

/**
 * Recalcula desde `buoh-investigacion` los estadísticos de cada serie del trabajo, de una parte en
 * una, y da `lists_missing` o `part_integrity_failed` en lo primero que lo impide. Un fallo de R2
 * se propaga: el hijo lo devuelve como `storage_unavailable`.
 */
export async function computeSearchStatistics(
  job: StatisticsJob,
  objects: ResearchObjects,
): Promise<Exclude<StatisticsOutcome, { kind: 'storage_unavailable' }>> {
  const series: SearchSeriesStatistics[] = [];
  try {
    for (const item of job.series) {
      const list = await readManifest(objects, job.search_id, item);
      const train = new Sums();
      const validation = new Sums();
      for (const part of list.parts) {
        await addPart(objects, item.location, part, train, validation);
      }
      series.push({
        role: item.role,
        symbol: item.symbol,
        train: train.statistics(),
        validation: validation.statistics(),
      });
    }
  } catch (error) {
    if (error instanceof ListMissingError) {
      return { kind: 'lists_missing' };
    }
    if (error instanceof PartIntegrityError) {
      return { kind: 'part_integrity_failed' };
    }
    throw error;
  }
  return { kind: 'computed', series };
}

/** Si los estadísticos recalculados son los del resumen, serie a serie y en su orden. */
export function sameStatistics(left: SearchStatistics, right: SearchStatistics): boolean {
  return canonicalJson(left) === canonicalJson(right);
}
