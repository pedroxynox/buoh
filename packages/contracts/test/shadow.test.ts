import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import { Ajv2020 } from 'ajv/dist/2020.js';
import type { FormatsPlugin } from 'ajv-formats';
import { describe, expect, it } from 'vitest';

import {
  BACKTEST_CLOSE_CAUSES,
  BACKTEST_OMIT_CAUSES,
  BACKTEST_STOP_CAUSES,
  SHADOW_CLOSE_CAUSES,
  SHADOW_OMIT_CAUSES,
  SHADOW_STOP_CAUSES,
  deriveShadowRowSha256,
  deriveSignalEventId,
  shadowDecisionSchema,
  shadowEngineStatusSchema,
  shadowInputSchema,
  shadowPositionSchema,
  signalEventSchema,
  type ShadowChainRow,
  type SignalEvent,
} from '../src/index.js';
import { backtestPositionStructuralSchema } from '../src/backtest.js';
import { shadowPositionStructuralSchema } from '../src/shadow.js';

// Los contratos del motor `shadow` (ADR-0026 §3 y §6; contratos de dominio, «Motor `shadow`»). La
// cadena de la fixture la armó un script de Python fuera de packages/contracts, con los hashes de
// cada fila calculados con `hashlib` y `json.dumps` con las claves en orden y sin espacios, que
// para estas filas (texto ASCII y enteros) es su JCS.

const require = createRequire(import.meta.url);
const addFormats = require('ajv-formats') as FormatsPlugin;

type Json = Record<string, unknown>;

const fixture = JSON.parse(
  readFileSync(new URL('./fixtures/shadow-contracts.json', import.meta.url), 'utf8'),
) as { chain: Json[]; signals: Json[]; status: Json };

/** Los hashes de la fixture, copiados de la salida del script de Python. */
const PYTHON_ROW_SHA256 = [
  'e9f38daf88472972a36fe9706e887083246e2850d573a17baa7c4074c3350524',
  'c088f96d65c03efc099b1775fc1578825669d1784226f27587e44de769b6deb9',
  'c182c42a84ec30a40144df97ef5265017385b7097eb3f4b58c0bff7d7532117c',
  'a39b4b8cc612e96a3c4b3d468a2f12ad28ffc1be1c6de4ae8658763c97ac460c',
  '1b7127f3483c1f7aba256b58e6b6a633c1c69616e3304d33da2f32a0f4c41648',
  '93063be3478e48d870be37362863c8dfb0d3d9b7f963c8f5dcf45bdcb78b13e8',
] as const;

/** Las identidades de las dos señales de la fixture, también de Python. */
const PYTHON_SIGNAL_IDS = [
  'sha256:4719c64674d2a5d5f18af3284744befe3ef34d2b8c57e0b677a668381da78d67',
  'sha256:2b7110e57422b97cbc562d650ca96cb136e9a7acc0e8764bd51c42d71531de34',
] as const;

const clone = <T>(value: T): T => structuredClone(value);

function row(index: number): Json {
  const found = fixture.chain[index];
  if (found === undefined) throw new TypeError(`Falta la fila ${String(index)}.`);
  return clone(found);
}

function signal(index: number): Json {
  const found = fixture.signals[index];
  if (found === undefined) throw new TypeError(`Falta la señal ${String(index)}.`);
  return clone(found);
}

/** Vuelve a calcular el hash de una fila cambiada, para que solo falle la regla que se prueba. */
function rehash(value: Json): Json {
  return { ...value, row_sha256: deriveShadowRowSha256(value as unknown as ShadowChainRow) };
}

const ACTIVATION = 0;
const BATCH = 1;
const ENTRY = 2;
const TIME = 3;
const STOP = 4;
const OMISSION = 5;

/** Una entrada de la cadena de la fixture convertida en otra, en la posición de la fila de tiempo. */
function inputAt(fields: Json): Json {
  const base = row(TIME);
  delete base['deadlines'];
  return rehash({ ...base, ...fields });
}

const API = {
  lifecycle_event_id: '01947a00-0000-7000-8000-000000000003',
  api_recorded_at_utc: '2027-01-20T00:00:06.000Z',
};

/** Vuelve a calcular la identidad de una señal cambiada, como `rehash` con las filas. */
function resign(value: Json): Json {
  return { ...value, signal_id: deriveSignalEventId(value as unknown as SignalEvent) };
}

