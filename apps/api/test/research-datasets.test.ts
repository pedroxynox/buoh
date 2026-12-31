import { readFileSync } from 'node:fs';

import {
  researchDatasetCoverageSchema,
  researchSearchSpecSchema,
  type ResearchSearchSpec,
} from '@buoh/contracts';
import { describe, expect, it } from 'vitest';

import {
  ResearchSearchRejectedError,
  researchDatasetCoverageOf,
  researchDatasetsOf,
  selectResearchDatasets,
  type ResearchStoredDataset,
} from '../src/research/datasets.js';
import { useDeterminismGuards } from './support.js';

// Qué datasets puede usar el motor y cuáles registra la API para una búsqueda (ADR-0023 §4 y §6;
// ADR-0024 §4): de cada secuencia, datasets verificados en los dos modos, seguidos desde el
// segmento 0 de cada log y en logs consecutivos, con las cotizaciones y los horarios enteros.
useDeterminismGuards();

/** La especificación de ejemplo de los contratos: ticks del oro, con la historia y R_100. */
const EXAMPLE = (
  JSON.parse(
    readFileSync(
      new URL('../../../packages/contracts/test/fixtures/research-contracts.json', import.meta.url),
      'utf8',
    ),
  ) as { spec: ResearchSearchSpec }
).spec;

function specWith(change: (spec: ResearchSearchSpec) => ResearchSearchSpec): ResearchSearchSpec {
  return researchSearchSpecSchema.parse(change(structuredClone(EXAMPLE)));
}

const SPEC = specWith((spec) => ({
  ...spec,
  period: { from_utc: '2026-01-02T00:00:00.000Z', to_utc: '2026-01-10T00:00:00.000Z' },
  windows: {
    train: { from_utc: '2026-01-03T00:00:00.000Z', to_utc: '2026-01-07T00:00:00.000Z' },
    validation: { from_utc: '2026-01-07T00:00:00.000Z', to_utc: '2026-01-10T00:00:00.000Z' },
  },
}));

const day = (date: string, hour = '00:00:00.000') => `2026-${date}T${hour}Z`;

let counter = 0;
function dataset(
  sequence: string,
  log: number,
  segments: readonly [number, number],
  options: {
    readonly ticks?: readonly [string, string];
    readonly candles?: readonly [string, string];
    readonly published?: string;
    readonly verified?: boolean;
  } = {},
): ResearchStoredDataset {
  counter += 1;
  const id = `sha256:${counter.toString(16).padStart(64, '0')}`;
  return {
    dataset_id: id,
    sequence,
    log,
    first_segment: segments[0],
    last_segment: segments[1],
    published_at_utc: options.published ?? day('01-01'),
    verified: options.verified ?? true,
    ticks:
      options.ticks === undefined ? null : { from_utc: options.ticks[0], to_utc: options.ticks[1] },
    candles:
      options.candles === undefined
        ? null
        : { from_utc: options.candles[0], to_utc: options.candles[1] },
    manifest: {
      dataset_id: id,
      sequence,
      log_number: log,
      first_segment: segments[0],
      last_segment: segments[1],
      manifest_key: `manifests/${id}/0190/${'a'.repeat(64)}.json`,
      manifest_document_sha256: 'b'.repeat(64),
      manifest_object_bytes_sha256: 'c'.repeat(64),
    },
  };
}

