import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  BacktestError,
  checkSeries,
  seriesLayout,
  type BacktestErrorCode,
  type SeriesDataset,
} from '../src/index.js';
import {
  A,
  at,
  Log,
  MemoryReader,
  publishHistory,
  publishLive,
  recordsDataset,
} from './support/datasets.js';

// Las comprobaciones de la serie (ADR-0024 §4, «Una serie continua», y lo que la API no sabe, de
// los contratos de dominio): cada log desde su segmento 0, logs seguidos, datasets verificados en
// los dos modos, los registros de los lotes desde su log 1 y la historia hasta el primer tick en
// vivo. Sin red, reloj ni azar (F1-VECTOR-001).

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

const quotes = [
  recordsDataset('lotes_cotizaciones', 1, 0),
  recordsDataset('lotes_cotizaciones', 1, 1),
];
const sessions = [recordsDataset('lotes_horarios', 1, 0), recordsDataset('lotes_horarios', 2, 0)];

/** La serie del spec con los datasets de cada secuencia, en orden de nombre. */
function specOf(groups: Readonly<Record<string, readonly SeriesDataset[]>>) {
  return Object.keys(groups)
    .sort()
    .map((sequence) => ({
      dataset_ids: (groups[sequence] ?? []).map((dataset) => dataset.dataset_id),
      sequence,
    }));
}

function layoutCode(
  groups: Readonly<Record<string, readonly SeriesDataset[]>>,
  datasets: readonly SeriesDataset[] = Object.values(groups).flat(),
): BacktestErrorCode | 'ok' {
  try {
    seriesLayout(specOf(groups), datasets);
    return 'ok';
  } catch (error) {
    if (error instanceof BacktestError) {
      return error.code;
    }
    throw error;
  }
}

const live = (log: number, first: number, last = first) => ({
  ...recordsDataset('R_100', log, first, last),
});

describe('la forma de la serie', () => {
  const base = { lotes_cotizaciones: quotes, lotes_horarios: sessions };

  it('acepta cada log desde su segmento 0 y los logs seguidos', () => {
    expect(layoutCode({ ...base, R_100: [live(3, 0, 4), live(3, 5, 9), live(4, 0)] })).toBe('ok');
    const layout = seriesLayout(
      specOf({ ...base, R_100: [live(3, 0, 4), live(3, 5, 9), live(4, 0)] }),
      [...quotes, ...sessions, live(3, 0, 4), live(3, 5, 9), live(4, 0)],
    );
    expect(
      layout.sequences.map((item) => [
        item.sequence,
        item.data,
        item.logs.map((log) => [log.log_number, log.datasets.length]),
      ]),
    ).toEqual([
      [
        'R_100',
        'live_ticks',
        [
          [3, 2],
          [4, 1],
        ],
      ],
      ['lotes_cotizaciones', 'records', [[1, 2]]],
      [
        'lotes_horarios',
        'records',
        [
          [1, 1],
          [2, 1],
        ],
      ],
    ]);
  });

  it('falla con dataset_not_verified si un dataset no está verificado en los dos modos', () => {
    expect(layoutCode({ ...base, R_100: [live(1, 0), { ...live(1, 1), verified: false }] })).toBe(
      'dataset_not_verified',
    );
  });

  it('falla con series_not_contiguous si un log no empieza en su segmento 0 o le falta un tramo', () => {
    expect(layoutCode({ ...base, R_100: [live(1, 1)] })).toBe('series_not_contiguous');
    expect(layoutCode({ ...base, R_100: [live(1, 0, 3), live(1, 5)] })).toBe(
      'series_not_contiguous',
    );
    expect(layoutCode({ ...base, R_100: [live(1, 0), live(2, 3)] })).toBe('series_not_contiguous');
    expect(layoutCode({ ...base, R_100: [live(1, 0), live(3, 0)] })).toBe('series_not_contiguous');
    expect(layoutCode({ ...base, R_100: [live(1, 0, 2), live(1, 2)] })).toBe(
      'series_not_contiguous',
    );
  });

  it('falla con un dataset cuyo lugar en el log no es válido o que aparece dos veces', () => {
    expect(
      layoutCode({ ...base, R_100: [live(1, 0, 1), { ...live(1, 2), last_segment: 1 }] }),
    ).toBe('series_not_contiguous');
    expect(layoutCode({ ...base, R_100: [{ ...live(1, 0), log_number: 0 }] })).toBe(
      'series_not_contiguous',
    );
    expect(
      layoutCode({ ...base, R_100: [live(1, 0)] }, [
        ...quotes,
        ...sessions,
        live(1, 0),
        live(1, 0),
      ]),
    ).toBe('series_not_contiguous');
  });

  it('falla si los registros de los lotes no empiezan en su log 1', () => {
    expect(
      layoutCode({
        lotes_cotizaciones: [recordsDataset('lotes_cotizaciones', 2, 0)],
        lotes_horarios: sessions,
        R_100: [live(1, 0)],
      }),
    ).toBe('series_not_contiguous');
  });

  it('falla sin datos, con dos clases o dos símbolos, o sin las cotizaciones o los horarios', () => {
    expect(layoutCode(base)).toBe('series_not_contiguous');
    expect(layoutCode({ lotes_horarios: sessions, R_100: [live(1, 0)] })).toBe(
      'series_not_contiguous',
    );
    expect(
      layoutCode({ ...base, R_100: [live(1, 0)], frxXAUUSD: [recordsDataset('frxXAUUSD', 1, 0)] }),
    ).toBe('series_not_contiguous');
    expect(
      layoutCode({
        ...base,
        R_100: [live(1, 0)],
        lotes_velas: [recordsDataset('lotes_velas', 1, 0)],
      }),
    ).toBe('series_not_contiguous');
  });

  it('falla con una secuencia que no es de buoh o un dataset de otra secuencia o sin su lugar', () => {
    expect(layoutCode({ ...base, R_50: [recordsDataset('R_50', 1, 0)] })).toBe(
      'series_not_contiguous',
    );
    expect(layoutCode({ ...base, R_100: [recordsDataset('frxXAUUSD', 1, 0)] })).toBe(
      'series_not_contiguous',
    );
    expect(layoutCode({ ...base, R_100: [live(1, 0)] }, [...quotes, ...sessions])).toBe(
      'series_not_contiguous',
    );
  });

  it('pide que lo que sigue a la historia empiece en su log 1', () => {
    const history = [recordsDataset('lotes_historia_r_100', 1, 0)];
    expect(layoutCode({ ...base, lotes_historia_r_100: history, R_100: [live(1, 0)] })).toBe('ok');
    expect(layoutCode({ ...base, lotes_historia_r_100: history, R_100: [live(2, 0)] })).toBe(
      'series_not_contiguous',
    );
    const candles = [recordsDataset('lotes_historia_velas', 1, 0)];
    expect(
      layoutCode({
        ...base,
        lotes_historia_velas: candles,
        lotes_velas: [recordsDataset('lotes_velas', 2, 0)],
      }),
    ).toBe('series_not_contiguous');
  });
});