const paths = (result: { success: boolean; error?: { issues: { path: PropertyKey[] }[] } }) =>
  result.success ? [] : (result.error?.issues ?? []).map((issue) => issue.path.join('.'));

/**
 * La posición del `entrar` de la fila 2 de la fixture, con su señal emitida, liquidada por su take
 * profit en la fila 7. Ningún precio es de Deriv.
 */
function position(): Json {
  const entry = row(ENTRY);
  const place = (observation: string, time: string) => ({
    log_number: 7,
    observation_id: `01947a00-0000-7000-8000-0000000000${observation}`,
    sequence: 'R_100',
    source_time_utc: time,
  });
  return {
    close_decision_number: 7,
    close_row_sha256: 'd'.repeat(64),
    contract: entry['contract'],
    costs: {
      applied: '0.36',
      basis: 'quote',
      kind: 'commission',
      quote: {
        log_number: 3,
        observation_id: '01947a00-0000-7000-8000-000000000020',
        received_at_utc: '2027-01-19T23:30:00.000Z',
        sequence: 'lotes_cotizaciones',
      },
      quoted: '0.36',
    },
    entry: { place: place('11', '2027-01-20T00:00:01.400Z'), price: '1234.56' },
    entry_decision_number: entry['chain_number'],
    entry_row_sha256: entry['row_sha256'],
    estimated: false,
    exit: { cause: 'take_profit', place: place('12', '2027-01-20T00:05:00.000Z'), price: null },
    liquidated_at_window_close: false,
    offer_basis: 'offer',
    position_number: 0,
    purchase_utc: entry['purchase_utc'],
    result_cents: 714,
    schema_version: '1.0.0',
    signal_id: signal(0)['signal_id'],
    stake: '10',
    stale_quote: false,
    strategy_version_id: entry['strategy_version_id'],
    won: null,
  };
}

describe('la cadena de una versión', () => {
  it('acepta las filas de la fixture, con los hashes que calculó Python, enlazadas', () => {
    fixture.chain.forEach((value, index) => {
      const schema = 'input' in value ? shadowInputSchema : shadowDecisionSchema;
      expect(paths(schema.safeParse(value)), String(index)).toEqual([]);
      expect(value['row_sha256']).toBe(PYTHON_ROW_SHA256[index]);
      expect(deriveShadowRowSha256(value as unknown as ShadowChainRow)).toBe(
        PYTHON_ROW_SHA256[index],
      );
      expect(value['chain_number']).toBe(index);
      expect(value['previous_row_sha256']).toBe(index === 0 ? null : PYTHON_ROW_SHA256[index - 1]);
    });
  });

  it('deja processed_at_utc fuera del hash, y no el instante', () => {
    const value = row(ENTRY) as unknown as ShadowChainRow;
    const later = { ...value, processed_at_utc: '2027-01-20T00:00:09.000Z' } as ShadowChainRow;
    expect(deriveShadowRowSha256(later)).toBe(PYTHON_ROW_SHA256[ENTRY]);
    const moved = { ...value, instant_utc: '2027-01-20T00:00:01.201Z' } as ShadowChainRow;
    expect(deriveShadowRowSha256(moved)).not.toBe(PYTHON_ROW_SHA256[ENTRY]);
  });

  it('rechaza una fila con otro hash, o sin la anterior salvo la primera', () => {
    expect(
      paths(shadowDecisionSchema.safeParse({ ...row(ENTRY), row_sha256: 'f'.repeat(64) })),
    ).toEqual(['row_sha256']);
    expect(
      paths(shadowDecisionSchema.safeParse(rehash({ ...row(ENTRY), previous_row_sha256: null }))),
    ).toEqual(['previous_row_sha256']);
    expect(
      paths(
        shadowInputSchema.safeParse(
          rehash({ ...row(ACTIVATION), previous_row_sha256: 'a'.repeat(64) }),
        ),
      ),
    ).toEqual(['previous_row_sha256']);
  });

  it('empieza con la activación, y solo con ella', () => {
    const late = rehash({
      ...row(ACTIVATION),
      chain_number: 3,
      previous_row_sha256: 'a'.repeat(64),
    });
    expect(paths(shadowInputSchema.safeParse(late))).toEqual(['chain_number']);
    const first = rehash({ ...row(TIME), chain_number: 0, previous_row_sha256: null });
    expect(paths(shadowInputSchema.safeParse(first))).toEqual(['chain_number']);
    const decision = rehash({ ...row(STOP), chain_number: 0, previous_row_sha256: null });
    expect(paths(shadowDecisionSchema.safeParse(decision))).toEqual(['chain_number']);
  });
});