/** Los datasets del ejemplo, con su nombre para las comprobaciones. */
function world(overrides: { readonly verified?: Readonly<Record<string, boolean>> } = {}) {
  const ok = (name: string) => overrides.verified?.[name] ?? true;
  const items = {
    // La historia del oro, dos logs, hasta su primer tick en vivo.
    H1: dataset('lotes_historia_frxxauusd', 1, [0, 0], {
      ticks: ['2025-12-30T00:00:00.000Z', '2025-12-31T23:59:59.000Z'],
      verified: ok('H1'),
    }),
    H2: dataset('lotes_historia_frxxauusd', 1, [1, 1], {
      ticks: [day('01-01'), day('01-03')],
      verified: ok('H2'),
    }),
    H3: dataset('lotes_historia_frxxauusd', 2, [0, 0], {
      ticks: [day('01-03', '00:00:01.000'), day('01-05')],
      verified: ok('H3'),
    }),
    // La captura en vivo del oro.
    L1: dataset('frxXAUUSD', 1, [0, 3], {
      ticks: [day('01-05', '00:00:01.000'), day('01-07')],
      verified: ok('L1'),
    }),
    L2: dataset('frxXAUUSD', 1, [4, 6], {
      ticks: [day('01-07', '00:00:01.000'), day('01-12')],
      verified: ok('L2'),
    }),
    L3: dataset('frxXAUUSD', 2, [0, 1], {
      ticks: [day('01-12', '00:00:01.000'), day('01-13')],
      verified: ok('L3'),
    }),
    // R_100, el control de los ticks del oro.
    R1: dataset('lotes_historia_r_100', 1, [0, 0], {
      ticks: ['2025-12-31T00:00:00.000Z', day('01-06')],
      verified: ok('R1'),
    }),
    R2: dataset('R_100', 1, [0, 1], {
      ticks: [day('01-06', '00:00:02.000'), day('01-11')],
      verified: ok('R2'),
    }),
    // Las cotizaciones y los horarios, sin instantes en su núcleo.
    Q1: dataset('lotes_cotizaciones', 1, [0, 0], { published: day('01-01', '06:00:00.000') }),
    Q2: dataset('lotes_cotizaciones', 1, [1, 1], {
      published: day('01-08'),
      verified: ok('Q2'),
    }),
    Q3: dataset('lotes_cotizaciones', 2, [0, 0], {
      published: day('01-11'),
      verified: ok('Q3'),
    }),
    Q4: dataset('lotes_cotizaciones', 2, [1, 1], {
      published: day('01-12'),
      verified: ok('Q4'),
    }),
    S1: dataset('lotes_horarios', 1, [0, 0], { published: day('01-01'), verified: ok('S1') }),
    S2: dataset('lotes_horarios', 1, [1, 1], { published: day('01-09') }),
    // Publicado justo al final del período.
    S3: dataset('lotes_horarios', 1, [2, 2], { published: day('01-10'), verified: ok('S3') }),
  };
  const ids = (...names: (keyof typeof items)[]) => names.map((name) => items[name].dataset_id);
  return { items, all: Object.values(items), ids };
}

function rejection(call: () => unknown): string {
  try {
    call();
  } catch (error) {
    if (error instanceof ResearchSearchRejectedError) {
      return error.reason;
    }
    throw error;
  }
  throw new Error('La búsqueda no se rechazó.');
}

