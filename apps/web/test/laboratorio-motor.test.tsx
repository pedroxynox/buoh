/**
 * El Laboratorio sobre el motor de investigación en la web servida por la API (ADR-0023 §10; PR 6b
 * de su §14; concepto de interfaz §16): la forma de las cinco respuestas, contrastada con los
 * esquemas de `@buoh/contracts`; la especificación en palabras; el estado del motor, en marcha o sin
 * noticias; la vista en cada estado, sin controles para cambiar nada; y las lecturas de la API, sin
 * el token CSRF. Los documentos son los ejemplos de packages/contracts, con sus SHA-256 calculados
 * allí con Python, y sus variantes, sintéticas.
 */
import { readFileSync } from 'node:fs';

import {
  deriveResearchSearchId,
  LABORATORY_DATASETS_SEQUENCES_MAX as CONTRACT_DATASETS_SEQUENCES_MAX,
  LABORATORY_REPORTS_MAX as CONTRACT_REPORTS_MAX,
  LABORATORY_SEARCHES_MAX as CONTRACT_SEARCHES_MAX,
  laboratoryEngineSchema,
  laboratoryReportSchema,
  laboratoryReportsSchema,
  laboratorySearchesSchema,
  laboratorySearchSchema,
  researchDocumentSha256,
  type LaboratoryEngine,
  type LaboratoryReport,
  type LaboratoryReports,
  type LaboratorySearch,
  type LaboratorySearches,
  type ResearchSearchSpec,
  type ResearchSearchSummary,
} from '@buoh/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { api } from '../src/components/auth/api';
import { LaboratorioReal } from '../src/components/LaboratorioReal';
import { MotorDesktop } from '../src/components/MotorDesktop';
import { MotorReal } from '../src/components/MotorReal';
import {
  BusquedasView,
  BusquedaView,
  type SearchesState,
  type SearchState,
} from '../src/components/laboratorio/Busquedas';
import {
  InformesView,
  InformeView,
  type ReportsState,
  type ReportState,
} from '../src/components/laboratorio/Informes';
import { MotorView, type EngineState } from '../src/components/laboratorio/Motor';
import {
  LABORATORY_DATASETS_SEQUENCES_MAX,
  LABORATORY_REPORTS_MAX,
  LABORATORY_SEARCHES_MAX,
  readLaboratoryEngine,
  readLaboratoryReport,
  readLaboratoryReports,
  readLaboratorySearch,
  readLaboratorySearches,
} from '../src/components/laboratorio/respuesta-motor';
import {
  binaryBytesText,
  bytesText,
  engineIsFresh,
  engineView,
  percentText,
  specRows,
} from '../src/components/laboratorio/textos-motor';

type Json = Record<string, unknown>;
/** Las tres secuencias de `DATASETS`. */
type Three = [Json, Json, Json];
const FIXTURE = JSON.parse(
  readFileSync(
    new URL('../../../packages/contracts/test/fixtures/research-contracts.json', import.meta.url),
    'utf8',
  ),
) as {
  spec: ResearchSearchSpec;
  status: Json;
  note: Json;
  report: Json;
  report_1_1: Json;
  summary: ResearchSearchSummary;
  search_id: string;
  summary_sha256: string;
};

/** Los SHA-256 de los JCS del estado y del informe del ejemplo, calculados con Python. */
const STATUS_SHA256 = 'ba2ee57f5d64eb40f8d4a0bb68c032e79059d35b69e0c8af14cff20ca1160c8e';
/** El de la nota del ejemplo (ADR-0027 §2), también calculado con Python. */
const NOTE_SHA256 = '075bd5ec5161b409d0712651fe1699b3dec8da3130ba4da0b6db2c55e2417064';
const REPORT_SHA256 = '5b4a8a47970859ce1714e9abcd6dbfd1726cb2ac7533e0336d9c371b45c03c91';
const SEARCH_ID = FIXTURE.search_id;
const SUMMARY_ID = `sha256:${FIXTURE.summary_sha256}`;
const OTHER_ID = `sha256:${'7'.repeat(64)}`;
/** Una hora de lectura una hora después del estado del ejemplo, escrito a las 12:00. */
const READ_AT = '2026-11-24T13:00:00.000Z';

/** Los datos del motor (PR 2b de ADR-0027 §9): una historia verificada en dos tramos, registros y nada. */
const DATASETS = {
  read_at_utc: READ_AT,
  sequences: [
    {
      sequence: 'lotes_historia_r_100',
      data: 'ticks',
      dataset_count: 4,
      from_utc: '2025-11-01T00:06:08.000Z',
      to_utc: '2026-11-01T00:06:08.000Z',
      intervals: [
        {
          first_log: 1,
          last_log: 1,
          dataset_count: 2,
          from_utc: '2025-11-01T00:06:08.000Z',
          to_utc: '2026-05-25T00:00:00.000Z',
        },
        {
          first_log: 2,
          last_log: 3,
          dataset_count: 1,
          from_utc: '2026-06-01T00:00:00.000Z',
          to_utc: '2026-11-01T00:06:08.000Z',
        },
      ],
    },
    {
      sequence: 'lotes_horarios',
      data: 'records',
      dataset_count: 1,
      from_utc: null,
      to_utc: null,
      intervals: [{ first_log: 1, last_log: 1, dataset_count: 1, from_utc: null, to_utc: null }],
    },
    {
      sequence: 'lotes_velas',
      data: 'candles',
      dataset_count: 0,
      from_utc: null,
      to_utc: null,
      intervals: [],
    },
  ],
};

const ENGINE = {
  read_at_utc: READ_AT,
  latest: {
    source: 'status',
    object_sha256: STATUS_SHA256,
    stored_at_utc: '2026-11-24T12:00:01.585Z',
    status: FIXTURE.status,
  },
  too_many_objects: false,
  future_notes: false,
  datasets: DATASETS,
} as unknown as LaboratoryEngine;

/** La misma lectura con la nota de cada minuto del ejemplo, escrita también a las 12:00. */
const NOTE_ENGINE = {
  read_at_utc: READ_AT,
  latest: {
    source: 'note',
    hour: '2026-11-24T12',
    object_sha256: NOTE_SHA256,
    stored_at_utc: '2026-11-24T12:00:00.912Z',
    note: FIXTURE.note,
  },
  too_many_objects: false,
  future_notes: false,
  datasets: null,
} as unknown as LaboratoryEngine;

/** La nota del ejemplo leída 20 segundos después de escribirla: da noticias (ADR-0027 §5). */
const NOTE_FRESH: LaboratoryEngine = { ...NOTE_ENGINE, read_at_utc: '2026-11-24T12:00:20.000Z' };

const ENTRY = {
  search_id: SEARCH_ID,
  registered_at_utc: '2026-11-23T00:59:00.000Z',
  market: FIXTURE.spec.market,
  windows: FIXTURE.spec.windows,
  summary: {
    summary_id: SUMMARY_ID,
    summarized_at_utc: '2026-11-24T20:31:00.000Z',
    outcome: 'completed',
    finalists: 1,
  },
} as const;
const OLDER_ENTRY = {
  ...ENTRY,
  search_id: OTHER_ID,
  registered_at_utc: '2026-11-20T00:00:00.000Z',
  market: { ...FIXTURE.spec.market, symbol: 'R_100' },
  summary: null,
} as const;
const SEARCHES = {
  searches: [ENTRY, OLDER_ENTRY],
  truncated: false,
} as unknown as LaboratorySearches;

const SEARCH = {
  search_id: SEARCH_ID,
  registered_at_utc: ENTRY.registered_at_utc,
  spec: FIXTURE.spec,
  summary: {
    summary_id: SUMMARY_ID,
    summarized_at_utc: ENTRY.summary.summarized_at_utc,
    summary: FIXTURE.summary,
  },
} as unknown as LaboratorySearch;