describe('ShadowInput', () => {
  it('acepta cada entrada del motor', () => {
    const cases: Json[] = [
      inputAt({ input: 'pause', ...API, cause: 'owner_pause' }),
      inputAt({ input: 'pause', ...API, cause: 'drift' }),
      inputAt({ input: 'resume', ...API }),
      inputAt({ input: 'retirement', ...API }),
      inputAt({ input: 'integrity', cause: 'integrity_incident', failed_check: 'live_checkpoint' }),
      inputAt({ input: 'integrity', cause: 'log_not_derivable', failed_check: null }),
      inputAt({
        input: 'engine_unavailable',
        unavailable_from_utc: '2027-01-20T00:00:06.500Z',
        unavailable_until_utc: '2027-01-20T00:03:00.000Z',
      }),
      inputAt({ input: 'time', deadlines: ['data_age', 'utc_day'] }),
    ];
    for (const value of cases) {
      expect(paths(shadowInputSchema.safeParse(value)), String(value['input'])).toEqual([]);
    }
  });

  it('rechaza las clases del plazo desordenadas o repetidas', () => {
    expect(
      paths(
        shadowInputSchema.safeParse(inputAt({ input: 'time', deadlines: ['utc_day', 'data_age'] })),
      ),
    ).toEqual(['deadlines']);
    expect(
      paths(
        shadowInputSchema.safeParse(inputAt({ input: 'time', deadlines: ['utc_day', 'utc_day'] })),
      ),
    ).toEqual(['deadlines']);
  });

  it('no da valor a un registro de los lotes antes de su recepción', () => {
    const value = row(BATCH);
    (value['record'] as Json)['received_at_utc'] = '2027-01-20T00:00:00.501Z';
    expect(paths(shadowInputSchema.safeParse(rehash(value)))).toEqual(['instant_utc']);
  });

  it('no da valor a una acción de la API antes de su hora en la API', () => {
    const value = inputAt({
      input: 'resume',
      ...API,
      api_recorded_at_utc: '2027-01-20T00:00:06.002Z',
    });
    expect(paths(shadowInputSchema.safeParse(value))).toEqual(['instant_utc']);
  });

  it('arranca los indicadores al menos 7 días antes de la activación', () => {
    const value = row(ACTIVATION);
    const start = value['start'] as Json;
    start['indicators_from_utc'] = '2027-01-13T00:00:00.001Z';
    expect(paths(shadowInputSchema.safeParse(rehash(value)))).toEqual([
      'start.indicators_from_utc',
    ]);
    start['indicators_from_utc'] = '2027-01-01T00:00:00.000Z';
    expect(paths(shadowInputSchema.safeParse(rehash(value)))).toEqual([]);
  });

  it('arranca con los supuestos de la réplica sin las variantes', () => {
    const value = row(ACTIVATION);
    ((value['start'] as Json)['execution'] as Json)['cost_scale'] = '1.5';
    expect(shadowInputSchema.safeParse(rehash(value)).success).toBe(false);
  });

  it('nombra la comprobación que falló solo en un incidente de integridad', () => {
    const missing = inputAt({
      input: 'integrity',
      cause: 'integrity_incident',
      failed_check: null,
    });
    expect(paths(shadowInputSchema.safeParse(missing))).toEqual(['failed_check']);
    const extra = inputAt({
      input: 'integrity',
      cause: 'log_not_derivable',
      failed_check: 'replayed_row',
    });
    expect(paths(shadowInputSchema.safeParse(extra))).toEqual(['failed_check']);
  });

  it('rechaza una falta del motor sin intervalo', () => {
    const value = inputAt({
      input: 'engine_unavailable',
      unavailable_from_utc: '2027-01-20T00:03:00.000Z',
      unavailable_until_utc: '2027-01-20T00:03:00.000Z',
    });
    expect(paths(shadowInputSchema.safeParse(value))).toEqual(['unavailable_until_utc']);
  });

  it('rechaza una vuelta del motor anterior al instante, que el evaluador no aplica', () => {
    const value = inputAt({
      input: 'engine_unavailable',
      unavailable_from_utc: '2027-01-20T00:00:05.000Z',
      unavailable_until_utc: '2027-01-20T00:00:06.000Z',
    });
    expect(paths(shadowInputSchema.safeParse(value))).toEqual(['unavailable_until_utc']);
    const same = inputAt({
      input: 'engine_unavailable',
      unavailable_from_utc: '2027-01-20T00:00:05.000Z',
      unavailable_until_utc: '2027-01-20T00:00:06.001Z',
    });
    expect(paths(shadowInputSchema.safeParse(same))).toEqual([]);
  });
});