describe('los tramos de cada secuencia (GET /api/v1/investigacion/datasets)', () => {
  it('van por secuencia, con la clase de sus datos y sus instantes, y las de registros sin ellos', () => {
    const { all } = world({ verified: { Q4: false } });
    const unknown = dataset('otra_secuencia', 1, [0, 0], { ticks: [day('01-01'), day('01-02')] });
    expect(researchDatasetsOf([...all].reverse().concat(unknown))).toEqual({
      sequences: [
        {
          sequence: 'R_100',
          data: 'ticks',
          intervals: [
            {
              first_log: 1,
              last_log: 1,
              dataset_count: 1,
              from_utc: day('01-06', '00:00:02.000'),
              to_utc: day('01-11'),
            },
          ],
        },
        {
          sequence: 'frxXAUUSD',
          data: 'ticks',
          intervals: [
            {
              first_log: 1,
              last_log: 2,
              dataset_count: 3,
              from_utc: day('01-05', '00:00:01.000'),
              to_utc: day('01-13'),
            },
          ],
        },
        {
          sequence: 'lotes_cotizaciones',
          data: 'records',
          intervals: [
            { first_log: 1, last_log: 2, dataset_count: 3, from_utc: null, to_utc: null },
          ],
        },
        {
          sequence: 'lotes_historia_frxxauusd',
          data: 'ticks',
          intervals: [
            {
              first_log: 1,
              last_log: 2,
              dataset_count: 3,
              from_utc: '2025-12-30T00:00:00.000Z',
              to_utc: day('01-05'),
            },
          ],
        },
        {
          sequence: 'lotes_historia_r_100',
          data: 'ticks',
          intervals: [
            {
              first_log: 1,
              last_log: 1,
              dataset_count: 1,
              from_utc: '2025-12-31T00:00:00.000Z',
              to_utc: day('01-06'),
            },
          ],
        },
        {
          sequence: 'lotes_horarios',
          data: 'records',
          intervals: [
            { first_log: 1, last_log: 1, dataset_count: 3, from_utc: null, to_utc: null },
          ],
        },
      ],
    });
  });

  it('un dataset sin verificar corta el tramo y deja fuera el resto de su log; un log que falta también', () => {
    const first = dataset('R_100', 1, [0, 0], { ticks: [day('01-01'), day('01-02')] });
    const unverified = dataset('R_100', 1, [1, 1], {
      ticks: [day('01-02'), day('01-03')],
      verified: false,
    });
    const afterIt = dataset('R_100', 1, [2, 2], { ticks: [day('01-03'), day('01-04')] });
    const nextLog = dataset('R_100', 2, [0, 0], { ticks: [day('01-04'), day('01-05')] });
    const nextLog2 = dataset('R_100', 2, [1, 1], { ticks: [day('01-05'), day('01-06')] });
    // Falta el log 3.
    const afterGap = dataset('R_100', 4, [0, 0], { ticks: [day('01-07'), day('01-08')] });
    const intervals = researchDatasetsOf([first, unverified, afterIt, nextLog, nextLog2, afterGap])
      .sequences[0]?.intervals;
    expect(intervals).toEqual([
      { first_log: 1, last_log: 1, dataset_count: 1, from_utc: day('01-01'), to_utc: day('01-02') },
      { first_log: 2, last_log: 2, dataset_count: 2, from_utc: day('01-04'), to_utc: day('01-06') },
      { first_log: 4, last_log: 4, dataset_count: 1, from_utc: day('01-07'), to_utc: day('01-08') },
    ]);
  });

  it('las velas cuentan por el fin de sus velas, y un tramo sin datos va sin instantes', () => {
    const candles = dataset('lotes_velas', 1, [0, 0], {
      ticks: [day('01-09'), day('01-10')],
      candles: [day('01-01'), day('01-02')],
    });
    const empty = dataset('R_100', 1, [0, 0]);
    expect(researchDatasetsOf([candles, empty]).sequences).toEqual([
      {
        sequence: 'R_100',
        data: 'ticks',
        intervals: [{ first_log: 1, last_log: 1, dataset_count: 1, from_utc: null, to_utc: null }],
      },
      {
        sequence: 'lotes_velas',
        data: 'candles',
        intervals: [
          {
            first_log: 1,
            last_log: 1,
            dataset_count: 1,
            from_utc: day('01-01'),
            to_utc: day('01-02'),
          },
        ],
      },
    ]);
  });
});

