import { readFileSync } from 'node:fs';

import {
  BACKTEST_RESULT_MAX_BYTES,
  backtestResultSchema,
  backtestSpecSchema,
  canonicalJson,
  deriveBacktestId,
  deriveBacktestResultLogicalSha256,
  RESEARCH_DOCUMENT_MAX_BYTES,
  sha256Hex,
  type BacktestResult,
  type BacktestSpec,
  type ResearchBacktest,
  type ResearchSearch,
  type ResearchSearchSpec,
  type ResearchSearchSummary,
} from '@buoh/contracts';
import { ObjectReadError } from '@buoh/market-data-worker/lectura';
import { describe, expect, it } from 'vitest';

import { StorageUnavailableError } from '../src/errors.js';
import {
  checkResearchBacktest,
  confirmationScope,
  ResearchBacktestRejectedError,
  searchScope,
} from '../src/research/backtests.js';
import type { ResearchObjects } from '../src/research/summaries.js';
import { confirmationFixture } from './confirmation-fixture.js';
import { useDeterminismGuards } from './support.js';

// La repetición de una finalista (ADR-0024 §10; PR 5a de su §12) con un almacenamiento en memoria:
// su BacktestSpec y su resultado en permanente/, con su techo, su nombre y su contrato; la finalista,
// la serie, la ventana, la variante y la paridad; y la cabecera de cada parte. Contra PostgreSQL y el
// S3 local, en integration/research.test.ts.
useDeterminismGuards();

const fixture = (name: string): unknown =>
  JSON.parse(
    readFileSync(
      new URL(`../../../packages/contracts/test/fixtures/${name}.json`, import.meta.url),
      'utf8',
    ),
  );

const RESEARCH = fixture('research-contracts') as {
  spec: ResearchSearchSpec;
  dataset_set: ResearchSearch['dataset_set'];
  summary: ResearchSearchSummary;
};
const BACKTEST = fixture('backtest-contracts') as {
  spec: BacktestSpec;
  result: BacktestResult;
  failed: BacktestResult;
};

// Solo lo que lee la comprobación: la especificación y el conjunto de datasets.
const SEARCH = { spec: RESEARCH.spec, dataset_set: RESEARCH.dataset_set } as ResearchSearch;
const SUMMARY = RESEARCH.summary;
const FINALIST = SUMMARY.finalists[0]?.strategy_version_id ?? '';
const sequence = (name: string) =>
  RESEARCH.dataset_set.series.find((item) => item.sequence === name);
const GOLD = sequence('frxXAUUSD');
const QUOTES = sequence('lotes_cotizaciones');

/** Un backtest de la finalista en el entrenamiento, con los supuestos de la búsqueda. */
const SPEC: BacktestSpec = backtestSpecSchema.parse({
  ...BACKTEST.spec,
  strategy_version_id: FINALIST,
  series: [GOLD, QUOTES],
  indicators_from_utc: '2025-12-01T00:00:00.000Z',
  window_from_utc: '2025-12-08T00:00:00.000Z',
  window_to_utc: '2026-08-03T00:00:00.000Z',
});

const encode = (text: string) => new TextEncoder().encode(text);

/** Un almacenamiento en memoria que anota cada lectura: bytes por clave y tamaños de las partes. */
function memoryObjects() {
  const bytes = new Map<string, Uint8Array>();
  const sizes = new Map<string, number>();
  const reads: string[] = [];
  const objects: ResearchObjects = {
    get: (key, maxBytes) => {
      reads.push(`get ${key} ${String(maxBytes)}`);
      const value = bytes.get(key);
      if (value === undefined) {
        return Promise.reject(new ObjectReadError('not_found', key));
      }
      return value.byteLength > maxBytes
        ? Promise.reject(new ObjectReadError('too_large', key))
        : Promise.resolve(value);
    },
    head: (key) => {
      reads.push(`head ${key}`);
      return Promise.resolve(sizes.get(key) ?? bytes.get(key)?.byteLength ?? null);
    },
  };
  return { bytes, sizes, reads, objects };
}

/**
 * Un backtest guardado en `permanente/`: su `BacktestSpec` y su resultado en JCS, cada uno nombrado
 * por su SHA-256, y las partes del resultado con su tamaño. `result` cambia el resultado antes de
 * guardarlo; sin él, es el completo del ejemplo, de este backtest.
 */