describe('ShadowDecision', () => {
  it('tiene las causas del backtest, sin la ventana que shadow no cierra, y las de shadow', () => {
    const shadowOnly = [
      'drift',
      'integrity_incident',
      'log_not_derivable',
      'owner_pause',
      'profile_mismatch',
      'schema_incompatible',
    ];
    expect([...SHADOW_STOP_CAUSES]).toEqual([...BACKTEST_STOP_CAUSES, ...shadowOnly].sort());
    expect([...SHADOW_OMIT_CAUSES]).toEqual(
      [
        ...BACKTEST_OMIT_CAUSES.filter((cause) => cause !== 'window_closing'),
        ...shadowOnly,
        'engine_unavailable',
      ].sort(),
    );
    expect([...SHADOW_CLOSE_CAUSES]).toEqual(
      BACKTEST_CLOSE_CAUSES.filter((cause) => cause !== 'window_close'),
    );
  });

  it('rechaza el cierre de la ventana, que shadow no tiene', () => {
    const omission = rehash({ ...row(OMISSION), cause: 'window_closing' });
    expect(shadowDecisionSchema.safeParse(omission).success).toBe(false);
    const common = row(OMISSION);
    delete common['omitted'];
    delete common['count'];
    delete common['last_instant_utc'];
    const settle = rehash({
      ...common,
      decision: 'liquidar',
      cause: 'window_close',
      position_number: 0,
      contract: row(ENTRY)['contract'],
      result_cents: -120,
    });
    expect(shadowDecisionSchema.safeParse(settle).success).toBe(false);
    expect(
      paths(shadowDecisionSchema.safeParse(rehash({ ...settle, cause: 'take_profit' }))),
    ).toEqual([]);
  });

  it('acepta las detenciones y la reanudación a mano de shadow', () => {
    for (const cause of ['owner_pause', 'integrity_incident', 'drift', 'profile_mismatch']) {
      expect(paths(shadowDecisionSchema.safeParse(rehash({ ...row(STOP), cause }))), cause).toEqual(
        [],
      );
    }
    const resume = rehash({ ...row(STOP), decision: 'reanudar', cause: 'owner_resume' });
    expect(paths(shadowDecisionSchema.safeParse(resume))).toEqual([]);
    const omission = rehash({ ...row(OMISSION), cause: 'engine_unavailable', place: null });
    expect(paths(shadowDecisionSchema.safeParse(omission))).toEqual([]);
  });

  it('guarda las versiones de la vista, el anfitrión, el evaluador y el motor', () => {
    const value = row(ENTRY);
    (value['versions'] as Json)['shadow_engine'] = 'shadow-engine-2.0.0';
    expect(shadowDecisionSchema.safeParse(rehash(value)).success).toBe(false);
    const without = row(ENTRY);
    delete without['versions'];
    expect(shadowDecisionSchema.safeParse(rehash(without)).success).toBe(false);
  });

  it('pone una decisión que tomó un dato en el log de ese dato', () => {
    const value = row(ENTRY);
    (value['log_position'] as Json)['log_number'] = 8;
    expect(paths(shadowDecisionSchema.safeParse(rehash(value)))).toEqual(['log_position']);
    const other = row(ENTRY);
    (other['log_position'] as Json)['sequence'] = 'frxXAUUSD';
    expect(paths(shadowDecisionSchema.safeParse(rehash(other)))).toEqual(['log_position']);
    expect(
      paths(shadowDecisionSchema.safeParse(rehash({ ...row(ENTRY), log_position: null }))),
    ).toEqual(['log_position']);
    expect(
      paths(shadowDecisionSchema.safeParse(rehash({ ...row(STOP), log_position: null }))),
    ).toEqual([]);
  });

  it('agrupa las omisiones con su primer y su último instante', () => {
    const one = rehash({ ...row(OMISSION), count: 1 });
    expect(paths(shadowDecisionSchema.safeParse(one))).toEqual(['last_instant_utc']);
    const earlier = rehash({ ...row(OMISSION), last_instant_utc: '2027-01-20T00:00:06.000Z' });
    expect(paths(shadowDecisionSchema.safeParse(earlier))).toEqual(['last_instant_utc']);
    const single = rehash({
      ...row(OMISSION),
      count: 1,
      last_instant_utc: '2027-01-20T00:00:06.001Z',
    });
    expect(paths(shadowDecisionSchema.safeParse(single))).toEqual([]);
  });

  it('entra con la compra después del tick y una señal que vence después de la compra', () => {
    const early = rehash({ ...row(ENTRY), purchase_utc: '2027-01-20T00:00:00.999Z' });
    expect(paths(shadowDecisionSchema.safeParse(early))).toEqual(['purchase_utc']);
    const expired = rehash({ ...row(ENTRY), signal_expires_utc: '2027-01-20T00:00:01.300Z' });
    expect(paths(shadowDecisionSchema.safeParse(expired))).toEqual(['signal_expires_utc']);
    const never = rehash({ ...row(ENTRY), signal_expires_utc: null });
    expect(shadowDecisionSchema.safeParse(never).success).toBe(false);
  });
});