const REPORTS = {
  reports: [
    { object_sha256: REPORT_SHA256, stored_at_utc: '2026-11-30T00:00:02.000Z' },
    { object_sha256: '6'.repeat(64), stored_at_utc: '2026-11-23T00:00:02.000Z' },
  ],
  truncated: false,
  too_many_objects: false,
} as LaboratoryReports;

const REPORT = {
  object_sha256: REPORT_SHA256,
  report: FIXTURE.report,
} as unknown as LaboratoryReport;

/** El informe 1.1.0 del ejemplo (ADR-0023 §14, precisión del PR del informe semanal). */
const REPORT_1_1 = {
  object_sha256: researchDocumentSha256(FIXTURE.report_1_1 as never),
  report: FIXTURE.report_1_1,
} as unknown as LaboratoryReport;

const clone = <T,>(value: T): T => structuredClone(value);

function edit(value: unknown, change: (copy: Json) => void): unknown {
  const copy = clone(value) as Json;
  change(copy);
  return copy;
}

describe('las respuestas del Laboratorio sobre el motor, como el contrato', () => {
  it('los topes son los de los contratos', () => {
    expect(LABORATORY_SEARCHES_MAX).toBe(CONTRACT_SEARCHES_MAX);
    expect(LABORATORY_REPORTS_MAX).toBe(CONTRACT_REPORTS_MAX);
    expect(LABORATORY_DATASETS_SEQUENCES_MAX).toBe(CONTRACT_DATASETS_SEQUENCES_MAX);
  });

  it('los ejemplos cumplen el esquema, con sus identidades, y la web los acepta tal cual', () => {
    expect(researchDocumentSha256(FIXTURE.status as never)).toBe(STATUS_SHA256);
    expect(researchDocumentSha256(FIXTURE.note as never)).toBe(NOTE_SHA256);
    expect(researchDocumentSha256(FIXTURE.report as never)).toBe(REPORT_SHA256);
    expect(deriveResearchSearchId(FIXTURE.spec)).toBe(SEARCH_ID);

    const engines = [
      ENGINE,
      NOTE_ENGINE,
      { ...NOTE_ENGINE, future_notes: true },
      {
        read_at_utc: READ_AT,
        latest: null,
        too_many_objects: false,
        future_notes: false,
        datasets: null,
      },
      {
        read_at_utc: READ_AT,
        latest: null,
        too_many_objects: true,
        future_notes: true,
        datasets: DATASETS,
      },
      { ...ENGINE, datasets: { read_at_utc: READ_AT, sequences: [] } },
      edit(ENGINE, (copy) => {
        (copy.latest as Json).status = null;
      }),
      edit(NOTE_ENGINE, (copy) => {
        (copy.latest as Json).note = null;
      }),
    ];
    for (const sample of engines) {
      expect(laboratoryEngineSchema.safeParse(sample).success).toBe(true);
      expect(readLaboratoryEngine(sample)).toEqual(sample);
    }
    for (const sample of [SEARCHES, { searches: [], truncated: true }]) {
      expect(laboratorySearchesSchema.safeParse(sample).success).toBe(true);
      expect(readLaboratorySearches(sample)).toEqual(sample);
    }
    for (const sample of [SEARCH, { ...SEARCH, summary: null }]) {
      expect(laboratorySearchSchema.safeParse(sample).success).toBe(true);
      expect(readLaboratorySearch(sample, SEARCH_ID)).toEqual(sample);
    }
    for (const sample of [
      REPORTS,
      { reports: [], truncated: false, too_many_objects: true },
      { reports: [], truncated: false, too_many_objects: false },
    ]) {
      expect(laboratoryReportsSchema.safeParse(sample).success).toBe(true);
      expect(readLaboratoryReports(sample)).toEqual(sample);
    }
    for (const sample of [REPORT, REPORT_1_1, { object_sha256: REPORT_SHA256, report: null }]) {
      expect(laboratoryReportSchema.safeParse(sample).success).toBe(true);
      expect(readLaboratoryReport(sample, sample.object_sha256)).toEqual(sample);
    }
  });

  it('acepta la confirmación en ticks y hasta 18 fases, como el esquema (ADR-0033 §8)', () => {
    const phase = (name: string, role: string | null, at: string) => ({
      phase: name,
      role,
      started_at_utc: at,
    });
    const longest = [
      phase('registration', null, '2026-11-23T00:59:00.000Z'),
      phase('data', null, '2026-11-23T01:00:00.000Z'),
      phase('study', null, '2026-11-23T01:00:00.000Z'),
      ...['market', 'shuffled', 'r_100'].flatMap((role) =>
        ['random', 'evolutionary', 'optuna', 'validation'].map((name) =>
          phase(name, role, '2026-11-23T02:00:00.000Z'),
        ),
      ),
      ...['summary', 'replay', 'confirmation'].map((name) =>
        phase(name, null, '2026-11-23T03:00:00.000Z'),
      ),
    ];
    expect(longest).toHaveLength(18);
    const confirming = edit(NOTE_ENGINE, (copy) => {
      const search = ((copy.latest as Json).note as Json).search as Json;
      search.phases = longest;
      (search.series as Json[]).push({ role: 'r_100', budget: 1, candidates_evaluated: 0 });
      // El nombre del objeto es el SHA-256 del JCS de la nota.
      (copy.latest as Json).object_sha256 = researchDocumentSha256(
        (copy.latest as Json).note as never,
      );
    });
    expect(laboratoryEngineSchema.safeParse(confirming).success).toBe(true);
    expect(readLaboratoryEngine(confirming)).toEqual(confirming);
    const tooLong = edit(confirming, (copy) => {
      const search = ((copy.latest as Json).note as Json).search as Json;
      (search.phases as Json[]).push(phase('confirmation', null, '2026-11-23T03:00:00.000Z'));
    });
    expect(readLaboratoryEngine(tooLong)).toBeNull();
  });

  it('rechaza lo que rechaza el esquema: claves de más, formatos, topes, repetidos, orden y too_many_objects', () => {
    const engines: unknown[] = [
      { ...ENGINE, too_many_objects: true },
      { ...ENGINE, extra: 1 },
      edit(ENGINE, (copy) => {
        ((copy.latest as Json).status as Json).stage = 'otra';
      }),
      edit(ENGINE, (copy) => {
        ((copy.latest as Json).status as Json).written_at_utc = '2026-02-30T00:00:00.000Z';
      }),
      edit(ENGINE, (copy) => {
        ((copy.latest as Json).status as Json).errors = [
          { code: 'api_rejected', count: 0, last_at_utc: '2026-11-24T03:10:00.000Z' },
        ];
      }),
      edit(ENGINE, (copy) => {
        (copy.latest as Json).object_sha256 = 'A'.repeat(64);
      }),
      { ...NOTE_ENGINE, too_many_objects: true },
      { read_at_utc: READ_AT, latest: null, too_many_objects: false },
      { read_at_utc: READ_AT, latest: null, too_many_objects: false, future_notes: false },
      // Los datos del motor, con las reglas de su esquema.
      ...(
        [
          (sequences: Three) => sequences.reverse(),
          (sequences: Three) => sequences.push({ ...sequences[0] }),
          (sequences: Three) => {
            Object.assign(sequences[0], { to_utc: null, intervals: [] });
          },
          (sequences: Three) => {
            Object.assign(sequences[0], { to_utc: '2025-10-31T00:00:00.000Z', intervals: [] });
          },
          (sequences: Three) => {
            sequences[0].dataset_count = -1;
          },
          (sequences: Three) => {
            sequences[0].dataset_count = 3.5;
          },
          (sequences: Three) => {
            (sequences[0].intervals as [Json, Json])[0].first_log = 0;
          },
          (sequences: Three) => {
            Object.assign(sequences[1], {
              from_utc: '2025-11-01T00:06:08.000Z',
              to_utc: '2026-11-01T00:06:08.000Z',
            });
          },
          (sequences: Three) => {
            Object.assign(sequences[2], {
              from_utc: '2025-11-01T00:06:08.000Z',
              to_utc: '2026-11-01T00:06:08.000Z',
            });
          },
          (sequences: Three) => {
            sequences[0].data = 'velas';
          },
          (sequences: Three) => {
            sequences[0].extra = 1;
          },
          (sequences: Three) => {
            (sequences[0].intervals as Json[]).reverse();
          },
          (sequences: Three) => {
            (sequences[0].intervals as [Json, Json])[1].first_log = 1;
          },
          (sequences: Three) => {
            (sequences[0].intervals as [Json, Json])[1].last_log = 1;
          },
          (sequences: Three) => {
            (sequences[0].intervals as [Json, Json])[1].dataset_count = 3;
          },
          (sequences: Three) => {
            (sequences[0].intervals as [Json, Json])[1].dataset_count = 0;
          },
          (sequences: Three) => {
            (sequences[0].intervals as [Json, Json])[0].from_utc = '2025-10-31T00:00:00.000Z';
          },
          (sequences: Three) => {
            (sequences[0].intervals as [Json, Json])[1].to_utc = '2026-11-02T00:00:00.000Z';
          },
          (sequences: Three) => {
            (sequences[0].intervals as [Json, Json])[1].to_utc = '2026-11-01';
          },
          (sequences: Three) => {
            (sequences[0].intervals as [Json, Json])[1].to_utc = null;
          },
          (sequences: Three) => {
            (sequences[0].intervals as [Json, Json])[1].from_utc = '2026-11-01T00:06:08.000Z';
            (sequences[0].intervals as [Json, Json])[1].to_utc = '2026-06-01T00:00:00.000Z';
          },
          (sequences: Three) => {
            (sequences[0].intervals as [Json, Json])[0].extra = 1;
          },
          (sequences: Three) => {
            Object.assign((sequences[1].intervals as [Json])[0], {
              from_utc: '2025-11-01T00:06:08.000Z',
              to_utc: '2026-11-01T00:06:08.000Z',
            });
          },
          (sequences: Three) => {
            (sequences[0].intervals as [Json, Json])[0].from_utc = '2026-01-01';
          },
          (sequences: Three) => {
            Object.assign(sequences[0], { from_utc: null, to_utc: null });
          },
          (sequences: Three) => {
            sequences[2].intervals = [
              { first_log: 1, last_log: 1, dataset_count: 1, from_utc: null, to_utc: null },
            ];
          },
        ] as ((sequences: Three) => unknown)[]
      ).map((change) =>
        edit(ENGINE, (copy) => {
          change((copy.datasets as Json).sequences as Three);
        }),
      ),
      edit(ENGINE, (copy) => {
        (copy.datasets as Json).sequences = Array.from(
          { length: LABORATORY_DATASETS_SEQUENCES_MAX + 1 },
          (_, index) => ({
            ...DATASETS.sequences[2],
            sequence: `s${String(index).padStart(3, '0')}`,
          }),
        );
      }),
      edit(ENGINE, (copy) => {
        delete (copy.datasets as Json).read_at_utc;
      }),
      // Cada fuente con su documento y sus claves.
      edit(NOTE_ENGINE, (copy) => {
        (copy.latest as Json).source = 'status';
      }),
      edit(ENGINE, (copy) => {
        (copy.latest as Json).source = 'note';
      }),
      edit(NOTE_ENGINE, (copy) => {
        (copy.latest as Json).note = FIXTURE.status;
      }),
      // La carpeta, una hora UTC que existe.
      edit(NOTE_ENGINE, (copy) => {
        (copy.latest as Json).hour = '2026-11-24T24';
      }),
      edit(NOTE_ENGINE, (copy) => {
        (copy.latest as Json).hour = '2026-02-30T12';
      }),
      edit(NOTE_ENGINE, (copy) => {
        ((copy.latest as Json).note as Json).main = { last_at_utc: READ_AT };
      }),
      edit(NOTE_ENGINE, (copy) => {
        (((copy.latest as Json).note as Json).agenda as Json[]).push({
          name: 'Con Mayusculas',
          state: 'waiting',
          reason: 'queued',
          search_id: null,
        });
      }),
      edit(NOTE_ENGINE, (copy) => {
        (((copy.latest as Json).note as Json).search as Json).phases = [];
      }),
    ];
    for (const sample of engines) {
      expect(laboratoryEngineSchema.safeParse(sample).success).toBe(false);
      expect(readLaboratoryEngine(sample)).toBeNull();
    }
    const searches: unknown[] = [
      { ...SEARCHES, searches: [ENTRY, ENTRY] },
      { ...SEARCHES, searches: [OLDER_ENTRY, ENTRY] },
      { ...SEARCHES, searches: Array.from({ length: 101 }, () => OLDER_ENTRY) },
      { searches: [{ ...ENTRY, market: { ...ENTRY.market, symbol: 'R_75' } }], truncated: false },
    ];
    for (const sample of searches) {
      expect(laboratorySearchesSchema.safeParse(sample).success).toBe(false);
      expect(readLaboratorySearches(sample)).toBeNull();
    }
    const details: unknown[] = [
      edit(SEARCH, (copy) => {
        ((copy.summary as Json).summary as Json).search_id = OTHER_ID;
      }),
      edit(SEARCH, (copy) => {
        ((copy.spec as Json).execution as Json).cost_scale = '1.5';
      }),
      edit(SEARCH, (copy) => {
        (((copy.spec as Json).grammar as Json).indicators as Json[]).push({
          indicator: 'sma',
          n: { min: 0, max: 10 },
          k: null,
        });
      }),
      edit(SEARCH, (copy) => {
        ((copy.summary as Json).summary as Json).pbo = '0.5';
      }),
    ];
    for (const sample of details) {
      expect(laboratorySearchSchema.safeParse(sample).success).toBe(false);
      expect(readLaboratorySearch(sample, SEARCH_ID)).toBeNull();
    }
    const reportLists: unknown[] = [
      { ...REPORTS, too_many_objects: true },
      { reports: [], truncated: true, too_many_objects: true },
      { ...REPORTS, reports: [...REPORTS.reports].reverse() },
      { ...REPORTS, reports: [REPORTS.reports[0], REPORTS.reports[0]] },
      {
        ...REPORTS,
        reports: Array.from({ length: 105 }, (_, index) => ({
          object_sha256: index.toString(16).padStart(64, '0'),
          stored_at_utc: '2026-11-23T00:00:00.000Z',
        })),
      },
    ];
    for (const sample of reportLists) {
      expect(laboratoryReportsSchema.safeParse(sample).success).toBe(false);
      expect(readLaboratoryReports(sample)).toBeNull();
    }
    const reports: unknown[] = [
      edit(REPORT, (copy) => {
        ((copy.report as Json).controls as Json).considered = 21;
      }),
      edit(REPORT, (copy) => {
        ((copy.report as Json).patterns as Json[])[0] = {
          ...((copy.report as Json).patterns as Json[])[0],
          value: '-0.000000',
        };
      }),
    ];
    for (const sample of reports) {
      expect(laboratoryReportSchema.safeParse(sample).success).toBe(false);
      expect(readLaboratoryReport(sample, REPORT_SHA256)).toBeNull();
    }
  });

  it('el detalle tiene que ser el pedido', () => {
    expect(readLaboratorySearch(SEARCH, OTHER_ID)).toBeNull();
    expect(readLaboratoryReport(REPORT, '6'.repeat(64))).toBeNull();
  });

  function seeded(seed: number) {
    let state = seed >>> 0;
    return () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const POOL: unknown[] = [
    null,
    0,
    1,
    2,
    21,
    -1,
    1.5,
    '',
    'x',
    '1',
    '0.5',
    '1.000000',
    '-0.000120',
    true,
    false,
    [],
    {},
    'R_100',
    'frxXAUUSD',
    'ticks',
    'tick',
    'sma',
    'market',
    'shuffled',
    'optuna',
    'registration',
    'replay',
    'confirmation',
    'waiting',
    'queued',
    '2.0.0',
    '2026-11-24T12',
    '2026-11-24T24',
    'entrada-del-oro',
    'completed',
    'running',
    'api_rejected',
    'approved',
    'permanente',
    '1.0.0',
    '2026-11-24T12:00:00.000Z',
    '2026-11-24T12:00:00Z',
    'a'.repeat(64),
    `sha256:${'e'.repeat(64)}`,
    { min: 1, max: 2 },
    { from_utc: '2026-11-24T12:00:00.000Z', to_utc: '2026-11-25T12:00:00.000Z' },
  ];

  /** Cambia una cosa al azar: borra, añade o reemplaza un campo, o reordena una lista. */
  function mutate(value: unknown, random: () => number): unknown {
    const copy = structuredClone(value);
    const holders: (Json | unknown[])[] = [];
    const walk = (node: unknown) => {
      if (Array.isArray(node)) {
        holders.push(node);
        node.forEach(walk);
      } else if (typeof node === 'object' && node !== null) {
        holders.push(node as Json);
        Object.values(node).forEach(walk);
      }
    };
    walk(copy);
    const holder = holders[Math.floor(random() * holders.length)];
    const pick = structuredClone(POOL[Math.floor(random() * POOL.length)]);
    if (holder === undefined) {
      return pick;
    }
    if (Array.isArray(holder)) {
      const choice = random();
      if (holder.length > 0 && choice < 0.3) {
        holder.splice(Math.floor(random() * holder.length), 1);
      } else if (holder.length > 0 && choice < 0.6) {
        holder.push(structuredClone(holder[Math.floor(random() * holder.length)]));
      } else if (choice < 0.8) {
        holder.reverse();
      } else {
        holder[Math.floor(random() * Math.max(holder.length, 1))] = pick;
      }
      return copy;
    }
    const keys = Object.keys(holder);
    const choice = random();
    const key = keys[Math.floor(random() * keys.length)];
    if (key !== undefined && choice < 0.2) {
      Reflect.deleteProperty(holder, key);
    } else if (choice < 0.3) {
      holder.extra = pick;
    } else if (key !== undefined) {
      holder[key] = pick;
    }
    return copy;
  }

  /** El SHA-256 de un JCS, o `undefined` si el valor no tiene JCS. */
  function hashOf(document: unknown): string | undefined {
    try {
      return researchDocumentSha256(document as never);
    } catch {
      return undefined;
    }
  }

  /**
   * Pone las identidades que la web no comprueba, el nombre de cada objeto y las de la búsqueda y su
   * resumen, para que un hash no sea la única diferencia con el esquema.
   */
  function withIds(value: unknown): unknown {
    if (typeof value !== 'object' || value === null) {
      return value;
    }
    const record = value as Json;
    const latest = record.latest as Json | null | undefined;
    if (typeof latest === 'object' && latest !== null) {
      const document = 'note' in latest ? latest.note : latest.status;
      if (document !== null && document !== undefined) {
        latest.object_sha256 = hashOf(document) ?? latest.object_sha256;
      }
    }
    if ('report' in record && record.report !== null) {
      record.object_sha256 = hashOf(record.report) ?? record.object_sha256;
    }
    if ('spec' in record) {
      try {
        record.search_id = deriveResearchSearchId(record.spec as ResearchSearchSpec);
      } catch {
        // Sin JCS no es una especificación: se queda con la identidad que tenía.
      }
      const summary = record.summary as Json | null | undefined;
      if (typeof summary === 'object' && summary !== null && 'summary' in summary) {
        const hash = hashOf(summary.summary);
        summary.summary_id = hash === undefined ? summary.summary_id : `sha256:${hash}`;
      }
    }
    return value;
  }

  /**
   * Lo que el esquema rechaza y la web acepta solo pueden ser las reglas entre los campos de los
   * documentos, que comprueba la API y no la web: fallos `custom` dentro de una nota, un estado,
   * una especificación, un resumen o un informe.
   */
  function onlyRulesInsideDocuments(
    issues: readonly { readonly code: string; readonly path: readonly PropertyKey[] }[],
  ) {
    const inside = (path: readonly PropertyKey[]) =>
      (path[0] === 'latest' && (path[1] === 'status' || path[1] === 'note') && path.length > 2) ||
      (path[0] === 'spec' && path.length > 1) ||
      (path[0] === 'summary' && path[1] === 'summary' && path.length > 2) ||
      (path[0] === 'report' && path.length > 1);
    return (
      issues.length > 0 && issues.every((issue) => issue.code === 'custom' && inside(issue.path))
    );
  }

  it('da lo mismo que el esquema en miles de respuestas cambiadas al azar, salvo las reglas dentro de los documentos', () => {
    const random = seeded(2026_12_05);
    const idOf = (value: unknown, key: string) => {
      const id = (value as Json | null)?.[key];
      return typeof id === 'string' ? id : '';
    };
    const cases: {
      read: (value: unknown) => boolean;
      schema: {
        safeParse: (value: unknown) =>
          | { success: true }
          | {
              success: false;
              error: { issues: readonly { code: string; path: readonly PropertyKey[] }[] };
            };
      };
      base: unknown;
    }[] = [
      {
        read: (value) => readLaboratoryEngine(value) !== null,
        schema: laboratoryEngineSchema,
        base: ENGINE,
      },
      {
        read: (value) => readLaboratoryEngine(value) !== null,
        schema: laboratoryEngineSchema,
        base: NOTE_ENGINE,
      },
      {
        read: (value) => readLaboratorySearches(value) !== null,
        schema: laboratorySearchesSchema,
        base: SEARCHES,
      },
      {
        read: (value) => readLaboratorySearch(value, idOf(value, 'search_id')) !== null,
        schema: laboratorySearchSchema,
        base: SEARCH,
      },
      {
        read: (value) => readLaboratoryReports(value) !== null,
        schema: laboratoryReportsSchema,
        base: REPORTS,
      },
      {
        read: (value) => readLaboratoryReport(value, idOf(value, 'object_sha256')) !== null,
        schema: laboratoryReportSchema,
        base: REPORT,
      },
      {
        read: (value) => readLaboratoryReport(value, idOf(value, 'object_sha256')) !== null,
        schema: laboratoryReportSchema,
        base: REPORT_1_1,
      },
    ];
    let accepted = 0;
    let onlyByTheWeb = 0;
    for (let round = 0; round < 7200; round += 1) {
      const current = cases[round % cases.length];
      if (current === undefined) {
        continue;
      }
      const { base, read, schema } = current;
      const value = withIds(mutate(round % 7 === 0 ? mutate(base, random) : base, random));
      const web = read(value);
      const label = JSON.stringify(value).slice(0, 1500);
      const parsed = schema.safeParse(value);
      if (parsed.success) {
        expect(web, label).toBe(true);
        accepted += 1;
      } else if (web) {
        expect(onlyRulesInsideDocuments(parsed.error.issues), label).toBe(true);
        onlyByTheWeb += 1;
      }
    }
    // Las mutaciones no son todas inválidas: también prueban lo que se acepta.
    expect(accepted).toBeGreaterThan(200);
    expect(onlyByTheWeb).toBeGreaterThan(0);
  }, 120_000);
});

describe('el motor en palabras', () => {
  it('en marcha hasta dos horas después de su último estado o de su última nota, y sin noticias desde entonces', () => {
    for (const document of [FIXTURE.status, FIXTURE.note]) {
      const view = engineView(document as never);
      expect(engineIsFresh(view, '2026-11-24T14:00:00.000Z')).toBe(true);
      expect(engineIsFresh(view, '2026-11-24T14:00:00.001Z')).toBe(false);
    }
  });

  it('de la nota, la fase actual con su serie y lo evaluado de esa serie, o de todas en una fase de la búsqueda', () => {
    const note = structuredClone(FIXTURE.note) as never as Parameters<typeof engineView>[0] & {
      search: {
        phases: { phase: string; role: string | null; started_at_utc: string }[];
        series: { candidates_evaluated: number }[];
      };
    };
    expect(engineView(note).search).toMatchObject({
      step: 'Optuna',
      role: 'market',
      candidates_evaluated: 41000,
    });
    note.search.series[1] = { ...note.search.series[1], candidates_evaluated: 9 };
    note.search.phases.push({
      phase: 'summary',
      role: null,
      started_at_utc: '2026-11-24T11:00:00.000Z',
    });
    expect(engineView(note).search).toMatchObject({
      step: 'Resumen',
      role: null,
      candidates_evaluated: 41009,
    });
    expect(engineView({ ...FIXTURE.note, search: null } as never).search).toBeNull();
    expect(engineView(FIXTURE.status as never)).toMatchObject({
      source: 'status',
      search: { step: 'Optuna', role: 'market', candidates_evaluated: 41000 },
    });
  });

  it('bytes, porcentajes y la especificación del ejemplo, sin interpretarla', () => {
    expect(bytesText(4_111_945_728)).toBe('4,1 GB');
    expect(bytesText(94_883_840)).toBe('94,9 MB');
    expect(binaryBytesText(6_442_450_944)).toBe('6,0 GiB');
    expect(binaryBytesText(94_883_840)).toBe('90,5 MiB');
    expect(percentText('0.123456')).toBe('12,3456 %');
    expect(percentText('0.500000')).toBe('50 %');
    expect(percentText('1.000000')).toBe('100 %');
    expect(percentText('0.000000')).toBe('0 %');
    const rows = Object.fromEntries(specRows(FIXTURE.spec));
    expect(rows.Mercado).toBe(
      'Oro (frxXAUUSD) · ticks de buoh; perfil de calidad deriv_options-v1-frxxauusd (111111111111…)',
    );
    expect(rows.Entrenamiento).toBe('del 8 dic 2025, 00:00:00 UTC al 3 ago 2026, 00:00:00 UTC');
    expect(rows['Series y controles']).toBe(
      'Mercado: Oro (frxXAUUSD), con frxXAUUSD, lotes_cotizaciones, lotes_historia_frxxauusd y lotes_horarios; mide en validación 40 finalistas. Control: serie barajada: Oro (frxXAUUSD), con frxXAUUSD, lotes_cotizaciones, lotes_historia_frxxauusd y lotes_horarios; mide en validación 40 finalistas. Control: R_100: R_100, con R_100, lotes_cotizaciones, lotes_historia_r_100 y lotes_horarios; mide en validación 40 finalistas',
    );
    expect(rows.Temporalidades).toBe('cada tick, velas de 1 min y velas de 5 min');
    expect(rows.Indicadores).toBe(
      'posición en las bandas de Bollinger de 10 a 50 periodos y 1,5 y 2 desviaciones, hora UTC, precio, RSI de 2 a 30 periodos y media simple de 5 a 200 periodos',
    );
    expect(rows.Constantes).toBe(
      'posición en las bandas de Bollinger de −0,5 a 1,5, hora UTC de 0 a 23 y RSI de 10 a 90',
    );
    expect(rows.Multiplicadores).toBe(
      '×50, ×100 y ×500; stop loss de 1 USD a 9,50 USD; sin take profit; duración máxima de 1 min a 1 h; con condiciones de salida',
    );
    expect(rows['Sube/baja']).toBe('duraciones de 5 min y 60 min');
    expect(rows.Dirección).toBe('baja y sube');
    expect(rows['Caída máxima']).toBe('50 % del capital, como mucho');
    expect(rows.Señales).toBe(
      'vencen de 1 s a 5 s después; entre entradas, de 0 s a 1 h; de 1 a 50 entradas al día como mucho',
    );
    expect(rows.Métodos).toBe(
      'al azar, 500000 candidatas; evolutiva, 200 generaciones de 1000, con torneos de 4, cruce 0,700000 y mutación 0,100000; Optuna, NSGA-II sobre el Sharpe diario y la caída máxima, 50 estructuras de 2000 pruebas, en lotes de 32',
    );
    expect(rows.Semilla).toBe('18446744073709551615');
    expect(rows['Antigüedad máxima de los datos']).toBe('de 2 s a 10 s');
    // Un rango de un solo valor se escribe una vez.
    const single = structuredClone(FIXTURE.spec);
    single.grammar.indicators = [{ indicator: 'sma', n: { min: 20, max: 20 }, k: null }];
    single.grammar.signal_expiry_ms = { min: 5000, max: 5000 };
    const singleRows = Object.fromEntries(specRows(single));
    expect(singleRows.Indicadores).toBe('media simple de 20 periodos');
    single.grammar.indicators = [{ indicator: 'return', n: { min: 1, max: 1 }, k: null }];
    expect(Object.fromEntries(specRows(single)).Indicadores).toBe('retorno de 1 periodo');
    expect(singleRows.Señales).toMatch(/^vencen 5 s después;/u);
  });
});

const NO_CONTROLS = /<input|<form|Aprobar|Rechazar|Editar|Arrancar|Detener/u;

describe('la vista del motor, de sus búsquedas y de sus informes, en cada estado', () => {
  const renderEngine = (state: EngineState, nowMs: number | null = null) =>
    renderToStaticMarkup(<MotorView state={state} nowMs={nowMs} />);
  const ready = (
    data: LaboratoryEngine,
    refreshFailure: { readonly code: 'network' } | null = null,
  ): EngineState => ({
    kind: 'ready',
    data,
    receivedAtMs: Date.parse(READ_AT),
    checkedAtMs: Date.parse(READ_AT),
    refreshFailure,
  });
  const empty = { read_at_utc: READ_AT, future_notes: false, datasets: null } as const;

  it('el motor: cargando, fallos, sesión cerrada, vacío, demasiados objetos y lo que no vale', () => {
    expect(renderEngine({ kind: 'loading' })).toContain('Cargando el estado del motor…');
    const failed = renderEngine({ kind: 'failed', failure: { code: 'storage_unavailable' } });
    expect(failed).toContain('No se pudo cargar el estado del motor');
    expect(failed).not.toContain('href="/acceso"');
    const closed = renderEngine({ kind: 'failed', failure: { code: 'unauthenticated' } });
    expect(closed).toContain('La sesión se cerró');
    expect(closed).toContain('Las actualizaciones solas no la renuevan');
    expect(closed).toContain('href="/acceso"');
    const none = renderEngine(ready({ ...empty, latest: null, too_many_objects: false }));
    expect(none).toContain('No puedo leer el estado del motor');
    expect(none).toContain('si ya corría, puede llevar más de 8 días parado');
    const many = renderEngine(ready({ ...empty, latest: null, too_many_objects: true }));
    expect(many).toContain('No puedo leer el estado del motor');
    expect(many).toContain('Demasiadas notas o estados guardados');
    const invalid = renderEngine(
      ready({
        ...ENGINE,
        latest: {
          source: 'status',
          object_sha256: STATUS_SHA256,
          stored_at_utc: READ_AT,
          status: null,
        },
      }),
    );
    expect(invalid).toContain('No puedo leer el estado del motor');
    expect(invalid).toContain('El último estado guardado no es válido');
    expect(invalid).toContain('ba2ee57f5d64…');
    const invalidNote = renderEngine(
      ready({
        ...NOTE_ENGINE,
        latest: {
          source: 'note',
          hour: '2026-11-24T12',
          object_sha256: NOTE_SHA256,
          stored_at_utc: READ_AT,
          note: null,
        },
      }),
    );
    expect(invalidNote).toContain('La última nota guardada no es válida');
    expect(invalidNote).toContain('075bd5ec5161…');
    expect(invalidNote).not.toContain('Notas con una hora futura');
    expect(renderEngine(ready({ ...NOTE_FRESH, future_notes: true }))).toContain(
      'Notas con una hora futura',
    );
  });

  it('el estado de cada hora en marcha, con sus cifras, sus errores y los datasets que dejó fuera', () => {
    const html = renderEngine(ready(ENGINE));
    expect(html).toContain('En marcha');
    expect(html).toContain('Lo más nuevo es su estado de cada hora');
    expect(html).not.toContain('Sin noticias');
    expect(html).toContain('Optuna');
    expect(html).toContain('41000 candidatas evaluadas');
    expect(html).toContain('52000');
    expect(html).toContain('21,0 GB usados de 75,0 GB');
    expect(html).toContain('3,0 GiB de un tope de 6,0 GiB');
    expect(html).not.toContain('El motor no se actualiza solo');
    expect(html).toContain('Sin cambios, 24 nov 2026, 11:45:00 UTC');
    expect(html).toContain('La API no respondió');
    expect(html).toContain('api_unavailable');
    expect(html).toContain('el hash del manifiesto no coincide');
    // Sin la nota, ni el camino, ni el pronóstico, ni la agenda.
    expect(html).not.toContain('Camino de la búsqueda');
    expect(html).not.toContain('Agenda');
    expect(html).toContain(
      'Leído en la API el 24 nov 2026, 13:00:00 UTC. La página lo vuelve a pedir cada 30 s',
    );
    expect(html).not.toContain('llegó hace');
    expect(html).not.toMatch(NO_CONTROLS);
    // Con la hora del navegador, cuenta hace cuánto llegó, sin pedir nada.
    expect(renderEngine(ready(ENGINE), Date.parse(READ_AT) + 12_999)).toContain(
      'Leído en la API el 24 nov 2026, 13:00:00 UTC; llegó hace 12 s.',
    );
  });

  it('la nota: la frase arriba, el camino, el avance con su pronóstico, la agenda y sus cifras', () => {
    const html = renderEngine(ready(NOTE_FRESH));
    // El ejemplo trae api_unavailable dos veces en la última hora (regla 4).
    expect(html).toContain('Con problemas');
    expect(html).toContain('La API no respondió: 2 veces en la última hora');
    expect(html.indexOf('Con problemas')).toBeLessThan(html.indexOf('Camino de la búsqueda'));
    expect(html).toContain('Camino de la búsqueda');
    expect(html).toContain('Registro: hecha, desde el 23 nov 2026, 01:00:00 UTC');
    expect(html).toContain(
      '<li aria-current="step"><strong>Optuna · Mercado: en curso, desde el 24 nov 2026, 10:30:00 UTC</strong></li>',
    );
    expect(html).toContain('Medición en validación · Mercado: pendiente');
    expect(html).toContain('Repetición de las finalistas: pendiente');
    expect(html).toContain('41000 de un presupuesto de 428000');
    // El ritmo es el medio de las últimas horas (ADR-0027 §4, precisión del PR que avisa antes de
    // una entrada que no cabe).
    expect(html).toContain('Ritmo medio de las últimas horas');
    expect(html).toContain('52000 candidatas por hora');
    expect(html).toContain('Tope de 48 horas');
    expect(html).toContain('25 nov 2026, 01:00:00 UTC');
    expect(html).toContain(
      'A este ritmo, las candidatas terminarían hacia el 24 nov 2026, 19:26:32 UTC, sin pasar del tope del 25 nov 2026, 01:00:00 UTC.',
    );
    expect(html).toContain('Control: serie barajada');
    expect(html).toContain('<code>r-100-movil</code>');
    expect(html).toContain('Corriendo');
    expect(html).toContain(
      'la API la rechazó porque sus datos no están publicados y verificados en todo su período, o tienen un hueco <code>datasets_not_covered</code>',
    );
    expect(html).toContain('Sin componer');
    expect(html).toContain('Hecha');
    expect(html).toContain('Nota escrita');
    expect(html).toContain('Errores de la última hora');
    expect(html).not.toContain('Errores desde el estado anterior');
    expect(html).toContain('el hash del manifiesto no coincide');
    expect(html).not.toMatch(NO_CONTROLS);
    // Una hora después, la misma nota ya no da noticias (regla 2).
    expect(renderEngine(ready(NOTE_ENGINE))).toContain('Sin noticias desde hace 1 h');
  });

  it('la nota: la memoria y el disco con su tendencia, el gráfico de la velocidad y los datos que usa (PR 3b)', () => {
    const html = renderEngine(
      ready({ ...NOTE_FRESH, datasets: DATASETS as LaboratoryEngine['datasets'] }),
    );
    expect(html).toContain('Memoria y disco del VPS');
    expect(html).toContain('3,0 GiB de un tope de 6,0 GiB (49,7 %)');
    expect(html).toContain(
      'Desde el 24 nov 2026, 10:00:00 UTC, entre 20,9 GB y 21,0 GB; sube 100,0 MB hasta ahora.',
    );
    // De la nota, la memoria y el disco solo van con su tendencia, no también en las cifras.
    expect(html.split('21,0 GB usados de 75,0 GB')).toHaveLength(2);
    expect(html.indexOf('Memoria y disco del VPS')).toBeLessThan(html.indexOf('Nota escrita'));
    // El gráfico de la velocidad, con su alternativa como nombre.
    expect(html).toContain(
      'role="img" aria-label="Candidatas evaluadas en cada hora, del 22 nov 2026, 12:00:00 UTC al 24 nov 2026, 12:00:00 UTC: 2 muestras, la primera de 50000 candidatas, el 24 nov 2026, 10:00:00 UTC, y la última de 52000 candidatas, el 24 nov 2026, 11:00:00 UTC, entre 50000 candidatas y 52000 candidatas. Sin cortes entre muestras."',
    );
    expect(html).toContain('22 nov 12:00');
    // El eje, con los decimales de su tope: 52 000 y un 10 %, sin decimales, también en el cero.
    expect(html).toContain('style="top:100.00%">0</span>');
    expect(html).toContain('>14300</span>');
    expect(html).toContain('<th scope="col">En tramos verificados</th>');
    // Los datos, por secuencia, con lo que los corta.
    expect(html).toContain('Datos que puede usar el motor');
    expect(html).toContain('Historia de R_100 <code>lotes_historia_r_100</code>');
    expect(html).toContain('1 dataset de 4 queda fuera de los tramos verificados');
    expect(html).toContain('Velas de cada día de los siete mercados');
    expect(html).toContain('Todavía no tiene datasets publicados.');
    expect(html).toContain('van en las mismas secuencias');
    expect(html).toContain('Leído de la base el 24 nov 2026, 13:00:00 UTC');
    expect(html).not.toMatch(NO_CONTROLS);
    // Sin los datos, lo dice; con el estado de cada hora, los datos sí y el VPS con su tendencia, no.
    expect(renderEngine(ready(NOTE_FRESH))).toContain('La API no entregó estos datos');
    const status = renderEngine(ready(ENGINE));
    expect(status).toContain('Datos que puede usar el motor');
    expect(status).not.toContain('Memoria y disco del VPS');
    expect(status).not.toContain('role="img"');
  });

  it('un commit rechazado: en la frase con la nota (regla 3) y en su aviso con el estado de cada hora', () => {
    const rejected = {
      checked_at_utc: '2026-11-24T11:45:00.000Z',
      commit: null,
      result: 'rejected',
      code: 'not_merged_by_owner',
    };
    const status = renderEngine(
      ready(
        edit(ENGINE, (copy) => {
          ((copy.latest as Json).status as Json).last_update = rejected;
        }) as LaboratoryEngine,
      ),
    );
    expect(status).toContain('En marcha');
    expect(status).toContain('El motor no se actualiza solo');
    expect(status).toContain(
      'Rechazó un commit: el commit no lo fusionó el propietario (not_merged_by_owner), 24 nov 2026, 11:45:00 UTC',
    );
    const note = renderEngine(
      ready(
        edit(NOTE_FRESH, (copy) => {
          ((copy.latest as Json).note as Json).last_update = rejected;
        }) as LaboratoryEngine,
      ),
    );
    expect(note).toContain('El actualizador está detenido');
    expect(note).toContain('volver a correr preparar.sh con el commit que revises con el agente');
    expect(note).not.toContain('El motor no se actualiza solo');
  });

  it('una actualización que falla conserva la última lectura buena y lo dice', () => {
    const html = renderEngine(ready(NOTE_FRESH, { code: 'network' }));
    expect(html).toContain('No se pudo actualizar');
    expect(html).toContain('Lo que se ve es la última lectura buena');
    expect(html).toContain('Camino de la búsqueda');
  });

  it('el estado de cada hora sin noticias: dice desde cuándo y el diagnóstico', () => {
    const html = renderEngine(ready({ ...ENGINE, read_at_utc: '2026-11-24T14:00:00.001Z' }));
    expect(html).toContain('Sin noticias desde el 24 nov 2026, 12:00:00 UTC');
    expect(html).toContain('El agente puede pedirte el diagnóstico del VPS');
    expect(html).not.toContain('En marcha');
  });

  const renderSearches = (state: SearchesState, selectedId: string | null = null) =>
    renderToStaticMarkup(<BusquedasView state={state} selectedId={selectedId} />);
  const renderSearch = (state: SearchState) => renderToStaticMarkup(<BusquedaView state={state} />);

  it('las búsquedas: cargando, vacía, error, la lista con la elegida y cortada', () => {
    expect(renderSearches({ kind: 'loading' })).toContain('Cargando las búsquedas…');
    const empty = renderSearches({
      kind: 'ready',
      data: { searches: [], truncated: false },
      readAtUtc: READ_AT,
    });
    expect(empty).toContain('Todavía no hay búsquedas');
    expect(empty).not.toContain('<table');
    expect(
      renderSearches({ kind: 'error', message: 'Tu sesión no es válida.', unauthenticated: true }),
    ).toContain('href="/acceso"');
    const html = renderSearches({ kind: 'ready', data: SEARCHES, readAtUtc: READ_AT }, SEARCH_ID);
    expect(html).toContain(
      'Leído el 24 nov 2026, 13:00:00 UTC; se vuelve a pedir cuando cambia la búsqueda en curso del motor.',
    );
    expect(html).toContain('Oro (frxXAUUSD) · ticks de buoh');
    expect(html).toContain('R_100 · ticks de buoh');
    expect(html).toContain('Terminó con 1 finalista medida en validación.');
    expect(html).toContain('Sin resumen todavía: en curso o sin terminar.');
    // Sin el identificador, que está en su detalle, en la ventana flotante (ADR-0032 §5).
    expect(html).not.toContain('Identificador');
    expect(html).not.toContain(`${SEARCH_ID.slice(0, 19)}…`);
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html.match(/aria-current="true"/gu)).toHaveLength(1);
    expect(html).not.toContain('aria-pressed');
    expect(html).not.toContain('hay otras más viejas');
    expect(html).not.toMatch(NO_CONTROLS);
    expect(
      renderSearches({ kind: 'ready', data: { ...SEARCHES, truncated: true }, readAtUtc: READ_AT }),
    ).toContain('Se muestran las 100 más recientes: hay otras más viejas.');
  });

  it('la búsqueda elegida: su especificación en palabras, sus controles y su resumen', () => {
    expect(renderSearch({ kind: 'none' })).toContain('Elige una búsqueda de la lista');
    expect(renderSearch({ kind: 'loading', searchId: SEARCH_ID })).toContain(
      'Cargando la búsqueda…',
    );
    expect(
      renderSearch({ kind: 'error', searchId: SEARCH_ID, message: 'x', unauthenticated: false }),
    ).toContain('No se pudo cargar la búsqueda');
    const html = renderSearch({ kind: 'ready', data: SEARCH, readAtUtc: READ_AT });
    expect(html).toContain(
      'Leído el 24 nov 2026, 13:00:00 UTC; este detalle no se actualiza solo.',
    );
    expect(html).toContain(SEARCH_ID);
    expect(html).toContain('Lo que puede probar');
    expect(html).toContain('×50, ×100 y ×500; stop loss de 1 USD a 9,50 USD');
    // El resumen: cada serie, con sus controles; los filtros; las finalistas y su aviso.
    expect(html).toContain('Control: serie barajada (Oro (frxXAUUSD))');
    expect(html).toContain('50002: 50000 al azar, 2 evolutivas y 0 de Optuna');
    expect(html).toContain('Sharpe deflactado: 1; Muestra mínima: 2');
    expect(html).toContain('No aprobó ninguna');
    expect(html).toContain('50003 filas en permanente/');
    expect(html).toContain('Una finalista no es una estrategia aprobada ni una promesa');
    expect(html).not.toMatch(NO_CONTROLS);
    const unsummarized = renderSearch({
      kind: 'ready',
      data: { ...SEARCH, summary: null },
      readAtUtc: READ_AT,
    });
    expect(unsummarized).toContain('Todavía no tiene resumen');
  });

  const renderReports = (state: ReportsState) =>
    renderToStaticMarkup(<InformesView state={state} />);
  const renderReport = (state: ReportState) => renderToStaticMarkup(<InformeView state={state} />);

  it('los informes: cargando, vacía, demasiados objetos y la lista', () => {
    expect(renderReports({ kind: 'loading' })).toContain('Cargando los informes…');
    expect(
      renderReports({
        kind: 'ready',
        data: { reports: [], truncated: false, too_many_objects: false },
        readAtUtc: READ_AT,
      }),
    ).toContain('el motor escribe uno cada lunes a las 00:00 UTC');
    expect(
      renderReports({
        kind: 'ready',
        data: { reports: [], truncated: false, too_many_objects: true },
        readAtUtc: READ_AT,
      }),
    ).toContain('Demasiados informes guardados');
    const html = renderReports({ kind: 'ready', data: REPORTS, readAtUtc: READ_AT });
    expect(html).toContain(
      'Leído el 24 nov 2026, 13:00:00 UTC; se vuelve a pedir cuando cambia la búsqueda en curso del motor.',
    );
    expect(html).toContain('30 nov 2026, 00:00:02 UTC');
    expect(html).toContain('5b4a8a479708…');
    expect(html).toContain('Ver informe');
    expect(html).not.toMatch(NO_CONTROLS);
  });

  it('el informe elegido, entero, con lo que no encontró; uno que no vale y los controles que fallan', () => {
    expect(renderReport({ kind: 'none' })).toContain('Elige un informe de la lista');
    const html = renderReport({ kind: 'ready', data: REPORT, readAtUtc: READ_AT });
    expect(html).toContain('Semana del 23 nov 2026, 00:00:00 UTC al 30 nov 2026, 00:00:00 UTC');
    expect(html).toContain('51002');
    expect(html).toContain('de los últimos 2 de la versión 1.0.0, 0 aprobaron alguna candidata');
    expect(html).toContain('En curso');
    expect(html).toContain('Control: R_100: No aprobó ninguna');
    expect(html).toContain('Control: serie barajada: Sin calcular');
    expect(html).toContain(
      'sha256:8888888888888888888888888888888888888888888888888888888888888888',
    );
    expect(html).toContain('Sin ninguna finalista: EUR/USD (frxEURUSD) con velas de Deriv.');
    expect(html).toContain('Entre mercados');
    expect(html).toContain('Plata (frxXAGUSD)');
    expect(html).toContain('−0,000120');
    expect(html).toContain('no son evidencia ni una señal');
    expect(html).not.toContain('Los controles fallan');
    expect(html).toContain('fallan si lo hacen 4 o más de los últimos 20, o de los que haya');
    expect(html).toContain('Lo que encuentre ahí no se congela');
    expect(html).not.toMatch(NO_CONTROLS);
    const failing = renderReport({
      kind: 'ready',
      data: edit(REPORT, (copy) => {
        ((copy.report as Json).controls as Json).failing = true;
      }) as LaboratoryReport,
      readAtUtc: READ_AT,
    });
    expect(failing).toContain('Los controles fallan');
    expect(failing).toContain('0 de sus últimos 2 controles aprobaron alguna candidata');
    // Un control que aprueba alguna es una mala señal, no un control que falla (ADR-0025 §4).
    const approved = renderReport({
      kind: 'ready',
      data: edit(REPORT, (copy) => {
        (((copy.report as Json).searches as Json[])[0]?.controls as Json[])[0] = {
          role: 'shuffled',
          result: 'approved',
        };
      }) as LaboratoryReport,
      readAtUtc: READ_AT,
    });
    expect(approved).toContain('Control: serie barajada: Aprobó alguna sobre datos sin patrón');
    expect(approved).not.toContain('Los controles fallan');
    const quiet = renderReport({
      kind: 'ready',
      data: edit(REPORT, (copy) => {
        const report = copy.report as Json;
        report.searches = [];
        report.not_found = [];
      }) as LaboratoryReport,
      readAtUtc: READ_AT,
    });
    expect(quiet).toContain('Ninguna: el motor no corrió ninguna búsqueda esa semana.');
    expect(quiet).toContain('Nada que contar: no hubo búsquedas.');
    const running = renderReport({
      kind: 'ready',
      data: edit(REPORT, (copy) => {
        const report = copy.report as Json;
        report.searches = (report.searches as Json[]).filter((item) => item.status === 'running');
        report.not_found = [];
      }) as LaboratoryReport,
      readAtUtc: READ_AT,
    });
    expect(running).toContain('Nada que contar todavía: ninguna búsqueda terminó esa semana.');
    const invalid = renderReport({
      kind: 'ready',
      data: { object_sha256: REPORT_SHA256, report: null },
      readAtUtc: READ_AT,
    });
    expect(invalid).toContain('Este informe no es válido');
  });

  it('el Laboratorio pide sus búsquedas y sus informes al abrirse, sin el panel del motor ni el glosario y sin controles (ADR-0032 §5 y §6)', () => {
    const html = renderToStaticMarkup(<LaboratorioReal />);
    expect(html).not.toContain('Motor de investigación</h2>');
    expect(html).not.toContain('Cargando el estado del motor…');
    expect(html).not.toContain('Una línea para cada uno, en palabras sencillas');
    // Cada tarjeta, con su «?» a la tabla de su tema en el glosario.
    for (const topic of ['busquedas', 'controles', 'estrategias', 'filtros']) {
      expect(html, topic).toContain(`href="/laboratorio/glosario#glosario-${topic}"`);
    }
    expect(html).toContain('Cargando las búsquedas…');
    expect(html).toContain('Cargando los informes…');
    expect(html).toContain('Cargando las versiones de estrategia…');
    // Las tarjetas de detalle solo aparecen con elementos en su lista.
    expect(html).not.toContain('Especificación y resumen');
    expect(html).not.toContain('Informe de la semana');
    expect(html).not.toMatch(/<button|<input|<form/u);
  });

  it('la sección Motor muestra la tarjeta del motor, con su «?», sin controles (ADR-0032 §4)', () => {
    const html = renderToStaticMarkup(<MotorReal />);
    expect(html).toContain('Motor de investigación</h2>');
    expect(html).toContain('Cargando el estado del motor…');
    expect(html).toContain('href="/laboratorio/glosario#glosario-motor"');
    expect(html).not.toContain('Cargando las búsquedas…');
    expect(html).not.toMatch(/<button|<input|<form/u);
    expect(html).not.toContain('Datos ficticios');
  });

  it('la sección Motor del escritorio dice dónde se ve el motor, sin datos (ADR-0032 §4)', () => {
    const html = renderToStaticMarkup(<MotorDesktop />);
    expect(html).toContain('El motor solo se ve en la web servida por la API');
    expect(html).toContain('href="/laboratorio/glosario"');
    expect(html).not.toContain('Cargando el estado del motor…');
    expect(html).not.toMatch(/<button|<input|<form/u);
  });
});