function stored(
  spec: BacktestSpec = SPEC,
  options: {
    readonly result?: (backtestId: string) => BacktestResult;
    readonly parity?: ResearchBacktest['parity'];
  } = {},
) {
  const store = memoryObjects();
  const backtestId = deriveBacktestId(spec);
  const specText = canonicalJson(spec);
  store.bytes.set(`permanente/${sha256Hex(specText)}`, encode(specText));
  const result = backtestResultSchema.parse(
    options.result?.(backtestId) ?? { ...BACKTEST.result, backtest_id: backtestId },
  );
  const resultText = canonicalJson(result);
  const resultSha256 = sha256Hex(resultText);
  store.bytes.set(`permanente/${resultSha256}`, encode(resultText));
  for (const part of result.parts) {
    store.sizes.set(`permanente/${part.object_sha256}`, part.object_bytes);
  }
  const body: ResearchBacktest = {
    search_id: SUMMARY.search_id,
    backtest_id: backtestId,
    result_sha256: resultSha256,
    parity: options.parity ?? 'match',
  };
  return { ...store, body, result, specText };
}

/** El motivo de un rechazo, el nombre de otro error, o «aceptado». */
async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => 'aceptado',
    (error: unknown) =>
      error instanceof ResearchBacktestRejectedError ? error.reason : (error as Error).name,
  );
}

const check = (store: ReturnType<typeof stored>, body = store.body) =>
  checkResearchBacktest(body, searchScope(SEARCH, SUMMARY), store.objects);

const validation = (changes: Partial<BacktestSpec> = {}): BacktestSpec =>
  backtestSpecSchema.parse({
    ...SPEC,
    window_from_utc: '2026-08-03T00:00:00.000Z',
    window_to_utc: '2026-11-23T00:00:00.000Z',
    ...changes,
  });