describe('SignalEvent', () => {
  it('acepta la señal emitida y la fila de omisiones de la fixture', () => {
    fixture.signals.forEach((value, index) => {
      expect(paths(signalEventSchema.safeParse(value))).toEqual([]);
      expect(value['signal_id']).toBe(PYTHON_SIGNAL_IDS[index]);
      expect(deriveSignalEventId(value as unknown as SignalEvent)).toBe(PYTHON_SIGNAL_IDS[index]);
    });
  });

  it('rechaza una señal con otra identidad', () => {
    const value = { ...signal(0), count: 1, signal_id: PYTHON_SIGNAL_IDS[1] };
    expect(paths(signalEventSchema.safeParse(value))).toEqual(['signal_id']);
  });

  it('da a la omisión de una señal pendiente el tick, la compra y el vencimiento de su entrar', () => {
    const pending = signal(1);
    const entry = signal(0);
    expect(pending['entry']).toEqual(entry['decision']);
    for (const field of ['tick', 'purchase_utc', 'expires_utc']) {
      expect(pending[field], field).toEqual(entry[field]);
    }
    const expired = resign({
      ...pending,
      omit_cause: 'signal_expired',
      count: 1,
      last_instant_utc: pending['instant_utc'],
    });
    expect(paths(signalEventSchema.safeParse(expired))).toEqual([]);
    for (const field of ['tick', 'purchase_utc', 'expires_utc']) {
      expect(
        signalEventSchema.safeParse(resign({ ...pending, [field]: null })).success,
        field,
      ).toBe(false);
    }
  });

  it('pone el entrar de una señal pendiente antes de su omisión, y ninguno en una emitida', () => {
    const late = resign({
      ...signal(1),
      entry: { ...(signal(1)['entry'] as Json), chain_number: 5 },
    });
    expect(paths(signalEventSchema.safeParse(late))).toEqual(['entry.chain_number']);
    const blocked = resign({ ...signal(1), entry: null });
    expect(paths(signalEventSchema.safeParse(blocked))).toEqual([]);
    const emitted = resign({ ...signal(0), entry: signal(1)['entry'] });
    expect(paths(signalEventSchema.safeParse(emitted))).toEqual(['emission']);
  });

  it('cita el entrar solo con las causas con las que se omite una señal pendiente', () => {
    for (const cause of ['owner_pause', 'engine_unavailable', 'signal_expired']) {
      expect(
        paths(signalEventSchema.safeParse(resign({ ...signal(1), omit_cause: cause }))),
        cause,
      ).toEqual([]);
    }
    for (const cause of ['signal_pending', 'max_entries_per_day', 'market_closed']) {
      expect(
        paths(signalEventSchema.safeParse(resign({ ...signal(1), omit_cause: cause }))),
        cause,
      ).toEqual(['entry']);
    }
    const expired = resign({ ...signal(1), entry: null, omit_cause: 'signal_expired' });
    expect(paths(signalEventSchema.safeParse(expired))).toEqual(['entry']);
    const blocked = resign({ ...signal(1), entry: null, omit_cause: 'signal_pending' });
    expect(paths(signalEventSchema.safeParse(blocked))).toEqual([]);
  });

  it('emite una sola señal, sin causa de omisión y con su tick', () => {
    expect(
      paths(signalEventSchema.safeParse(resign({ ...signal(0), omit_cause: 'data_stale' }))),
    ).toEqual(['emission']);
    expect(
      paths(
        signalEventSchema.safeParse(
          resign({
            ...signal(0),
            count: 2,
            last_instant_utc: '2027-01-20T00:00:02.000Z',
          }),
        ),
      ),
    ).toEqual(['emission']);
    expect(paths(signalEventSchema.safeParse(resign({ ...signal(1), omit_cause: null })))).toEqual([
      'omit_cause',
    ]);
  });

  it('rechaza una omisión de la ventana, que shadow no tiene', () => {
    expect(
      signalEventSchema.safeParse(resign({ ...signal(1), omit_cause: 'window_closing' })).success,
    ).toBe(false);
  });

  it('agrupa las omisiones con su primer y su último instante', () => {
    expect(
      paths(
        signalEventSchema.safeParse(
          resign({ ...signal(1), last_instant_utc: '2027-01-20T00:00:06.000Z' }),
        ),
      ),
    ).toEqual(['last_instant_utc']);
    expect(paths(signalEventSchema.safeParse(resign({ ...signal(1), count: 1 })))).toEqual([
      'last_instant_utc',
    ]);
  });

  it('compra después del tick de su símbolo y vence después de la compra', () => {
    const tick = { ...(signal(0)['tick'] as Json), sequence: 'frxXAUUSD' };
    expect(paths(signalEventSchema.safeParse(resign({ ...signal(0), tick })))).toEqual([
      'tick.sequence',
    ]);
    expect(
      paths(
        signalEventSchema.safeParse(
          resign({ ...signal(0), purchase_utc: '2027-01-20T00:00:00.900Z' }),
        ),
      ),
    ).toEqual(['purchase_utc']);
    expect(
      paths(
        signalEventSchema.safeParse(
          resign({ ...signal(0), expires_utc: '2027-01-20T00:00:01.300Z' }),
        ),
      ),
    ).toEqual(['expires_utc']);
  });

  it('solo existe en modo shadow, de R_100 o del oro', () => {
    expect(
      signalEventSchema.safeParse(resign({ ...signal(0), execution_mode: 'demo' })).success,
    ).toBe(false);
    expect(signalEventSchema.safeParse(resign({ ...signal(0), symbol: 'R_50' })).success).toBe(
      false,
    );
  });

  it('da cada indicador en su texto decimal más corto, sin exponente', () => {
    const withValue = (value: string | null) => ({
      ...signal(0),
      condition: { indicator_values: [value] },
    });
    const huge = `1${'0'.repeat(21)}`;
    const hugeWithFraction = `15${'0'.repeat(20)}`;
    for (const good of [
      '0',
      '-0.5',
      '1234.56',
      '0.000125',
      '0.3',
      '0.0000001',
      '-0.00000012',
      huge,
      hugeWithFraction,
      null,
    ]) {
      expect(signalEventSchema.safeParse(resign(withValue(good))).success, String(good)).toBe(true);
    }
    for (const bad of [
      '1e-7',
      '-0',
      '1.50',
      '01',
      '.5',
      'NaN',
      'Infinity',
      '0.30000000000000001',
      `1${'0'.repeat(399)}`,
      '0.1000000000000000055511151231257827',
    ]) {
      expect(signalEventSchema.safeParse(resign(withValue(bad))).success, bad).toBe(false);
    }
    expect(
      signalEventSchema.safeParse(resign({ ...signal(0), condition: { indicator_values: [] } }))
        .success,
    ).toBe(false);
  });

  it('pide las marcas del tick en orden', () => {
    const quality = {
      ...(signal(1)['quality'] as Json),
      tick_flags: ['delivery_delayed', 'after_unrecorded'],
    };
    expect(paths(signalEventSchema.safeParse(resign({ ...signal(1), quality })))).toEqual([
      'quality.tick_flags',
    ]);
  });
});