describe('la cobertura de la versión 2 (GET /api/v2/investigacion/datasets)', () => {
  it('suma a los tramos si el último dataset de cada secuencia está en uno y cuándo se publicó', () => {
    // Q4, el último de las cotizaciones, sin verificar; S3, el último de los horarios, verificado.
    const { all } = world({ verified: { Q4: false } });
    const coverage = researchDatasetCoverageOf([...all].reverse());
    expect(
      coverage.sequences.map((item) => ({
        sequence: item.sequence,
        data: item.data,
        last_in_interval: item.last_in_interval,
        last_published_at_utc: item.last_published_at_utc,
      })),
    ).toEqual([
      {
        sequence: 'R_100',
        data: 'ticks',
        last_in_interval: true,
        last_published_at_utc: day('01-01'),
      },
      {
        sequence: 'frxXAUUSD',
        data: 'ticks',
        last_in_interval: true,
        last_published_at_utc: day('01-01'),
      },
      {
        sequence: 'lotes_cotizaciones',
        data: 'records',
        last_in_interval: false,
        last_published_at_utc: day('01-12'),
      },
      {
        sequence: 'lotes_historia_frxxauusd',
        data: 'ticks',
        last_in_interval: true,
        last_published_at_utc: day('01-01'),
      },
      {
        sequence: 'lotes_historia_r_100',
        data: 'ticks',
        last_in_interval: true,
        last_published_at_utc: day('01-01'),
      },
      {
        sequence: 'lotes_horarios',
        data: 'records',
        last_in_interval: true,
        last_published_at_utc: day('01-10'),
      },
    ]);
    expect(coverage.sequences.map((item) => item.intervals)).toEqual(
      researchDatasetsOf(all).sequences.map((item) => item.intervals),
    );
    expect(researchDatasetCoverageSchema.parse(coverage)).toEqual(coverage);
  });

  it('el último en el orden del log, no el último publicado; y sin verificar, fuera del tramo', () => {
    // La cola de un log detenido, publicada después del log siguiente.
    const tail = dataset('lotes_horarios', 1, [1, 1], { published: day('01-09') });
    const head = dataset('lotes_horarios', 1, [0, 0], { published: day('01-02') });
    const next = dataset('lotes_horarios', 2, [0, 0], { published: day('01-05') });
    expect(researchDatasetCoverageOf([tail, next, head]).sequences[0]).toMatchObject({
      last_in_interval: true,
      last_published_at_utc: day('01-05'),
    });
    const unverified = dataset('lotes_horarios', 2, [0, 0], {
      published: day('01-05'),
      verified: false,
    });
    expect(researchDatasetCoverageOf([head, tail, unverified]).sequences[0]).toMatchObject({
      intervals: [{ first_log: 1, last_log: 1, dataset_count: 2 }],
      last_in_interval: false,
      last_published_at_utc: day('01-05'),
    });
    const alone = dataset('R_100', 1, [0, 0], {
      ticks: [day('01-01'), day('01-02')],
      verified: false,
    });
    expect(researchDatasetCoverageOf([alone]).sequences[0]).toMatchObject({
      intervals: [],
      last_in_interval: false,
    });
  });
});