describe('la repetición de una finalista en permanente/ (ADR-0024 §10)', () => {
  it('lee su BacktestSpec y su resultado con su techo de 1 MiB, y solo la cabecera de cada parte', async () => {
    const store = stored();
    await expect(check(store)).resolves.toEqual({
      strategyVersionId: FINALIST,
      window: 'train',
      variant: null,
      status: 'completed',
      errorCode: null,
      resultLogicalSha256: deriveBacktestResultLogicalSha256(store.result),
    });
    expect(store.reads).toEqual([
      `get permanente/${store.body.backtest_id.slice(7)} ${String(RESEARCH_DOCUMENT_MAX_BYTES)}`,
      `get permanente/${store.body.result_sha256} ${String(BACKTEST_RESULT_MAX_BYTES)}`,
      ...store.result.parts.map((part) => `head permanente/${part.object_sha256}`),
    ]);
  });

  it('da la ventana y la variante de sus supuestos; una variante solo en la validación (§6)', async () => {
    const cases = [
      [{ latency_ms: 1000, cost_scale: '1' }, null],
      [{ latency_ms: 1000, cost_scale: '1.5' }, 'cost_scale_1.5'],
      [{ latency_ms: 1000, cost_scale: '2' }, 'cost_scale_2'],
      [{ latency_ms: 0, cost_scale: '1' }, 'latency_0'],
      [{ latency_ms: 2000, cost_scale: '1' }, 'latency_2000'],
    ] as const;
    for (const [execution, variant] of cases) {
      const store = stored(validation({ execution }), {
        parity: variant === null ? 'mismatch' : 'not_compared',
      });
      await expect(check(store), String(variant)).resolves.toMatchObject({
        window: 'validation',
        variant,
      });
      if (variant !== null) {
        const train = stored(backtestSpecSchema.parse({ ...SPEC, execution }), {
          parity: 'not_compared',
        });
        expect(await rejection(check(train)), variant).toBe('execution_mismatch');
      }
    }
    for (const execution of [
      { latency_ms: 1500, cost_scale: '1' },
      { latency_ms: 0, cost_scale: '1.5' },
      { latency_ms: 2000, cost_scale: '2' },
    ] as const) {
      const store = stored(validation({ execution }), { parity: 'not_compared' });
      expect(await rejection(check(store)), JSON.stringify(execution)).toBe('execution_mismatch');
    }
  });

  it('con una búsqueda de 0 o de 2000 ms, esa variante es la validación sin variante, con su paridad', async () => {
    for (const latency of [0, 2000]) {
      const search = {
        ...SEARCH,
        spec: { ...SEARCH.spec, execution: { ...SEARCH.spec.execution, latency_ms: latency } },
      };
      const spec = validation({ execution: { latency_ms: latency, cost_scale: '1' } });
      const compared = stored(spec);
      await expect(
        checkResearchBacktest(compared.body, searchScope(search, SUMMARY), compared.objects),
        String(latency),
      ).resolves.toMatchObject({ window: 'validation', variant: null });
      const notCompared = stored(spec, { parity: 'not_compared' });
      expect(
        await rejection(
          checkResearchBacktest(
            notCompared.body,
            searchScope(search, SUMMARY),
            notCompared.objects,
          ),
        ),
        String(latency),
      ).toBe('parity_invalid');
      // La otra variante de latencia sigue siendo una variante.
      const other = stored(
        validation({ execution: { latency_ms: latency === 0 ? 2000 : 0, cost_scale: '1' } }),
        { parity: 'not_compared' },
      );
      await expect(
        checkResearchBacktest(other.body, searchScope(search, SUMMARY), other.objects),
        String(latency),
      ).resolves.toMatchObject({ variant: latency === 0 ? 'latency_2000' : 'latency_0' });
    }
  });

  it('su BacktestSpec está en permanente/, con el SHA-256 de su JCS como nombre y su contrato', async () => {
    const missing = stored();
    missing.bytes.delete(`permanente/${missing.body.backtest_id.slice(7)}`);
    expect(await rejection(check(missing))).toBe('spec_missing');

    const key = (store: ReturnType<typeof stored>) =>
      `permanente/${store.body.backtest_id.slice(7)}`;
    const notJcs = stored();
    const pretty = JSON.stringify(SPEC, null, 2);
    notJcs.bytes.set(`permanente/${sha256Hex(pretty)}`, encode(pretty));
    expect(
      await rejection(
        check(notJcs, { ...notJcs.body, backtest_id: `sha256:${sha256Hex(pretty)}` }),
      ),
    ).toBe('spec_invalid');
    const renamed = stored();
    renamed.bytes.set(key(renamed), encode(`${renamed.specText} `));
    expect(await rejection(check(renamed))).toBe('spec_invalid');
    // El JCS de otro BacktestSpec válido con el nombre de este: su SHA-256 no es su nombre.
    const swapped = stored();
    swapped.bytes.set(key(swapped), encode(canonicalJson(validation())));
    expect(await rejection(check(swapped))).toBe('spec_invalid');
    const large = stored();
    large.bytes.set(key(large), new Uint8Array(RESEARCH_DOCUMENT_MAX_BYTES + 1));
    expect(await rejection(check(large))).toBe('spec_invalid');
    // Un JCS con su nombre que no es un BacktestSpec: los indicadores después de la ventana.
    const text = canonicalJson({ ...SPEC, indicators_from_utc: '2026-08-04T00:00:00.000Z' });
    const invalid = stored();
    invalid.bytes.set(`permanente/${sha256Hex(text)}`, encode(text));
    expect(
      await rejection(
        check(invalid, { ...invalid.body, backtest_id: `sha256:${sha256Hex(text)}` }),
      ),
    ).toBe('spec_invalid');
  });

  it('es de una finalista del resumen, con datasets del conjunto en su orden', async () => {
    const other = stored(
      backtestSpecSchema.parse({ ...SPEC, strategy_version_id: `sha256:${'9'.repeat(64)}` }),
    );
    expect(await rejection(check(other))).toBe('not_a_finalist');
    const gold = GOLD?.dataset_ids ?? [];
    for (const series of [
      [{ sequence: 'frxXAUUSD', dataset_ids: [`sha256:${'0'.repeat(64)}`] }],
      [{ sequence: 'lotes_horarios', dataset_ids: QUOTES?.dataset_ids ?? [] }],
      [{ sequence: 'R_100', dataset_ids: gold }],
    ]) {
      const store = stored(backtestSpecSchema.parse({ ...SPEC, series }));
      expect(await rejection(check(store)), JSON.stringify(series)).toBe('series_mismatch');
    }
    // Una parte de los datasets de una secuencia, en su orden, sí.
    const ids = sequence('R_100')?.dataset_ids ?? [];
    expect(ids.length).toBeGreaterThan(1);
    const subset = stored(
      backtestSpecSchema.parse({
        ...SPEC,
        series: [{ sequence: 'R_100', dataset_ids: ids.slice(1) }],
      }),
    );
    expect(await rejection(check(subset))).toBe('aceptado');
    const reversed = stored(
      backtestSpecSchema.parse({
        ...SPEC,
        series: [{ sequence: 'R_100', dataset_ids: [...ids].reverse() }],
      }),
    );
    expect(await rejection(check(reversed))).toBe('series_mismatch');
  });

  it('su ventana está dentro de la de entrenamiento o de la de validación, y sus indicadores, dentro de la serie', async () => {
    for (const changes of [
      { window_from_utc: '2026-08-02T00:00:00.000Z', window_to_utc: '2026-08-04T00:00:00.000Z' },
      { window_to_utc: '2026-11-23T00:00:00.001Z', window_from_utc: '2026-08-03T00:00:00.000Z' },
      { indicators_from_utc: '2025-11-30T23:59:59.999Z' },
    ]) {
      const store = stored(backtestSpecSchema.parse({ ...SPEC, ...changes }));
      expect(await rejection(check(store)), JSON.stringify(changes)).toBe('window_mismatch');
    }
    const inside = stored(
      backtestSpecSchema.parse({
        ...SPEC,
        window_from_utc: '2026-01-01T00:00:00.000Z',
        window_to_utc: '2026-02-01T00:00:00.000Z',
      }),
    );
    await expect(check(inside)).resolves.toMatchObject({ window: 'train' });
  });

  it('su resultado está en permanente/, es su BacktestResult en JCS, de ese backtest y del VPS', async () => {
    const missing = stored();
    missing.bytes.delete(`permanente/${missing.body.result_sha256}`);
    expect(await rejection(check(missing))).toBe('result_missing');
    const renamed = stored();
    expect(
      await rejection(check(renamed, { ...renamed.body, result_sha256: 'a'.repeat(64) })),
    ).toBe('result_missing');
    const large = stored();
    large.bytes.set(
      `permanente/${large.body.result_sha256}`,
      new Uint8Array(BACKTEST_RESULT_MAX_BYTES + 1),
    );
    expect(await rejection(check(large))).toBe('result_invalid');
    const changed = stored();
    changed.bytes.set(`permanente/${changed.body.result_sha256}`, encode('{}'));
    expect(await rejection(check(changed))).toBe('result_invalid');
    const swapped = stored();
    swapped.bytes.set(
      `permanente/${swapped.body.result_sha256}`,
      encode(canonicalJson({ ...BACKTEST.failed, backtest_id: swapped.body.backtest_id })),
    );
    expect(await rejection(check(swapped))).toBe('result_invalid');
    const otherBacktest = stored(SPEC, {
      result: () => ({ ...BACKTEST.result, backtest_id: `sha256:${'7'.repeat(64)}` }),
    });
    expect(await rejection(check(otherBacktest))).toBe('result_mismatch');
    const replica = stored(SPEC, {
      result: (id) => ({
        ...BACKTEST.result,
        backtest_id: id,
        environment: { ...BACKTEST.result.environment, runner: 'api' },
      }),
    });
    expect(await rejection(check(replica))).toBe('result_mismatch');
  });

  it('la paridad se compara solo en uno terminado sin variante', async () => {
    expect(await rejection(check(stored(SPEC, { parity: 'not_compared' })))).toBe('parity_invalid');
    const failed = (id: string) => ({ ...BACKTEST.failed, backtest_id: id });
    for (const parity of ['match', 'mismatch'] as const) {
      expect(await rejection(check(stored(SPEC, { result: failed, parity }))), parity).toBe(
        'parity_invalid',
      );
      const variant = stored(validation({ execution: { latency_ms: 0, cost_scale: '1' } }), {
        parity,
      });
      expect(await rejection(check(variant)), parity).toBe('parity_invalid');
    }
    await expect(
      check(stored(SPEC, { result: failed, parity: 'not_compared' })),
    ).resolves.toMatchObject({ status: 'failed', errorCode: 'interrupted', variant: null });
  });

  it('cada parte está en permanente/, con el tamaño de su manifiesto', async () => {
    const missing = stored();
    const [first] = missing.result.parts;
    missing.sizes.delete(`permanente/${first?.object_sha256 ?? ''}`);
    expect(await rejection(check(missing))).toBe('part_missing');
    const resized = stored();
    resized.sizes.set(`permanente/${first?.object_sha256 ?? ''}`, (first?.object_bytes ?? 0) + 1);
    expect(await rejection(check(resized))).toBe('part_missing');
  });

  it('un fallo de R2 es StorageUnavailableError, con su motivo y sin su mensaje', async () => {
    for (const method of ['get', 'head'] as const) {
      const store = stored();
      const failing: ResearchObjects = {
        ...store.objects,
        [method]: () =>
          Promise.reject(Object.assign(new Error('https://endpoint/x'), { name: 'TimeoutError' })),
      };
      const error = await checkResearchBacktest(
        store.body,
        searchScope(SEARCH, SUMMARY),
        failing,
      ).then(
        () => null,
        (caught: unknown) => caught,
      );
      expect(error, method).toBeInstanceOf(StorageUnavailableError);
      expect((error as StorageUnavailableError).reason, method).toBe('TimeoutError');
    }
  });
});