describe('ShadowEngineStatus', () => {
  const status = (): Json => clone(fixture.status);
  const version = (fields: Json): Json => {
    const [first] = status()['versions'] as Json[];
    if (first === undefined) throw new TypeError('Falta la versión del estado.');
    return { ...first, ...fields };
  };

  it('acepta el estado de la fixture, uno en marcha y uno tras un incidente de integridad', () => {
    expect(paths(shadowEngineStatusSchema.safeParse(status()))).toEqual([]);
    const running = {
      ...status(),
      delay_ms: null,
      versions: [version({ running: true, stop_causes: [] })],
    };
    expect(paths(shadowEngineStatusSchema.safeParse(running))).toEqual([]);
    const integrity = {
      ...status(),
      versions: [
        version({
          stop_causes: ['data_stale', 'integrity_incident'],
          integrity_checks: [{ check: 'event_object_sha256', passes_again: false }],
        }),
      ],
    };
    expect(paths(shadowEngineStatusSchema.safeParse(integrity))).toEqual([]);
  });

  it('describe un minuto desde su segundo 0, y se guarda cuando termina', () => {
    expect(
      paths(
        shadowEngineStatusSchema.safeParse({
          ...status(),
          minute_utc: '2027-01-20T00:00:01.000Z',
          recorded_at_utc: '2027-01-20T00:01:01.000Z',
        }),
      ),
    ).toEqual(['minute_utc']);
    expect(
      paths(
        shadowEngineStatusSchema.safeParse({
          ...status(),
          recorded_at_utc: '2027-01-20T00:00:59.999Z',
        }),
      ),
    ).toEqual(['recorded_at_utc']);
  });

  it('dice cada versión en marcha o detenida con sus causas', () => {
    const stopped = { ...status(), versions: [version({ running: false, stop_causes: [] })] };
    expect(paths(shadowEngineStatusSchema.safeParse(stopped))).toEqual(['versions.0.running']);
    const running = { ...status(), versions: [version({ running: true })] };
    expect(paths(shadowEngineStatusSchema.safeParse(running))).toEqual(['versions.0.running']);
    const unsorted = {
      ...status(),
      versions: [version({ stop_causes: ['owner_pause', 'data_stale'] })],
    };
    expect(paths(shadowEngineStatusSchema.safeParse(unsorted))).toEqual(['versions.0.stop_causes']);
  });

  it('nombra las comprobaciones solo con un incidente de integridad abierto', () => {
    const missing = { ...status(), versions: [version({ stop_causes: ['integrity_incident'] })] };
    expect(paths(shadowEngineStatusSchema.safeParse(missing))).toEqual([
      'versions.0.integrity_checks',
    ]);
    const extra = {
      ...status(),
      versions: [version({ integrity_checks: [{ check: 'replayed_row', passes_again: true }] })],
    };
    expect(paths(shadowEngineStatusSchema.safeParse(extra))).toEqual([
      'versions.0.integrity_checks',
    ]);
  });

  it('ordena las secuencias y las versiones y no da un retraso medio mayor que el mayor', () => {
    const sequences = [...(status()['sequences'] as Json[])].reverse();
    expect(paths(shadowEngineStatusSchema.safeParse({ ...status(), sequences }))).toEqual([
      'sequences',
    ]);
    const twice = { ...status(), versions: [version({}), version({})] };
    expect(paths(shadowEngineStatusSchema.safeParse(twice))).toEqual(['versions']);
    const delay = { decisions: 3, mean: 4001, max: 4000 };
    expect(paths(shadowEngineStatusSchema.safeParse({ ...status(), delay_ms: delay }))).toEqual([
      'delay_ms.mean',
    ]);
  });

  it('lee como mucho 8 secuencias', () => {
    const sequences = Array.from({ length: 9 }, (_, index) => ({
      sequence: `s${String(index)}`,
      last_applied: null,
    }));
    expect(shadowEngineStatusSchema.safeParse({ ...status(), sequences }).success).toBe(false);
    expect(
      shadowEngineStatusSchema.safeParse({ ...status(), sequences: sequences.slice(0, 8) }).success,
    ).toBe(true);
  });

  it('sigue como mucho 10 versiones, siempre en modo shadow', () => {
    const many = Array.from({ length: 11 }, (_, index) =>
      version({ strategy_version_id: `sha256:${index.toString(16).padStart(64, '0')}` }),
    );
    expect(shadowEngineStatusSchema.safeParse({ ...status(), versions: many }).success).toBe(false);
    expect(
      shadowEngineStatusSchema.safeParse({ ...status(), versions: many.slice(0, 10) }).success,
    ).toBe(true);
    expect(
      shadowEngineStatusSchema.safeParse({ ...status(), execution_mode: 'real' }).success,
    ).toBe(false);
  });
});

