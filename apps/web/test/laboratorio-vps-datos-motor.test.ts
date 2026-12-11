/**
 * El VPS, la velocidad y los datos del motor en el panel (ADR-0027 §1, puntos 6, 7 y 10; PR 3b de
 * su §9), con vectores escritos a mano desde la ADR y desde las reglas de la API que nombran
 * (ADR-0024 §4: `recordsSelection` y `seriesJoins`), no desde el código: la memoria y el disco con
 * su tope y su tendencia, las muestras de la velocidad en su ventana de 48 horas, y cada secuencia
 * con lo que la corta. La nota es la del ejemplo de packages/contracts, cambiada a mano.
 */
import { readFileSync } from 'node:fs';

import type { LaboratoryEngine } from '@buoh/contracts';
import { describe, expect, it } from 'vitest';

import { CANDLE_MARKETS_TEXT, datasetsView } from '../src/components/laboratorio/datos-motor';
import {
  candidatesText,
  speedAxisFormat,
  speedLabels,
  speedPoints,
  speedWindow,
  vpsResources,
} from '../src/components/laboratorio/vps-motor';

type Latest = NonNullable<LaboratoryEngine['latest']>;
type Note = NonNullable<Extract<Latest, { source: 'note' }>['note']>;
type Datasets = NonNullable<LaboratoryEngine['datasets']>;
type Sequence = Datasets['sequences'][number];

const FIXTURE = JSON.parse(
  readFileSync(
    new URL('../../../packages/contracts/test/fixtures/research-contracts.json', import.meta.url),
    'utf8',
  ),
) as { note: Note };

/** La nota del ejemplo, escrita a las 12:00 del 24 nov 2026, cambiada por `change`. */
function note(change: (copy: Note) => void = () => undefined): Note {
  const copy = structuredClone(FIXTURE.note);
  change(copy);
  return copy;
}

describe('la memoria y el disco del VPS, con su tope y su tendencia (ADR-0027 §1, punto 6)', () => {
  it('ahora, con lo que es del tope, y desde la primera muestra, el mínimo, el máximo y cuánto sube', () => {
    // El ejemplo: memoria 3,2 GB de 6 GiB, con muestras de 3,1 y 3,2 GB; disco 21 de 75 GB, con
    // muestras de 20,9 y 21 GB; la primera muestra, a las 10:00.
    expect(vpsResources(note())).toEqual([
      {
        name: 'Memoria anónima',
        now: '3,0 GiB de un tope de 6,0 GiB (49,7 %)',
        trend:
          'Desde el 24 nov 2026, 10:00:00 UTC, entre 2,9 GiB y 3,0 GiB; sube 95,4 MiB hasta ahora.',
      },
      {
        name: 'Disco',
        now: '21,0 GB usados de 75,0 GB (28,0 %)',
        trend:
          'Desde el 24 nov 2026, 10:00:00 UTC, entre 20,9 GB y 21,0 GB; sube 100,0 MB hasta ahora.',
      },
    ]);
  });

  it('lo de ahora cuenta en el mínimo y en el máximo; si baja o no cambia, lo dice', () => {
    const lower = vpsResources(
      note((copy) => {
        copy.memory.anon_bytes = 3_000_000_000;
      }),
    )[0];
    expect(lower?.trend).toBe(
      'Desde el 24 nov 2026, 10:00:00 UTC, entre 2,8 GiB y 3,0 GiB; baja 95,4 MiB hasta ahora.',
    );
    const same = vpsResources(
      note((copy) => {
        copy.hourly = copy.hourly.slice(1);
      }),
    );
    expect(same.map((item) => item.trend)).toEqual([
      'Desde el 24 nov 2026, 11:00:00 UTC, entre 3,0 GiB y 3,0 GiB; igual que entonces.',
      'Desde el 24 nov 2026, 11:00:00 UTC, entre 21,0 GB y 21,0 GB; igual que entonces.',
    ]);
  });

  it('sin muestras lo dice, y sin tope no da su parte', () => {
    const bare = vpsResources(
      note((copy) => {
        copy.hourly = [];
        copy.memory.max_bytes = 0;
      }),
    );
    expect(bare[0]?.now).toBe('3,0 GiB de un tope de 0,0 MiB (—)');
    expect(bare.map((item) => item.trend)).toEqual([
      'Sin muestras todavía: el motor guarda una cada hora.',
      'Sin muestras todavía: el motor guarda una cada hora.',
    ]);
  });
});