describe('la historia hasta el primer tick en vivo', () => {
  /**
   * La historia de ticks con su perfil terminado en `endSecond`, y la captura del log 1 con su
   * primer tick en `liveSecond`, en el mismo almacén, con los registros de los lotes.
   */
  async function joinCode(
    history: Parameters<typeof publishHistory>[1],
    liveSecond: number,
  ): Promise<BacktestErrorCode | 'ok'> {
    const reader = new MemoryReader();
    const past = publishHistory(reader, history);
    const capture = publishLive(
      reader,
      [new Log().opened(A, null, at(liveSecond - 1)).tick(A, liveSecond).events],
      { first_segment: 0, log_number: 1 },
    );
    const groups = {
      lotes_cotizaciones: quotes,
      lotes_historia_r_100: [past],
      lotes_horarios: sessions,
      R_100: [capture],
    };
    try {
      await checkSeries(reader, specOf(groups), Object.values(groups).flat());
      return 'ok';
    } catch (error) {
      if (error instanceof BacktestError) {
        return error.code;
      }
      throw error;
    }
  }

  it('acepta la historia que llega a su final con ticks, a menos de su umbral', async () => {
    // Ticks en 0, 2 y 6, hasta el segundo 7: sin ticks solo el 7, menos que el umbral de 2 s.
    expect(await joinCode({ end: 7, endSecond: 7, start: 0, ticks: [0, 2, 6] }, 8)).toBe('ok');
  });

  it('acepta la historia que termina con un tick_gap hasta su final', async () => {
    // Del 7 al 10 sin ticks: el tick_gap termina en el segundo 10, el final del perfil.
    expect(await joinCode({ end: 10, endSecond: 10, start: 0, ticks: [0, 2, 6] }, 11)).toBe('ok');
  });

  it('falla si a la historia publicada le falta su cola', async () => {
    // El perfil llega al segundo 20, pero lo publicado termina en el 7.
    expect(await joinCode({ end: 7, endSecond: 20, start: 0, ticks: [0, 2, 6] }, 21)).toBe(
      'series_not_contiguous',
    );
  });

  it('falla si la historia tiene ticks después del final de su perfil', async () => {
    expect(await joinCode({ end: 7, endSecond: 5, start: 0, ticks: [0, 2, 6] }, 6)).toBe(
      'series_not_contiguous',
    );
  });

  it('falla si la historia es de otro símbolo que la captura', async () => {
    expect(
      await joinCode({ end: 7, endSecond: 7, start: 0, symbol: 'SYNTH_OTRO', ticks: [0, 2, 6] }, 8),
    ).toBe('series_not_contiguous');
  });

  it('falla si el primer tick en vivo no es el del segundo siguiente al final de la historia', async () => {
    expect(await joinCode({ end: 7, endSecond: 7, start: 0, ticks: [0, 2, 6] }, 9)).toBe(
      'series_not_contiguous',
    );
  });
});