describe('la repetición de la versión en ticks de una finalista, con su confirmación (ADR-0033 §4)', () => {
  const confirmed = confirmationFixture();
  /** El conjunto de datasets de la confirmación: un dataset por secuencia de su serie de ticks. */
  const set = {
    schema_version: '1.0.0' as const,
    series: [...confirmed.spec.series.sequences].sort().map((sequence, index) => ({
      sequence,
      dataset_ids: [`sha256:${(index + 1).toString(16).repeat(64)}`],
    })),
  };
  const scope = confirmationScope(confirmed.spec, set, confirmed.summary);
  const tickVersion = confirmed.summary.finalists[0]?.strategy_version_id ?? '';
  /** Un backtest de la versión en ticks en el entrenamiento, con la ejecución de la confirmación. */
  const tickSpec = (changes: Partial<BacktestSpec> = {}) =>
    backtestSpecSchema.parse({
      ...BACKTEST.spec,
      strategy_version_id: tickVersion,
      series: set.series,
      indicators_from_utc: confirmed.spec.period.from_utc,
      window_from_utc: confirmed.spec.windows.train.from_utc,
      window_to_utc: confirmed.spec.windows.train.to_utc,
      execution: { ...BACKTEST.spec.execution, latency_ms: confirmed.spec.execution.latency_ms },
      ...changes,
    });
  const confirmationCheck = (spec: BacktestSpec, target = scope) => {
    const store = stored(spec);
    return rejection(
      checkResearchBacktest(
        { ...store.body, search_id: confirmed.searchId, confirmation_id: confirmed.confirmationId },
        target,
        store.objects,
      ),
    );
  };

  it('acepta la versión en ticks de una fila del resumen, con la serie y las ventanas de la confirmación', async () => {
    const store = stored(tickSpec());
    const checked = await checkResearchBacktest(store.body, scope, store.objects);
    expect(checked).toMatchObject({
      strategyVersionId: tickVersion,
      window: 'train',
      variant: null,
      status: 'completed',
    });
    const validation = tickSpec({
      window_from_utc: confirmed.spec.windows.validation.from_utc,
      window_to_utc: confirmed.spec.windows.validation.to_utc,
      execution: { ...BACKTEST.spec.execution, latency_ms: 2000 },
    });
    const variant = stored(validation, { parity: 'not_compared' });
    await expect(
      checkResearchBacktest(variant.body, scope, variant.objects),
    ).resolves.toMatchObject({ window: 'validation' });
  });

  it('rechaza la finalista en velas con la confirmación, y la versión en ticks con la búsqueda', async () => {
    const candle = confirmed.searchSummary.finalists[0]?.strategy_version_id ?? '';
    expect(await confirmationCheck(tickSpec({ strategy_version_id: candle }))).toBe(
      'not_a_finalist',
    );
    const searchOnly = searchScope(
      { spec: confirmed.search, dataset_set: set } as ResearchSearch,
      confirmed.searchSummary,
    );
    expect(await confirmationCheck(tickSpec(), searchOnly)).toBe('not_a_finalist');
  });

  it('rechaza una serie, una ventana o una ejecución que no son las de la confirmación', async () => {
    const rest = set.series.slice(1);
    const other = { sequence: 'lotes_velas', dataset_ids: [`sha256:${'e'.repeat(64)}`] };
    expect(
      await confirmationCheck(
        tickSpec({ series: [...rest, other].sort((a, b) => (a.sequence < b.sequence ? -1 : 1)) }),
      ),
    ).toBe('series_mismatch');
    expect(
      await confirmationCheck(tickSpec({ indicators_from_utc: '2025-12-25T00:00:00.000Z' })),
    ).toBe('window_mismatch');
    expect(
      await confirmationCheck(
        tickSpec({
          window_from_utc: confirmed.spec.windows.train.from_utc,
          window_to_utc: confirmed.spec.windows.validation.to_utc,
        }),
      ),
    ).toBe('window_mismatch');
    expect(
      await confirmationCheck(
        tickSpec({
          execution: {
            ...BACKTEST.spec.execution,
            latency_ms: confirmed.spec.execution.latency_ms + 1,
          },
        }),
      ),
    ).toBe('execution_mismatch');
  });
});