describe('ShadowPosition', () => {
  const check = (changes: Json) => shadowPositionSchema.safeParse({ ...position(), ...changes });

  it('acepta una posición con su entrar, su liquidar y la señal de su entrar', () => {
    expect(shadowPositionSchema.safeParse(position()).success).toBe(true);
  });

  it('tiene los campos de BacktestPosition y, además, su versión, las filas de sus decisiones y su señal', () => {
    const backtest = Object.keys(backtestPositionStructuralSchema.shape).sort();
    const shadow = Object.keys(shadowPositionStructuralSchema.shape).sort();
    expect(shadow.filter((key) => !backtest.includes(key))).toEqual([
      'close_row_sha256',
      'entry_row_sha256',
      'signal_id',
      'strategy_version_id',
    ]);
    expect(backtest.filter((key) => !shadow.includes(key))).toEqual([]);
  });

  it('no cierra la ventana, que shadow no tiene', () => {
    expect(SHADOW_CLOSE_CAUSES).not.toContain('window_close');
    expect(
      paths(check({ exit: { ...(position()['exit'] as Json), cause: 'window_close' } })),
    ).toEqual(['exit.cause']);
    expect(paths(check({ liquidated_at_window_close: true }))).toEqual([
      'liquidated_at_window_close',
    ]);
  });

  it('su entrar no es la activación y va antes de su liquidar', () => {
    expect(paths(check({ entry_decision_number: 0 }))).toContain('entry_decision_number');
    expect(paths(check({ close_decision_number: 2 }))).toEqual(['close_decision_number']);
  });

  it('sigue las reglas de BacktestPosition para su contrato de Deriv y sus costos', () => {
    expect(paths(check({ won: true }))).toEqual(['won']);
    expect(
      paths(
        check({ exit: { ...(position()['exit'] as Json), cause: 'stop_out' }, result_cents: -900 }),
      ),
    ).toEqual(['result_cents']);
    expect(paths(check({ stale_quote: true }))).toEqual(['stale_quote']);
    expect(paths(check({ costs: { ...(position()['costs'] as Json), kind: 'payout' } }))).toContain(
      'costs.kind',
    );
    expect(
      paths(
        check({
          exit: {
            ...(position()['exit'] as Json),
            place: {
              ...((position()['exit'] as Json)['place'] as Json),
              source_time_utc: '2027-01-20T00:00:01.300Z',
            },
          },
        }),
      ),
    ).toEqual(['exit.place']);
  });
});