describe('la velocidad, de las muestras de cada hora (ADR-0027 §1, punto 7)', () => {
  it('las candidatas de cada muestra, en su hora, en las 48 horas hasta la nota', () => {
    const fixture = note();
    expect(speedPoints(fixture)).toEqual([
      { timeMs: Date.parse('2026-11-24T10:00:00.000Z'), value: 50_000 },
      { timeMs: Date.parse('2026-11-24T11:00:00.000Z'), value: 52_000 },
    ]);
    const span = speedWindow(fixture);
    expect(span).toEqual({
      fromMs: Date.parse('2026-11-22T12:00:00.000Z'),
      toMs: Date.parse('2026-11-24T12:00:00.000Z'),
    });
    expect(speedLabels(span).map((item) => item.label)).toEqual([
      '22 nov 12:00',
      '23 nov 12:00',
      '24 nov 12:00',
    ]);
    expect(candidatesText(52_000)).toBe('52000 candidatas');
  });

  it('las cifras del eje llevan los decimales de su tope, iguales en todo el eje', () => {
    // La rejilla reparte el rango en cinco cifras por igual (`Frame`): de 0 a 1 sin candidatas, de
    // 0 a 55 con un máximo de 50 y de 0 a 57 200 con uno de 52 000.
    const sample = (value: number) => [{ timeMs: 0, value }];
    expect([0, 0.25, 0.5, 0.75, 1].map(speedAxisFormat(sample(0)))).toEqual([
      '0,00',
      '0,25',
      '0,50',
      '0,75',
      '1,00',
    ]);
    expect([0, 13.75, 27.5, 41.25, 55].map(speedAxisFormat(sample(50)))).toEqual([
      '0,0',
      '13,8',
      '27,5',
      '41,3',
      '55,0',
    ]);
    expect([0, 14_300, 28_600, 42_900, 57_200].map(speedAxisFormat(sample(52_000)))).toEqual([
      '0',
      '14300',
      '28600',
      '42900',
      '57200',
    ]);
    // Sin muestras, como sin candidatas.
    expect(speedAxisFormat([])(0.5)).toBe('0,50');
  });
});

const A = '2025-12-01T00:00:00.000Z';
const B = '2026-11-01T00:00:00.000Z';
const C = '2026-12-01T00:00:00.000Z';

function sequence(
  name: string,
  data: Sequence['data'],
  count: number,
  bounds: readonly [string, string] | null,
  intervals: Sequence['intervals'],
): Sequence {
  return {
    sequence: name,
    data,
    dataset_count: count,
    from_utc: bounds?.[0] ?? null,
    to_utc: bounds?.[1] ?? null,
    intervals,
  };
}
const interval = (
  first_log: number,
  last_log: number,
  dataset_count: number,
  bounds: readonly [string, string] | null = null,
) => ({
  first_log,
  last_log,
  dataset_count,
  from_utc: bounds?.[0] ?? null,
  to_utc: bounds?.[1] ?? null,
});
const view = (...sequences: Sequence[]) => datasetsView({ read_at_utc: C, sequences });

/**
 * La causa de un dataset fuera de los tramos: la API lee todos los publicados, y la base no deja
 * huecos dentro de un log (ADR-0020 §5), así que lo deja fuera uno sin verificar, con lo que le
 * sigue en su log; `datasets` no dice si su verificación falló, terminó sin resultado o la espera.
 */
const CAUSES =
  'La causa es al menos un dataset sin verificar, que deja fuera también lo que le sigue en su log: su verificación falló, terminó sin resultado o todavía la espera, y esta lista no dice cuál; Datos muestra la verificación de cada dataset.';