describe('el conjunto de datasets de una búsqueda', () => {
  it('lleva cada log desde su segmento 0 hasta el dataset que llega al final, y las cotizaciones y los horarios enteros', () => {
    // Las cotizaciones y los horarios van enteros, también Q4, publicado después del final del período.
    const { all, items, ids } = world();
    const selection = selectResearchDatasets(SPEC, all);
    expect(selection.set).toEqual({
      schema_version: '1.0.0',
      series: [
        { sequence: 'R_100', dataset_ids: ids('R2') },
        { sequence: 'frxXAUUSD', dataset_ids: ids('L1', 'L2') },
        { sequence: 'lotes_cotizaciones', dataset_ids: ids('Q1', 'Q2', 'Q3', 'Q4') },
        { sequence: 'lotes_historia_frxxauusd', dataset_ids: ids('H1', 'H2', 'H3') },
        { sequence: 'lotes_historia_r_100', dataset_ids: ids('R1') },
        { sequence: 'lotes_horarios', dataset_ids: ids('S1', 'S2', 'S3') },
      ],
    });
    expect(selection.manifests).toEqual(
      [items.R2, items.L1, items.L2, items.Q1, items.Q2, items.Q3, items.Q4, items.H1, items.H2]
        .concat([items.H3, items.R1, items.S1, items.S2, items.S3])
        .map((item) => item.manifest),
    );
  });

  it('lo que pide el motor sin registrar una búsqueda elige con las mismas reglas, solo con sus series (PR 1a de ADR-0033 §9)', () => {
    const { all, ids } = world();
    const [market] = SPEC.series;
    const query = {
      market: { data: 'ticks' as const },
      period: SPEC.period,
      series: [{ symbol: 'frxXAUUSD' as const, sequences: market?.sequences ?? [] }],
    };
    expect(selectResearchDatasets(query, all).set).toEqual({
      schema_version: '1.0.0',
      series: [
        { sequence: 'frxXAUUSD', dataset_ids: ids('L1', 'L2') },
        { sequence: 'lotes_cotizaciones', dataset_ids: ids('Q1', 'Q2', 'Q3', 'Q4') },
        { sequence: 'lotes_historia_frxxauusd', dataset_ids: ids('H1', 'H2', 'H3') },
        { sequence: 'lotes_horarios', dataset_ids: ids('S1', 'S2', 'S3') },
      ],
    });
    // Las mismas comprobaciones: unas velas en una serie de ticks, un período que los datos no
    // cubren y una secuencia que no es de buoh.
    const sequences = market?.sequences ?? [];
    expect(
      rejection(() =>
        selectResearchDatasets(
          { ...query, series: [{ symbol: 'frxXAUUSD', sequences: [...sequences, 'lotes_velas'] }] },
          all,
        ),
      ),
    ).toBe('sequence_mismatch');
    expect(
      rejection(() =>
        selectResearchDatasets(
          { ...query, period: { ...query.period, to_utc: '2026-01-20T00:00:00.000Z' } },
          all,
        ),
      ),
    ).toBe('datasets_not_covered');
    expect(
      rejection(() =>
        selectResearchDatasets(
          { ...query, series: [{ symbol: 'frxXAUUSD', sequences: ['otra', ...sequences] }] },
          all,
        ),
      ),
    ).toBe('sequence_unknown');
  });

  it('empieza en el log donde empieza el período, aunque los anteriores estén verificados', () => {
    const { all, ids } = world();
    const later = specWith(() => ({
      ...SPEC,
      period: { from_utc: day('01-04'), to_utc: SPEC.period.to_utc },
      windows: {
        train: { from_utc: day('01-04'), to_utc: day('01-07') },
        validation: SPEC.windows.validation,
      },
    }));
    // El período empieza en el log 2 de la historia: el log 1 no entra.
    expect(
      selectResearchDatasets(later, all).set.series.find(
        (item) => item.sequence === 'lotes_historia_frxxauusd',
      )?.dataset_ids,
    ).toEqual(ids('H3'));
  });

  it('un período que empieza justo en un dataset empieza en el log de ese dataset', () => {
    const { all, ids } = world();
    const exact = specWith(() => ({
      ...SPEC,
      period: { from_utc: day('01-03', '00:00:01.000'), to_utc: SPEC.period.to_utc },
      windows: {
        train: { from_utc: day('01-04'), to_utc: day('01-07') },
        validation: SPEC.windows.validation,
      },
    }));
    expect(
      selectResearchDatasets(exact, all).set.series.find(
        (item) => item.sequence === 'lotes_historia_frxxauusd',
      )?.dataset_ids,
    ).toEqual(ids('H3'));
  });

  it('dos tramos de una secuencia en el período dejan un hueco, aunque otra secuencia cubra el resto', () => {
    // La historia tiene un hueco dentro del período, entre H2, sin verificar, y H3.
    const { all } = world({ verified: { H2: false } });
    const withHole = all.map((item) =>
      item.sequence === 'lotes_historia_frxxauusd' && item.log === 1 && item.first_segment === 0
        ? {
            ...item,
            ticks: { from_utc: '2025-12-30T00:00:00.000Z', to_utc: day('01-02', '12:00:00.000') },
          }
        : item,
    );
    expect(rejection(() => selectResearchDatasets(SPEC, withHole))).toBe('datasets_not_covered');
  });

  it.each([
    ['un dataset sin verificar en el período de la historia', { H2: false }],
    ['un dataset sin verificar en el período en vivo', { L1: false }],
    ['el primer dataset de los horarios sin verificar', { S1: false }],
    ['unas cotizaciones publicadas antes del final del período fuera del tramo', { Q2: false }],
    ['el control de R_100 sin su historia', { R1: false }],
    ['unos horarios sin verificar publicados justo al final del período', { S3: false }],
    ['unas cotizaciones sin verificar, aunque se publicaran después del final', { Q4: false }],
  ])('%s no cubre el período (datasets_not_covered)', (_name, verified) => {
    expect(rejection(() => selectResearchDatasets(SPEC, world({ verified }).all))).toBe(
      'datasets_not_covered',
    );
  });

  it('un período que pasa de los datos, o dos tramos que dejan un hueco, no lo cubren', () => {
    const { all } = world();
    const tooLong = specWith(() => ({
      ...SPEC,
      period: { from_utc: SPEC.period.from_utc, to_utc: day('01-20') },
      windows: {
        train: SPEC.windows.train,
        validation: { from_utc: day('01-07'), to_utc: day('01-20') },
      },
    }));
    expect(rejection(() => selectResearchDatasets(tooLong, all))).toBe('datasets_not_covered');
    const hole = all.map((item) =>
      item.sequence === 'frxXAUUSD' && item.log === 1 && item.first_segment === 4
        ? { ...item, verified: false }
        : item.sequence === 'frxXAUUSD' && item.log === 2
          ? { ...item, ticks: { from_utc: day('01-09'), to_utc: day('01-13') } }
          : item,
    );
    expect(rejection(() => selectResearchDatasets(SPEC, hole))).toBe('datasets_not_covered');
    expect(rejection(() => selectResearchDatasets(SPEC, []))).toBe('datasets_not_covered');
  });

  it('la cola de un log de las cotizaciones publicada tarde entra: las cotizaciones van enteras', () => {
    // El log 1 de las cotizaciones se detuvo en Q1, publicó el log 2 y, tras un despliegue, su cola.
    const { all, items, ids } = world();
    const lateTail = dataset('lotes_cotizaciones', 1, [2, 2], { published: day('01-11') });
    const reordered = all.map((item) =>
      item === items.Q2 ? { ...item, published_at_utc: day('01-11') } : item,
    );
    // Q2 (log 1) se publica el 01-11, después de Q3 (log 2), que va el 01-09.
    const shuffled = reordered.map((item) =>
      item.dataset_id === items.Q3.dataset_id ? { ...item, published_at_utc: day('01-09') } : item,
    );
    expect(
      selectResearchDatasets(SPEC, [...shuffled, lateTail]).set.series.find(
        (item) => item.sequence === 'lotes_cotizaciones',
      )?.dataset_ids,
    ).toEqual([...ids('Q1', 'Q2'), lateTail.dataset_id, ...ids('Q3', 'Q4')]);
  });

  it('una cola publicada tarde, antes o después del log siguiente, no deja fuera ningún dataset de los horarios', () => {
    // El log 1 de los horarios se detuvo tras S1 y su cola se publicó tras un despliegue: antes del
    // dataset del log 2 o después. Los registros del log 2 son posteriores a los de la cola.
    const { all } = world();
    const others = all.filter((item) => item.sequence !== 'lotes_horarios');
    for (const [tailAt, log2At] of [
      [day('01-12'), day('01-10')],
      [day('01-09'), day('01-13')],
    ] as const) {
      const s1 = dataset('lotes_horarios', 1, [0, 0], { published: day('01-01') });
      const tail = dataset('lotes_horarios', 1, [1, 1], { published: tailAt });
      const log2 = dataset('lotes_horarios', 2, [0, 0], { published: log2At });
      expect(
        selectResearchDatasets(SPEC, [...others, s1, tail, log2]).set.series.find(
          (item) => item.sequence === 'lotes_horarios',
        )?.dataset_ids,
      ).toEqual([s1.dataset_id, tail.dataset_id, log2.dataset_id]);
    }
  });

  it('el último dataset de los horarios, en el orden del log, tiene que publicarse en el final o después, aunque una cola tardía lo haga', () => {
    // El log 1 de los horarios se detuvo; el log 2 se publicó el 01-05, y el log 3 no ha llegado.
    // Un despliegue publica la cola del log 1 el 01-11, después del final: no cubre del 01-05 al 01-10.
    const { all } = world();
    const others = all.filter((item) => item.sequence !== 'lotes_horarios');
    const s1 = dataset('lotes_horarios', 1, [0, 0], { published: day('01-01') });
    const tail = dataset('lotes_horarios', 1, [1, 1], { published: day('01-11') });
    const log2 = dataset('lotes_horarios', 2, [0, 0], { published: day('01-05') });
    expect(rejection(() => selectResearchDatasets(SPEC, [...others, s1, tail, log2]))).toBe(
      'datasets_not_covered',
    );
  });

  it('lo mismo en las cotizaciones: una cola tardía no cubre los logs siguientes', () => {
    const { all } = world();
    const others = all.filter((item) => item.sequence !== 'lotes_cotizaciones');
    const q1 = dataset('lotes_cotizaciones', 1, [0, 0], { published: day('01-01') });
    const tail = dataset('lotes_cotizaciones', 1, [1, 1], { published: day('01-11') });
    const log2 = dataset('lotes_cotizaciones', 2, [0, 0], {
      published: day('01-09', '21:00:00.000'),
    });
    expect(rejection(() => selectResearchDatasets(SPEC, [...others, q1, tail, log2]))).toBe(
      'datasets_not_covered',
    );
  });

  it('unos registros que no empiezan en su log 1 no cubren el período', () => {
    const { all } = world();
    const fromLog2 = all.filter((item) => !(item.sequence === 'lotes_horarios' && item.log === 1));
    const later = dataset('lotes_horarios', 2, [0, 0], { published: day('01-10') });
    expect(rejection(() => selectResearchDatasets(SPEC, [...fromLog2, later]))).toBe(
      'datasets_not_covered',
    );
  });

  it('unos registros sin ninguno publicado en el final del período o después no lo cubren', () => {
    const { all, items } = world();
    const early = all.filter((item) => item !== items.Q3 && item !== items.Q4);
    expect(rejection(() => selectResearchDatasets(SPEC, early))).toBe('datasets_not_covered');
  });

  it('la historia de los horarios va entera, con sus 25 días, aunque se publicara antes del final del período; incompleta, sin ella o sin verificar, no lo cubre', () => {
    const { all, ids } = world();
    const spec = specWith((value) => ({
      ...SPEC,
      series: value.series.map((item) => ({
        ...item,
        sequences: [...item.sequences, 'lotes_historia_horarios'].sort(),
      })),
    }));
    const closed = Array.from({ length: 25 }, (_, index) =>
      dataset('lotes_historia_horarios', 1, [index, index], { published: day('01-01') }),
    );
    const selection = selectResearchDatasets(spec, [...all, ...closed]);
    expect(selection.set.series).toContainEqual({
      sequence: 'lotes_historia_horarios',
      dataset_ids: closed.map((item) => item.dataset_id),
    });
    expect(selection.set.series.find((item) => item.sequence === 'lotes_horarios')).toEqual({
      sequence: 'lotes_horarios',
      dataset_ids: ids('S1', 'S2', 'S3'),
    });
    expect(rejection(() => selectResearchDatasets(spec, all))).toBe('datasets_not_covered');
    // Un comando que paró a medias: 24 de 25.
    expect(rejection(() => selectResearchDatasets(spec, [...all, ...closed.slice(0, 24)]))).toBe(
      'datasets_not_covered',
    );
    const unverified = closed.map((item, index) =>
      index === 24 ? { ...item, verified: false } : item,
    );
    expect(rejection(() => selectResearchDatasets(spec, [...all, ...unverified]))).toBe(
      'datasets_not_covered',
    );
    // Los horarios de cada semana siguen necesitando uno publicado en el final o después.
    const early = [...all, ...closed].filter(
      (item) => !(item.sequence === 'lotes_horarios' && item.published_at_utc >= day('01-10')),
    );
    expect(rejection(() => selectResearchDatasets(spec, early))).toBe('datasets_not_covered');
  });

  it('la historia del horario del 2026-07-14 va entera, con su único dataset; sin él o sin verificar, no lo cubre', () => {
    const { all } = world();
    const spec = specWith((value) => ({
      ...SPEC,
      series: value.series.map((item) => ({
        ...item,
        sequences: [...item.sequences, 'lotes_historia_horarios_b'].sort(),
      })),
    }));
    const only = dataset('lotes_historia_horarios_b', 1, [0, 0], { published: day('01-01') });
    const selection = selectResearchDatasets(spec, [...all, only]);
    expect(selection.set.series).toContainEqual({
      sequence: 'lotes_historia_horarios_b',
      dataset_ids: [only.dataset_id],
    });
    expect(rejection(() => selectResearchDatasets(spec, all))).toBe('datasets_not_covered');
    expect(
      rejection(() => selectResearchDatasets(spec, [...all, { ...only, verified: false }])),
    ).toBe('datasets_not_covered');
    // Un segundo dataset no es de esta historia, que tiene uno.
    const extra = dataset('lotes_historia_horarios_b', 1, [1, 1], { published: day('01-01') });
    expect(rejection(() => selectResearchDatasets(spec, [...all, only, extra]))).toBe(
      'datasets_not_covered',
    );
  });

  it('entre la historia y la captura en vivo no queda ningún hueco: la historia hasta su último dataset y el vivo desde su log 1', () => {
    const { all, items } = world();
    // La captura sin su log 1: empieza en el log 2.
    const withoutLog1 = all
      .filter((item) => item !== items.L1 && item !== items.L2)
      .map((item) =>
        item === items.L3
          ? { ...item, ticks: { from_utc: day('01-05', '00:00:01.000'), to_utc: day('01-13') } }
          : item,
      );
    expect(rejection(() => selectResearchDatasets(SPEC, withoutLog1))).toBe('datasets_not_covered');
    // La historia con un dataset más, sin verificar, después del que se elige.
    const tail = dataset('lotes_historia_frxxauusd', 3, [0, 0], {
      ticks: [day('01-05', '00:00:00.500'), day('01-05', '00:00:00.900')],
      verified: false,
    });
    expect(rejection(() => selectResearchDatasets(SPEC, [...all, tail]))).toBe(
      'datasets_not_covered',
    );
  });

  it('una secuencia que no es de buoh es sequence_unknown', () => {
    const spec = specWith((value) => ({
      ...SPEC,
      series: value.series.map((item) =>
        item.role === 'r_100' ? item : { ...item, sequences: [...item.sequences, 'otra'] },
      ),
    }));
    expect(rejection(() => selectResearchDatasets(spec, world().all))).toBe('sequence_unknown');
  });

  it.each([
    ['los ticks de otro símbolo', ['frxXAUUSD', 'lotes_historia_r_100']],
    ['solo registros', ['lotes_cotizaciones', 'lotes_horarios']],
    ['velas en una búsqueda de ticks', ['frxXAUUSD', 'lotes_velas']],
    [
      'sus ticks pero sin los horarios',
      ['frxXAUUSD', 'lotes_cotizaciones', 'lotes_historia_frxxauusd'],
    ],
  ])('una serie con %s es sequence_mismatch', (_name, sequences) => {
    const spec = specWith((value) => ({
      ...SPEC,
      series: value.series.map((item) => (item.role === 'r_100' ? item : { ...item, sequences })),
    }));
    expect(rejection(() => selectResearchDatasets(spec, world().all))).toBe('sequence_mismatch');
  });

  it('10 000 datasets caben, y uno más es too_many_datasets', () => {
    const { all } = world();
    const others = all.filter((item) => item.sequence !== 'lotes_horarios');
    // Los demás del ejemplo que entran en el conjunto: R2, L1, L2, Q1 a Q4, H1, H2, H3 y R1.
    // El último horario se publica al final del período.
    const schedules = (count: number) =>
      Array.from({ length: count }, (_, index) =>
        dataset('lotes_horarios', 1, [index, index], {
          published: index === count - 1 ? day('01-10') : day('01-01'),
        }),
      );
    expect(
      selectResearchDatasets(SPEC, [...others, ...schedules(10_000 - 11)]).manifests,
    ).toHaveLength(10_000);
    expect(
      rejection(() => selectResearchDatasets(SPEC, [...others, ...schedules(10_001 - 11)])),
    ).toBe('too_many_datasets');
  });
});