describe('las lecturas del Laboratorio sobre el motor, sin el token CSRF', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubFetch(status: number, body: unknown) {
    const requests: { readonly path: string; readonly init: RequestInit | undefined }[] = [];
    vi.stubGlobal('fetch', (path: string, init?: RequestInit) => {
      requests.push({ path, init });
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        }),
      );
    });
    return requests;
  }

  const plainGet = (init: RequestInit | undefined) => {
    expect(init?.method).toBe('GET');
    expect(init?.credentials).toBe('same-origin');
    expect(JSON.stringify(init?.headers ?? {})).not.toMatch(/csrf/iu);
    expect(init?.body).toBeUndefined();
  };

  it('las tres listas: GET al mismo origen, sin cuerpo ni token; sin la forma del contrato, «unexpected»', async () => {
    const calls: [() => Promise<unknown>, string, unknown][] = [
      [() => api.laboratoryEngine(), '/api/v1/laboratorio/motor', ENGINE],
      [() => api.laboratorySearches(), '/api/v1/laboratorio/busquedas', SEARCHES],
      [() => api.laboratoryReports(), '/api/v1/laboratorio/informes', REPORTS],
    ];
    for (const [call, path, body] of calls) {
      const requests = stubFetch(200, body);
      await expect(call()).resolves.toEqual(body);
      expect(requests[0]?.path).toBe(path);
      plainGet(requests[0]?.init);
      stubFetch(200, { ...(body as Json), extra: true });
      await expect(call()).rejects.toMatchObject({ failure: { code: 'unexpected' } });
    }
    stubFetch(503, {
      error: { code: 'storage_unavailable', request_id: '7c2a4f9e-1f5b-4c3d-9a8e-2b6d0f1e3a5c' },
    });
    await expect(api.laboratoryEngine()).rejects.toMatchObject({
      failure: { code: 'storage_unavailable' },
    });
  });

  it('una búsqueda y un informe: por su identidad; otro que el pedido es «unexpected», y un 404 llega con su código', async () => {
    let requests = stubFetch(200, SEARCH);
    await expect(api.laboratorySearch(SEARCH_ID)).resolves.toEqual(SEARCH);
    expect(requests[0]?.path).toBe(
      `/api/v1/laboratorio/busquedas/${encodeURIComponent(SEARCH_ID)}`,
    );
    plainGet(requests[0]?.init);
    stubFetch(200, SEARCH);
    await expect(api.laboratorySearch(OTHER_ID)).rejects.toMatchObject({
      failure: { code: 'unexpected' },
    });
    requests = stubFetch(200, REPORT);
    await expect(api.laboratoryReport(REPORT_SHA256)).resolves.toEqual(REPORT);
    expect(requests[0]?.path).toBe(`/api/v1/laboratorio/informes/${REPORT_SHA256}`);
    plainGet(requests[0]?.init);
    stubFetch(200, REPORT);
    await expect(api.laboratoryReport('6'.repeat(64))).rejects.toMatchObject({
      failure: { code: 'unexpected' },
    });
    stubFetch(404, {
      error: { code: 'not_found', request_id: '7c2a4f9e-1f5b-4c3d-9a8e-2b6d0f1e3a5c' },
    });
    await expect(api.laboratoryReport(REPORT_SHA256)).rejects.toMatchObject({
      failure: { code: 'not_found' },
    });
  });
});