/** Con más de un tramo, o uno de registros que no empieza en el log 1, también un log que falta. */
const OR_LOG = ' También puede cortarla un log sin ningún dataset publicado.';
/** Sin ninguno fuera de los tramos, lo único que corta es un log sin datasets publicados. */
const MISSING_LOG =
  'Como todos sus datasets publicados están en tramos verificados, lo que la corta es un log sin ningún dataset publicado.';
const REJECTS =
  'Así, la API rechaza todas las búsquedas: cada serie lleva las cotizaciones y los horarios, verificados enteros desde el log 1, sin ningún corte.';

describe('los datos que puede usar el motor, en palabras (ADR-0027 §1, punto 10)', () => {
  it('una secuencia verificada entera, en un tramo, no tiene cortes', () => {
    expect(view(sequence('R_100', 'ticks', 3, [B, C], [interval(1, 2, 3, [B, C])]))).toEqual([
      {
        sequence: 'R_100',
        name: 'Captura en vivo de R_100',
        published: '3 datasets, del 1 nov 2026, 00:00:00 UTC al 1 dic 2026, 00:00:00 UTC',
        inIntervals: '3 de 3, hasta el 1 dic 2026, 00:00:00 UTC',
        intervals: [
          'Del 1 nov 2026, 00:00:00 UTC al 1 dic 2026, 00:00:00 UTC (logs 1 a 2, 3 datasets)',
        ],
        cuts: [],
      },
    ]);
  });

  it('una historia cuyo último tramo no llega a su último dataset no se une a lo que la sigue', () => {
    const [history] = view(
      sequence('lotes_historia_r_100', 'ticks', 4, [A, C], [interval(1, 3, 3, [A, B])]),
    );
    expect(history?.cuts).toEqual([
      `1 dataset de 4 queda fuera de los tramos verificados. ${CAUSES}`,
      'Sus datos llegan al 1 dic 2026, 00:00:00 UTC, y su último tramo verificado solo al 1 nov 2026, 00:00:00 UTC: una historia solo se une a lo que la sigue (Captura en vivo de R_100) si su último tramo llega a su último dataset.',
    ]);
    // Un corte antes del último tramo no impide la unión: su último tramo llega al final.
    const [split] = view(
      sequence(
        'lotes_historia_velas',
        'candles',
        3,
        [A, C],
        [interval(1, 1, 1, [A, A]), interval(3, 3, 1, [B, C])],
      ),
    );
    expect(split?.cuts).toEqual([
      `1 dataset de 3 queda fuera de los tramos verificados y está cortada en 2 tramos. ${CAUSES}${OR_LOG}`,
    ]);
    expect(split?.intervals).toEqual([
      'Del 1 dic 2025, 00:00:00 UTC al 1 dic 2025, 00:00:00 UTC (log 1, 1 dataset)',
      'Del 1 nov 2026, 00:00:00 UTC al 1 dic 2026, 00:00:00 UTC (log 3, 1 dataset)',
    ]);
  });

  it('cortada en dos tramos sin ningún dataset fuera: lo corta un log sin datasets publicados', () => {
    const [history] = view(
      sequence(
        'lotes_historia_frxxauusd',
        'ticks',
        2,
        [A, C],
        [interval(1, 1, 1, [A, A]), interval(3, 3, 1, [B, C])],
      ),
    );
    expect(history?.cuts).toEqual([`Está cortada en 2 tramos. ${MISSING_LOG}`]);
    expect(history?.inIntervals).toBe('2 de 2, hasta el 1 dic 2026, 00:00:00 UTC');
  });

  it('lo que sigue a una historia se une a ella solo desde su log 1', () => {
    const [gold] = view(sequence('frxXAUUSD', 'ticks', 2, [B, C], [interval(2, 2, 1, [B, C])]));
    expect(gold?.cuts).toEqual([
      `1 dataset de 2 queda fuera de los tramos verificados. ${CAUSES}`,
      'Su tramo más reciente empieza en el log 2: su historia (Historia del oro) solo se une a ella desde el log 1.',
    ]);
  });

  it('en las cotizaciones y los horarios, cualquier corte rechaza todas las búsquedas', () => {
    const items = view(
      sequence('lotes_cotizaciones', 'records', 3, null, [interval(1, 1, 1), interval(3, 3, 1)]),
      sequence('lotes_horarios', 'records', 1, null, [interval(2, 2, 1)]),
    );
    expect(items.map((item) => item.cuts)).toEqual([
      [
        `1 dataset de 3 queda fuera de los tramos verificados y está cortada en 2 tramos. ${CAUSES}${OR_LOG}`,
        REJECTS,
      ],
      // Sin ninguno fuera, falta su log 1 entero.
      [`Su tramo empieza en el log 2, no en el 1. ${MISSING_LOG}`, REJECTS],
    ]);
    expect(items[0]?.intervals).toEqual(['Log 1, 1 dataset', 'Log 3, 1 dataset']);
    expect(items[0]?.inIntervals).toBe('2 de 3');
    // Sin ningún tramo, la causa es un dataset sin verificar, sin un log que falte.
    expect(
      view(sequence('lotes_horarios', 'records', 2, null, [])).map((item) => item.cuts),
    ).toEqual([[`2 datasets de 2 quedan fuera de los tramos verificados. ${CAUSES}`, REJECTS]]);
    // Enteros desde el log 1, sin cortes; y sin ningún dataset, también rechaza.
    expect(
      view(
        sequence('lotes_horarios', 'records', 2, null, [interval(1, 2, 2)]),
        sequence('lotes_cotizaciones', 'records', 0, null, []),
      ).map((item) => item.cuts),
    ).toEqual([['Todavía no tiene datasets publicados.', REJECTS], []]);
  });

  it('sin datasets, o sin ningún tramo verificado, lo dice', () => {
    const items = view(
      sequence('lotes_velas', 'candles', 0, null, []),
      sequence('R_100', 'ticks', 2, [B, C], []),
    );
    expect(items.map((item) => [item.published, item.inIntervals, item.cuts])).toEqual([
      [
        '2 datasets, del 1 nov 2026, 00:00:00 UTC al 1 dic 2026, 00:00:00 UTC',
        '0 de 2',
        [
          `2 datasets de 2 quedan fuera de los tramos verificados. ${CAUSES}`,
          'Sin ningún tramo verificado, ninguna búsqueda puede usarla.',
        ],
      ],
      ['Ninguno', '—', ['Todavía no tiene datasets publicados.']],
    ]);
  });

  it('cada historia antes de lo que la sigue, los registros al final, y otra secuencia después, por su nombre', () => {
    const names = view(
      sequence('R_100', 'ticks', 0, null, []),
      sequence('frxXAUUSD', 'ticks', 0, null, []),
      sequence('lotes_cotizaciones', 'records', 0, null, []),
      sequence('lotes_historia_frxxauusd', 'ticks', 0, null, []),
      sequence('lotes_historia_r_100', 'ticks', 0, null, []),
      sequence('lotes_historia_velas', 'candles', 0, null, []),
      sequence('lotes_horarios', 'records', 0, null, []),
      sequence('lotes_velas', 'candles', 0, null, []),
      sequence('otra', 'ticks', 0, null, []),
    ).map((item) => item.name);
    expect(names).toEqual([
      'Historia de R_100',
      'Captura en vivo de R_100',
      'Historia del oro',
      'Captura en vivo del oro',
      'Historia en velas de los siete mercados',
      'Velas de cada día de los siete mercados',
      'Cotizaciones de los lotes',
      'Horarios de los lotes',
      'otra',
    ]);
  });

  it('las velas de los siete mercados van juntas, y lo dice', () => {
    expect(CANDLE_MARKETS_TEXT).toBe(
      'Las velas son de los siete mercados reales (Oro (frxXAUUSD), Plata (frxXAGUSD), Bitcoin (cryBTCUSD), Ethereum (cryETHUSD), EUR/USD (frxEURUSD), GBP/USD (frxGBPUSD) y USD/JPY (frxUSDJPY)) y van en las mismas secuencias, así que su historia está verificada hasta el mismo día para los siete.',
    );
  });
});
