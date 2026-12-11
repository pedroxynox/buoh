/**
 * El VPS del motor y su velocidad en el panel (ADR-0027 §1, puntos 6 y 7; PR 3b de su §9): la
 * memoria y el disco con su tope y su tendencia, y las candidatas evaluadas de cada hora para el
 * gráfico, de las muestras de cada hora de la nota (`hourly`, las de las últimas 48). Son funciones
 * puras, sin React ni reloj: la hora es la de la nota. Lo dice el motor y no es evidencia (plan de
 * Fase 2, §4, punto 7).
 */
import type { LaboratoryEngine } from '@buoh/contracts';
import { formatUtc } from '@buoh/prototype-data';
import type { AxisLabel } from '../chart-text';
import type { TimedPoint } from '../chart-geometry';
import { binaryBytesText, bytesText } from './textos-motor';

type Latest = NonNullable<LaboratoryEngine['latest']>;
type Note = NonNullable<Extract<Latest, { source: 'note' }>['note']>;
type Sample = Note['hourly'][number];

const HOUR_MS = 3_600_000;

/** Lo que cubren las muestras de la nota: las últimas 48 horas (ADR-0027 §2). */
export const SAMPLE_WINDOW_MS = 48 * HOUR_MS;

/**
 * Entre dos muestras seguidas con más de esto falta al menos una: el proceso de las notas toma una
 * cuando la última tiene una hora, y escribe una nota cada minuto (ADR-0027 §2, precisión del PR 1b),
 * así que dos seguidas quedan a algo más de una hora mientras corre.
 */
export const SAMPLE_GAP_MS = 2 * HOUR_MS;

/** La memoria o el disco del VPS: lo de ahora, su tope y lo que dicen las muestras. */
export interface VpsResource {
  readonly name: 'Memoria anónima' | 'Disco';
  /** Ahora, con lo que es del tope: «3,0 GiB de un tope de 6,0 GiB (49,7 %)». */
  readonly now: string;
  /** Desde la primera muestra: el mínimo, el máximo y cuánto cambió hasta ahora. */
  readonly trend: string;
}

/** Una parte de un total, en % con un decimal y coma; sin total, «—». */
function shareText(part: number, total: number): string {
  return total === 0
    ? '—'
    : `${(Math.round((part / total) * 1000) / 10).toFixed(1).replace('.', ',')} %`;
}

/**
 * La tendencia de una cifra: de la primera muestra a ahora, con el mínimo y el máximo de las
 * muestras y de ahora. Sin muestras, que el motor guarda una cada hora.
 */
function trendText(
  samples: readonly Sample[],
  value: (sample: Sample) => number,
  now: number,
  format: (bytes: number) => string,
): string {
  const first = samples[0];
  if (first === undefined) {
    return 'Sin muestras todavía: el motor guarda una cada hora.';
  }
  const values = [...samples.map(value), now];
  const min = values.reduce((a, b) => Math.min(a, b));
  const max = values.reduce((a, b) => Math.max(a, b));
  const change = now - value(first);
  const direction =
    change === 0
      ? 'igual que entonces'
      : `${change > 0 ? 'sube' : 'baja'} ${format(Math.abs(change))} hasta ahora`;
  return `Desde el ${formatUtc(first.at_utc)}, entre ${format(min)} y ${format(max)}; ${direction}.`;
}

/**
 * La memoria anónima del servicio, en GiB y MiB como su tope (ADR-0023 §11), y el disco usado, en GB
 * como lo da el VPS, cada uno con lo que es de su tope y su tendencia en las muestras de la nota.
 */
export function vpsResources(note: Note): readonly VpsResource[] {
  const { disk, hourly, memory } = note;
  return [
    {
      name: 'Memoria anónima',
      now: `${binaryBytesText(memory.anon_bytes)} de un tope de ${binaryBytesText(memory.max_bytes)} (${shareText(memory.anon_bytes, memory.max_bytes)})`,
      trend: trendText(hourly, (sample) => sample.anon_bytes, memory.anon_bytes, binaryBytesText),
    },
    {
      name: 'Disco',
      now: `${bytesText(disk.used_bytes)} usados de ${bytesText(disk.total_bytes)} (${shareText(disk.used_bytes, disk.total_bytes)})`,
      trend: trendText(hourly, (sample) => sample.disk_used_bytes, disk.used_bytes, bytesText),
    },
  ];
}

/** Las candidatas evaluadas en la hora que termina en cada muestra, para el gráfico. */
export function speedPoints(note: Note): readonly TimedPoint[] {
  return note.hourly.map((sample) => ({
    timeMs: Date.parse(sample.at_utc),
    value: sample.candidates,
  }));
}

/** La ventana del gráfico de la velocidad: las 48 horas hasta la nota. */
export function speedWindow(note: Note): { readonly fromMs: number; readonly toMs: number } {
  const toMs = Date.parse(note.written_at_utc);
  return { fromMs: toMs - SAMPLE_WINDOW_MS, toMs };
}

/** Un instante corto, para el eje: «24 nov 12:00». */
function shortUtc(timeMs: number): string {
  const text = formatUtc(new Date(timeMs).toISOString());
  const match = /^(\d+ \S+) \d{4}, (\d{2}:\d{2}):\d{2} UTC$/u.exec(text);
  return match === null ? text : `${match[1] ?? ''} ${match[2] ?? ''}`;
}

/** Las etiquetas del eje de tiempo: el principio, la mitad y el final de la ventana. */
export function speedLabels(window: {
  readonly fromMs: number;
  readonly toMs: number;
}): readonly AxisLabel[] {
  return [window.fromMs, (window.fromMs + window.toMs) / 2, window.toMs].map((timeMs) => ({
    index: timeMs,
    label: shortUtc(timeMs),
  }));
}

/** Una cifra de candidatas por hora, entera, para la alternativa: las muestras son cuentas. */
export function candidatesText(value: number): string {
  return `${String(Math.round(value))} candidatas`;
}

/**
 * Las cifras del eje de la velocidad, con los mismos decimales en todo el eje: las de la rejilla
 * reparten el rango por igual y no son redondas, así que con un tope pequeño llevan decimales, para
 * que dos no se lean iguales; por ejemplo, sin candidatas el eje va de 0 a 1. El tope es el de
 * `timedScaleFor`: el máximo de las muestras y un 10 %, o 1 si todo es cero.
 */
export function speedAxisFormat(points: readonly TimedPoint[]): (value: number) => string {
  const max = points.reduce((top, point) => Math.max(top, point.value), 0);
  const top = max === 0 ? 1 : max * 1.1;
  const digits = top < 10 ? 2 : top < 100 ? 1 : 0;
  return (value) => value.toFixed(digits).replace('.', ',');
}