// Compila los JSON Schema con Ajv: en el runner de CI tardó 3,1 s el 2026-12-24 en `main` y 4,2 s
// en el PR 3a de ADR-0026, con más paquetes probándose a la vez, y en local llegó a pasar de los 5 s
// por defecto con todo el repositorio probándose.
describe('el JSON Schema de los contratos del motor shadow', { timeout: 30_000 }, () => {
  it('acepta lo que acepta el runtime y rechaza un campo de más', () => {
    const cases: readonly [string, Json][] = [
      ['shadow-input', row(ACTIVATION)],
      ['shadow-input', row(TIME)],
      ['shadow-decision', row(ENTRY)],
      ['shadow-decision', row(OMISSION)],
      ['signal-event', signal(0)],
      ['signal-event', signal(1)],
      ['shadow-engine-status', clone(fixture.status)],
      ['shadow-position', position()],
    ];
    for (const [name, value] of cases) {
      const url = import.meta.resolve(`@buoh/contracts/json-schema/${name}`);
      const ajv = new Ajv2020({ allErrors: true, strict: true });
      addFormats(ajv);
      const validate = ajv.compile(JSON.parse(readFileSync(new URL(url), 'utf8')) as object);
      expect(validate(value), name).toBe(true);
      expect(validate({ ...value, extra: 1 }), name).toBe(false);
    }
  });
});
