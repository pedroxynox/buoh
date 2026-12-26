/**
 * Las señales en la web servida por la API (ADR-0026 §4 y §6; PR 5 de su §13; concepto de interfaz
 * §19): la forma de las respuestas de las rutas de las señales, contrastada con los esquemas de
 * `@buoh/contracts`, también en miles de respuestas cambiadas al azar, en las que la web solo puede
 * aceptar más que el esquema por las reglas entre campos que comprueba la API; cuándo una señal es
 * vigente, que nunca lo es vencida (`F2-SIGNAL-001`); los textos del estado de cada versión y de cada
 * fila del registro; las acciones que ofrece el Laboratorio y su confirmación; cada tarjeta en cada
 * estado; y las llamadas a la API: las lecturas sin el token CSRF y la acción con él. Las señales, el
 * estado y la cadena son los del fixture de los contratos del motor.
 */
import { readFileSync } from 'node:fs';

import {
  deriveSignalEventId,
  signalsEngineEventsSchema,
  signalsEngineSchema,
  signalsSchema,
  strategyActionSchema,
  strategyEngineLogSchema,
  type ShadowEngineStatus,
  type ShadowRegistryEntry,
  type SignalEvent,
  type Signals,
  type SignalsEngine,
  type StrategyAction,
  type StrategyDefinition,
  type StrategyVersion,
} from '@buoh/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { EventosDelMotorView } from '../src/components/auditoria/EventosDelMotor';
import { api, describeFailure } from '../src/components/auth/api';
import {
  AccionConfirmacionView,
  actionRequest,
  availableActions,
  canConfirmAction,
  SenalesVersionView,
  type ActionDraft,
} from '../src/components/laboratorio/Acciones';
import { VersionesView } from '../src/components/laboratorio/Versiones';
import { MotorDeSenalesView } from '../src/components/senales/MotorDeSenales';
import {
  readSignals,
  readSignalsEngine,
  readSignalsEngineEvents,
  readStrategyAction,
  readStrategyEngineLog,
} from '../src/components/senales/respuesta';
import { SenalesView } from '../src/components/senales/Senales';
import {
  entryText,
  hasPendingSignal,
  serverNowMs,
  signalStatus,
  versionStateText,
} from '../src/components/senales/textos';

type Json = Record<string, unknown>;

/** Lo que usa la prueba de un esquema de `@buoh/contracts`. */
interface Schema {
  safeParse(value: unknown):
    | { readonly success: true }
    | {
        readonly success: false;
        readonly error: { readonly issues: readonly { readonly code: string }[] };
      };
}

const fixture = JSON.parse(
  readFileSync(
    new URL('../../../packages/contracts/test/fixtures/shadow-contracts.json', import.meta.url),
    'utf8',
  ),
) as { chain: Json[]; signals: SignalEvent[]; status: ShadowEngineStatus };
const VALID = JSON.parse(
  readFileSync(
    new URL('../../../test-vectors/strategy-definition/v1/valid.json', import.meta.url),
    'utf8',
  ),
) as readonly { name: string; definition: StrategyDefinition; version_id: string }[];

function at<T>(list: readonly T[], index: number): T {
  const item = list[index];
  if (item === undefined) {
    throw new TypeError(`Falta el elemento ${String(index)} del fixture.`);
  }
  return item;
}

const EMITTED = at(fixture.signals, 0);
const OMITTED = at(fixture.signals, 1);
const VERSION = at(fixture.status.versions, 0).strategy_version_id;
const READ_AT = '2027-01-20T00:01:20.000Z';
const STATUS = fixture.status;
const ENGINE: SignalsEngine = { read_at_utc: READ_AT, status: STATUS };
const SIGNALS: Signals = { read_at_utc: READ_AT, signals: [OMITTED, EMITTED], truncated: false };

/** La proyección de una fila del fixture, como la da la API. */
function entryOf(index: number): ShadowRegistryEntry {
  const row = at(fixture.chain, index);
  const common = {
    strategy_version_id: row.strategy_version_id as string,
    chain_number: row.chain_number as number,
    row_sha256: row.row_sha256 as string,
    instant_utc: row.instant_utc as string,
  };
  switch (row.input ?? row.decision) {
    case 'activation':
      return {
        ...common,
        kind: 'activation',
        lifecycle_event_id: row.lifecycle_event_id as string,
        indicators_from_utc: (row.start as Json).indicators_from_utc as string,
      };
    case 'entrar':
      return {
        ...common,
        kind: 'entrar',
        purchase_utc: row.purchase_utc as string,
        signal_expires_utc: row.signal_expires_utc as string,
      };
    case 'detener':
      return { ...common, kind: 'detener', cause: 'data_stale' };
    case 'omitir':
      return {
        ...common,
        kind: 'omitir',
        cause: 'data_stale',
        omitted: 'entrar',
        count: row.count as number,
        last_instant_utc: row.last_instant_utc as string,
      };
    default:
      throw new TypeError('Esa fila no sale en el registro.');
  }
}

const BASE = {
  strategy_version_id: VERSION,
  chain_number: 9,
  row_sha256: 'a'.repeat(64),
  instant_utc: '2027-01-20T00:00:30.000Z',
};
const LIFECYCLE = '01947a00-0000-7000-8000-000000000003';
/** Una fila de cada clase. */
const ENTRIES: readonly ShadowRegistryEntry[] = [
  entryOf(0),
  entryOf(2),
  entryOf(4),
  entryOf(5),
  { ...BASE, kind: 'pause', lifecycle_event_id: LIFECYCLE, cause: 'owner_pause' },
  { ...BASE, kind: 'pause', lifecycle_event_id: LIFECYCLE, cause: 'drift' },
  { ...BASE, kind: 'resume', lifecycle_event_id: LIFECYCLE },
  { ...BASE, kind: 'retirement', lifecycle_event_id: LIFECYCLE },
  { ...BASE, kind: 'integrity', cause: 'integrity_incident', failed_check: 'live_checkpoint' },
  { ...BASE, kind: 'integrity', cause: 'log_not_derivable', failed_check: null },
  {
    ...BASE,
    kind: 'engine_unavailable',
    unavailable_from_utc: '2027-01-20T00:00:30.000Z',
    unavailable_until_utc: '2027-01-20T00:05:00.000Z',
  },
  { ...BASE, kind: 'salir', position_number: 0 },
  { ...BASE, kind: 'liquidar', cause: 'stop_loss', position_number: 0, result_cents: -500 },
  { ...BASE, kind: 'reanudar', cause: 'owner_resume' },
  { ...BASE, kind: 'reanudar', cause: 'data_policy_met' },
];
const LOG = {
  version_id: VERSION,
  read_at_utc: READ_AT,
  rows: [entryOf(5), entryOf(4), entryOf(2), entryOf(0)],
  truncated: false,
};
const EVENTS = { events: [entryOf(4), entryOf(0)], truncated: false };
const PAUSED: StrategyAction = {
  version_id: VERSION,
  action: 'pause',
  event: {
    event_id: '01947a00-0000-7000-8000-0000000000e1',
    state: 'paused',
    actor: 'account',
    reason: 'paused',
    recorded_at_utc: READ_AT,
    audit_event_id: '01947a00-0000-7000-8000-0000000000a1',
  },
};

describe('la forma de las respuestas, contra los esquemas de @buoh/contracts', () => {
  it('acepta las respuestas válidas y rechaza las de otra versión o acción', () => {
    expect(readSignalsEngine(ENGINE)).toEqual(signalsEngineSchema.parse(ENGINE));
    expect(readSignalsEngine({ read_at_utc: READ_AT, status: null })).not.toBeNull();
    expect(readSignals(SIGNALS)).toEqual(signalsSchema.parse(SIGNALS));
    expect(readStrategyEngineLog(LOG, VERSION)).toEqual(strategyEngineLogSchema.parse(LOG));
    expect(readStrategyEngineLog(LOG, `sha256:${'9'.repeat(64)}`)).toBeNull();
    expect(readSignalsEngineEvents(EVENTS)).toEqual(signalsEngineEventsSchema.parse(EVENTS));
    expect(readStrategyAction(PAUSED, VERSION, 'pause')).toEqual(
      strategyActionSchema.parse(PAUSED),
    );
    expect(readStrategyAction(PAUSED, VERSION, 'resume')).toBeNull();
    for (const entry of ENTRIES) {
      const log = {
        ...LOG,
        rows: [{ ...entry, chain_number: entry.kind === 'activation' ? 0 : 9 }],
      };
      expect(readStrategyEngineLog(log, VERSION), entry.kind).not.toBeNull();
      expect(strategyEngineLogSchema.safeParse(log).success, entry.kind).toBe(true);
    }
  });

  it('rechaza lo que la vista necesita para no engañar: el orden, el corte y las causas', () => {
    expect(readSignals({ ...SIGNALS, signals: [EMITTED, OMITTED] })).toBeNull();
    expect(readSignals({ ...SIGNALS, truncated: true })).toBeNull();
    const running = { ...at(STATUS.versions, 0), running: true };
    expect(readSignalsEngine({ ...ENGINE, status: { ...STATUS, versions: [running] } })).toBeNull();
    expect(
      readSignals({ ...SIGNALS, signals: [{ ...EMITTED, omit_cause: 'data_stale' }] }),
    ).toBeNull();
    expect(readSignalsEngineEvents({ events: [entryOf(2)], truncated: false })).toBeNull();
    expect(readStrategyEngineLog({ ...LOG, rows: [...LOG.rows].reverse() }, VERSION)).toBeNull();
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
    true,
    false,
    0,
    -1,
    1,
    1.5,
    '',
    'x',
    [],
    {},
    'emitted',
    'omitted',
    'data_stale',
    'owner_pause',
    'detener',
    'activation',
    'paused',
    'shadow',
    '1234.5',
    '-0',
    '2027-01-20T00:00:00.000Z',
    '2027-01-20T00:00:00Z',
    'a'.repeat(64),
    `sha256:${'e'.repeat(64)}`,
    LIFECYCLE,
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

  /** Pone la identidad de cada señal, que la web no comprueba, para que no sea la única diferencia. */
  function withSignalIds(value: unknown): unknown {
    const signals = (value as Json | null)?.signals;
    if (Array.isArray(signals)) {
      for (const signal of signals as Json[]) {
        try {
          signal.signal_id = deriveSignalEventId(signal as unknown as SignalEvent);
        } catch {
          // Sin JCS no es una señal: se queda con la identidad que tenía.
        }
      }
    }
    return value;
  }

  const CASES: readonly {
    readonly name: string;
    readonly schema: Schema;
    readonly bases: readonly unknown[];
    readonly read: (value: unknown) => unknown;
    readonly fix?: (value: unknown) => unknown;
    /** Cuántas respuestas cambiadas tiene que aceptar el esquema, como mínimo. */
    readonly min?: number;
  }[] = [
    {
      name: 'SignalsEngine',
      schema: signalsEngineSchema,
      bases: [ENGINE, { read_at_utc: READ_AT, status: null }],
      read: readSignalsEngine,
    },
    {
      name: 'Signals',
      schema: signalsSchema,
      bases: [SIGNALS, { ...SIGNALS, signals: [EMITTED] }],
      read: readSignals,
      fix: withSignalIds,
    },
    {
      name: 'StrategyEngineLog',
      schema: strategyEngineLogSchema,
      bases: [LOG],
      read: (value) => readStrategyEngineLog(value, VERSION),
    },
    {
      name: 'SignalsEngineEvents',
      schema: signalsEngineEventsSchema,
      bases: [EVENTS],
      read: readSignalsEngineEvents,
    },
    {
      name: 'StrategyAction',
      schema: strategyActionSchema,
      bases: [PAUSED],
      read: (value) => readStrategyAction(value, VERSION, 'pause'),
      // Casi todo cambio da otra acción o un evento que no es el suyo: el esquema acepta pocas.
      min: 5,
    },
  ];

  it.each(CASES)(
    '$name da lo mismo que el esquema en miles de respuestas cambiadas al azar, salvo reglas entre campos',
    (item) => {
      const random = seeded(2026_12_26);
      let accepted = 0;
      for (let round = 0; round < 2000; round += 1) {
        const base = item.bases[round % item.bases.length];
        const changed = mutate(round % 5 === 0 ? mutate(base, random) : base, random);
        const value = item.fix === undefined ? changed : item.fix(changed);
        const web = item.read(value) !== null;
        const parsed = item.schema.safeParse(value);
        const label = JSON.stringify(value).slice(0, 1200);
        if (parsed.success) {
          // La vista pide la versión de la ruta: otra versión no es la respuesta pedida.
          const other = item.name === 'StrategyEngineLog' && (value as Json).version_id !== VERSION;
          const otherAction =
            item.name === 'StrategyAction' &&
            ((value as Json).version_id !== VERSION || (value as Json).action !== 'pause');
          if (!other && !otherAction) {
            expect(web, label).toBe(true);
            accepted += 1;
          }
        } else if (web) {
          expect(
            parsed.error.issues.every((issue) => issue.code === 'custom'),
            label,
          ).toBe(true);
        }
      }
      expect(accepted).toBeGreaterThan(item.min ?? 20);
    },
    60_000,
  );
});

describe('cuándo una señal es vigente (F2-SIGNAL-001)', () => {
  const expires = Date.parse(EMITTED.expires_utc);

  it('una emitida, antes de su vencimiento y sin la omisión que la termina', () => {
    expect(signalStatus(EMITTED, [EMITTED], expires - 1)).toEqual({ kind: 'vigente' });
    expect(signalStatus(EMITTED, [EMITTED], expires)).toEqual({ kind: 'vencida' });
    expect(signalStatus(EMITTED, [OMITTED, EMITTED], expires - 1)).toEqual({
      kind: 'terminada',
      cause: 'data_stale',
    });
    expect(signalStatus(OMITTED, [OMITTED, EMITTED], 0)).toEqual({
      kind: 'omitida',
      cause: 'data_stale',
    });
    // Una omisión de la misma versión que cita otro entrar no la termina.
    const another = {
      ...OMITTED,
      entry: { chain_number: 7, row_sha256: 'b'.repeat(64) },
      decision: { chain_number: 8, row_sha256: 'c'.repeat(64) },
    };
    expect(signalStatus(EMITTED, [another, EMITTED], expires - 1)).toEqual({ kind: 'vigente' });
    // La retirada de su versión la termina, aunque no deje la omisión; una vencida sigue vencida.
    const retired = new Set([EMITTED.strategy.version_id]);
    expect(signalStatus(EMITTED, [EMITTED], expires - 1, retired)).toEqual({ kind: 'retirada' });
    expect(signalStatus(EMITTED, [EMITTED], expires, retired)).toEqual({ kind: 'vencida' });
    // Una omisión de otra versión no la termina.
    const other = {
      ...OMITTED,
      strategy: { ...OMITTED.strategy, version_id: `sha256:${'9'.repeat(64)}` },
    };
    expect(signalStatus(EMITTED, [other, EMITTED], expires - 1)).toEqual({ kind: 'vigente' });
  });

  it('una lectura con una señal emitida sin vencer pide otra vez las versiones', () => {
    const at = (readAt: string, signals: readonly SignalEvent[]): Signals => ({
      read_at_utc: readAt,
      signals: [...signals],
      truncated: false,
    });
    expect(hasPendingSignal(at('2027-01-20T00:00:05.000Z', [EMITTED]))).toBe(true);
    expect(hasPendingSignal(at(EMITTED.expires_utc, [EMITTED]))).toBe(false);
    expect(hasPendingSignal(at('2027-01-20T00:00:05.000Z', [OMITTED]))).toBe(false);
    expect(hasPendingSignal(at('2027-01-20T00:00:05.000Z', []))).toBe(false);
  });

  it('cuenta desde la hora de la lectura de la API, con lo que pasó en el navegador', () => {
    expect(serverNowMs(READ_AT, 1_000, 6_000)).toBe(Date.parse(READ_AT) + 5_000);
    expect(serverNowMs(READ_AT, 1_000, 500)).toBe(Date.parse(READ_AT));
  });

  it('la tarjeta nunca muestra vigente una señal vencida, y deja de mostrarla vigente al vencer', () => {
    const received = 10_000;
    const fresh: Signals = {
      ...SIGNALS,
      read_at_utc: '2027-01-20T00:00:05.000Z',
      signals: [EMITTED],
    };
    const before = renderToStaticMarkup(
      <SenalesView
        state={{ kind: 'ready', data: fresh, receivedAtMs: received }}
        definitions={new Map()}
        nowMs={received}
      />,
    );
    expect(before).toContain('Vigente');
    const after = renderToStaticMarkup(
      <SenalesView
        state={{ kind: 'ready', data: fresh, receivedAtMs: received }}
        definitions={new Map()}
        nowMs={received + 1_300}
      />,
    );
    expect(after).not.toContain('Vigente</');
    expect(after).toContain('Vencida');
  });
});

describe('los textos del motor de señales', () => {
  it('el estado de cada versión dice cómo vuelve', () => {
    const version = at(STATUS.versions, 0);
    expect(versionStateText({ ...version, running: true, stop_causes: [] })).toBe(
      'En marcha: decide con cada tick.',
    );
    expect(versionStateText(version)).toBe(
      'Detenida por datos sin frescura. Vuelve sola cuando los datos cumplen otra vez su política.',
    );
    expect(
      versionStateText({
        ...version,
        stop_causes: ['data_stale', 'integrity_incident'],
        integrity_checks: [{ check: 'event_object_sha256', passes_again: false }],
      }),
    ).toBe(
      'Detenida por datos sin frescura, incidente de integridad. Solo vuelve si la reanudas desde el Laboratorio, con un análisis escrito. Comprobaciones del incidente: el SHA-256 del objeto de un evento, todavía no vuelve a pasar.',
    );
  });

  it('cada clase de fila del registro tiene su frase', () => {
    const texts = ENTRIES.map(entryText);
    expect(new Set(texts).size).toBe(texts.length);
    expect(entryText(at(ENTRIES, 2))).toBe('Detenida por datos sin frescura.');
    expect(entryText(at(ENTRIES, 12))).toBe(
      'Liquidó la posición 0 por su stop loss: −5,00 USD hipotéticos.',
    );
  });
});

describe('las acciones del propietario en el Laboratorio (ADR-0026 §4)', () => {
  const stopped = (causes: ShadowEngineStatus['versions'][number]['stop_causes']) => ({
    strategy_version_id: VERSION,
    running: false,
    stop_causes: causes,
    integrity_checks: [],
  });

  it('las que ofrece cada estado: reanudar solo en pausa o detenida por una causa a mano', () => {
    expect(availableActions('active', null)).toEqual(['pause', 'retire']);
    expect(availableActions('active', stopped(['data_stale']))).toEqual(['pause', 'retire']);
    expect(availableActions('active', stopped(['max_drawdown']))).toEqual([
      'pause',
      'resume',
      'retire',
    ]);
    expect(availableActions('paused', null)).toEqual(['resume', 'retire']);
    expect(availableActions('retired', null)).toEqual([]);
  });

  it('reanudar y retirar piden el texto; pausar, no', () => {
    const draft = (action: ActionDraft['action'], text: string): ActionDraft => ({
      versionId: VERSION,
      action,
      text,
      status: 'editing',
    });
    expect(actionRequest(draft('pause', '  '))).toEqual({ action: 'pause', text: null });
    expect(canConfirmAction(draft('pause', ''))).toBe(true);
    expect(canConfirmAction(draft('resume', ''))).toBe(false);
    expect(canConfirmAction(draft('retire', ' '))).toBe(false);
    expect(canConfirmAction(draft('resume', 'Los datos volvieron.'))).toBe(true);
    expect(
      canConfirmAction({ ...draft('resume', 'Los datos volvieron.'), status: 'sending' }),
    ).toBe(false);
    expect(actionRequest(draft('retire', ' Ya no la sigo. '))).toEqual({
      action: 'retire',
      text: 'Ya no la sigo.',
    });
  });

  const SHADOW = VALID.find((item) => item.name === 'multup-r100-shadow');
  if (SHADOW === undefined) {
    throw new TypeError('Falta el vector multup-r100-shadow.');
  }
  const shadowVersion = (state: 'active' | 'paused' | 'retired'): StrategyVersion => ({
    version_id: SHADOW.version_id,
    registered_at_utc: '2027-01-19T00:00:00.000Z',
    definition: SHADOW.definition,
    lifecycle: [
      {
        event_id: LIFECYCLE,
        state,
        actor: 'account',
        reason: state === 'active' ? 'approved' : state,
        recorded_at_utc: '2027-01-19T00:00:00.000Z',
        audit_event_id: '01947a00-0000-7000-8000-0000000000a2',
      },
    ],
    truncated: false,
  });
  const engineWith = (version: ShadowEngineStatus['versions'][number]): SignalsEngine => ({
    read_at_utc: READ_AT,
    status: { ...STATUS, versions: [{ ...version, strategy_version_id: SHADOW.version_id }] },
  });

  it('la tarjeta de la versión en el motor: su estado, sus botones y su registro', () => {
    const html = renderToStaticMarkup(
      <SenalesVersionView
        version={shadowVersion('active')}
        engine={{
          kind: 'ready',
          data: engineWith(stopped(['owner_pause'])),
          readAtUtc: READ_AT,
          generation: 0,
        }}
        log={{
          kind: 'ready',
          data: { ...LOG, version_id: SHADOW.version_id, rows: [] },
          readAtUtc: READ_AT,
        }}
      />,
    );
    expect(html).toContain('Detenida por el motor');
    expect(html).toContain('Pausar…');
    expect(html).toContain('Reanudar…');
    expect(html).toContain('Retirar…');
    expect(html).toContain('El motor todavía no tiene registro de esta versión.');
    // Un último minuto de hace más de 3 minutos lo dice.
    const stale = renderToStaticMarkup(
      <SenalesVersionView
        version={shadowVersion('paused')}
        engine={{
          kind: 'ready',
          data: {
            ...engineWith(stopped(['owner_pause'])),
            read_at_utc: '2027-01-20T00:10:00.000Z',
          },
          readAtUtc: READ_AT,
          generation: 0,
        }}
        log={{ kind: 'none' }}
      />,
    );
    expect(stale).toContain('no se puede reanudar hasta que el motor vuelva a dar su estado');
    expect(stale).not.toContain('Pausar…');
    // Una congelada no tiene tarjeta, y una retirada no tiene botones.
    expect(
      renderToStaticMarkup(
        <SenalesVersionView
          version={{
            ...shadowVersion('active'),
            definition: { ...SHADOW.definition, execution_mode: 'disabled' },
          }}
          engine={{ kind: 'loading' }}
          log={{ kind: 'none' }}
        />,
      ),
    ).toBe('');
    expect(
      renderToStaticMarkup(
        <SenalesVersionView
          version={shadowVersion('retired')}
          engine={{
            kind: 'ready',
            data: { read_at_utc: READ_AT, status: { ...STATUS, versions: [] } },
            readAtUtc: READ_AT,
            generation: 0,
          }}
          log={{ kind: 'none' }}
        />,
      ),
    ).not.toContain('…</button>');
  });

  it('la confirmación dice qué hace y pide el texto de una reanudación', () => {
    const html = renderToStaticMarkup(
      <AccionConfirmacionView
        draft={{ versionId: SHADOW.version_id, action: 'resume', text: '', status: 'editing' }}
        version={shadowVersion('paused')}
      />,
    );
    expect(html).toContain(
      `¿Reanudar ${SHADOW.definition.strategy_id} v${SHADOW.definition.semantic_version} en shadow?`,
    );
    expect(html).toContain('obligatorio, queda en la auditoría');
    expect(html).toContain('Sí, reanudar');
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Sí, reanudar/u);
  });

  it('la lista de versiones muestra en pausa una versión active que el motor tiene detenida', () => {
    const html = renderToStaticMarkup(
      <VersionesView
        state={{
          kind: 'ready',
          readAtUtc: READ_AT,
          data: {
            versions: [
              {
                version_id: SHADOW.version_id,
                registered_at_utc: '2027-01-19T00:00:00.000Z',
                definition: SHADOW.definition,
                state: at(shadowVersion('active').lifecycle, 0),
                demonstration: false,
              },
            ],
            truncated: false,
          },
        }}
        engine={engineWith(stopped(['max_drawdown']))}
      />,
    );
    expect(html).toContain('detenida por el motor');
    expect(html).toContain('Causas: caída máxima.');
    expect(html).not.toContain('Según su último estado');
    // Con un estado de más de 3 minutos, dice de cuándo es.
    const stale = renderToStaticMarkup(
      <VersionesView
        state={{
          kind: 'ready',
          readAtUtc: READ_AT,
          data: {
            versions: [
              {
                version_id: SHADOW.version_id,
                registered_at_utc: '2027-01-19T00:00:00.000Z',
                definition: SHADOW.definition,
                state: at(shadowVersion('active').lifecycle, 0),
                demonstration: false,
              },
            ],
            truncated: false,
          },
        }}
        engine={{
          ...engineWith(stopped(['max_drawdown'])),
          read_at_utc: '2027-01-20T00:10:00.000Z',
        }}
      />,
    );
    expect(stale).toContain('Según su último estado, de hace');
  });
});

describe('las tarjetas en cada estado', () => {
  it('el motor de señales: leyendo, sin estado, al día y sin noticias', () => {
    const render = (state: Parameters<typeof MotorDeSenalesView>[0]['state']) =>
      renderToStaticMarkup(<MotorDeSenalesView state={state} definitions={new Map()} />);
    expect(render({ kind: 'loading' })).toContain('Cargando el estado del motor de señales');
    expect(render({ kind: 'ready', data: { read_at_utc: READ_AT, status: null } })).toContain(
      'todavía no guardó su estado',
    );
    const fresh = render({ kind: 'ready', data: ENGINE });
    expect(fresh).toContain('Al día');
    expect(fresh).toContain('Detenida');
    expect(fresh).toContain('683 ms de media y 1009 ms como mucho, en 3 decisiones');
    expect(
      render({ kind: 'ready', data: { ...ENGINE, read_at_utc: '2027-01-20T00:05:00.000Z' } }),
    ).toContain('Sin noticias del motor');
    expect(
      render({
        kind: 'error',
        message: describeFailure({ code: 'not_ready' }),
        unauthenticated: true,
      }),
    ).toContain('Iniciar sesión');
  });

  it('las señales: leyendo, vacía y cortada', () => {
    const render = (state: Parameters<typeof SenalesView>[0]['state']) =>
      renderToStaticMarkup(<SenalesView state={state} definitions={new Map()} nowMs={null} />);
    expect(render({ kind: 'loading' })).toContain('Cargando las señales');
    expect(render({ kind: 'ready', data: { ...SIGNALS, signals: [] }, receivedAtMs: 0 })).toContain(
      'Todavía no hay señales',
    );
    const html = render({ kind: 'ready', data: SIGNALS, receivedAtMs: 0 });
    expect(html).toContain('Una señal no es una orden');
    expect(html).toContain('Omitida: datos sin frescura');
    expect(html).toContain('Terminada: datos sin frescura');
  });

  it('los eventos del motor en la Auditoría, con el nombre de la versión si la cuenta la tiene', () => {
    const html = renderToStaticMarkup(
      <EventosDelMotorView state={{ kind: 'ready', data: EVENTS, versions: null }} />,
    );
    expect(html).toContain('Eventos del motor de señales');
    expect(html).toContain('Detenida por datos sin frescura.');
    expect(html).toContain(`${VERSION.slice(0, 19)}…`);
    expect(
      renderToStaticMarkup(
        <EventosDelMotorView
          state={{ kind: 'ready', data: { events: [], truncated: false }, versions: null }}
        />,
      ),
    ).toContain('Todavía no hay eventos');
  });
});

describe('las llamadas de las señales', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubFetch(responses: readonly (readonly [number, unknown])[]) {
    const requests: { readonly path: string; readonly init: RequestInit | undefined }[] = [];
    let index = 0;
    vi.stubGlobal('fetch', (path: string, init?: RequestInit) => {
      requests.push({ path, init });
      const [status, body] = responses[Math.min(index, responses.length - 1)] ?? [500, {}];
      index += 1;
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        }),
      );
    });
    return requests;
  }

  it('las lecturas: GET sin cuerpo ni token', async () => {
    for (const [call, path, body] of [
      [() => api.signalsEngine(), '/api/v1/senales/motor', ENGINE],
      [() => api.signals(), '/api/v1/senales', SIGNALS],
      [() => api.signalsEngineEvents(), '/api/v1/senales/eventos', EVENTS],
      [
        () => api.strategyEngineLog(VERSION),
        `/api/v1/estrategias/${encodeURIComponent(VERSION)}/registro`,
        LOG,
      ],
    ] as const) {
      const requests = stubFetch([[200, body]]);
      await expect(call()).resolves.toEqual(body);
      expect(requests[0]?.path).toBe(path);
      expect(requests[0]?.init?.method).toBe('GET');
      expect(JSON.stringify(requests[0]?.init?.headers ?? {})).not.toMatch(/csrf/iu);
      expect(requests[0]?.init?.body).toBeUndefined();
    }
    stubFetch([[200, { ...SIGNALS, signals: [EMITTED, OMITTED] }]]);
    await expect(api.signals()).rejects.toMatchObject({ failure: { code: 'unexpected' } });
  });

  it('la acción: pide el token CSRF y lo manda con su cuerpo; un rechazo llega con su motivo', async () => {
    const csrf = 'c'.repeat(64);
    const requests = stubFetch([
      [200, { csrf_token: csrf }],
      [200, PAUSED],
    ]);
    await expect(api.actOnStrategy(VERSION, { action: 'pause', text: null })).resolves.toEqual(
      PAUSED,
    );
    expect(requests.map((item) => `${item.init?.method ?? ''} ${item.path}`)).toEqual([
      'GET /api/v1/sesion',
      `POST /api/v1/estrategias/${encodeURIComponent(VERSION)}/accion`,
    ]);
    expect(requests[1]?.init?.headers).toEqual({
      'content-type': 'application/json',
      'x-csrf-token': csrf,
    });
    expect(JSON.parse(requests[1]?.init?.body as string)).toEqual({ action: 'pause', text: null });
    stubFetch([
      [200, { csrf_token: csrf }],
      [
        422,
        {
          error: {
            code: 'action_rejected',
            request_id: '00000000-0000-4000-8000-000000000001',
            reason: 'integrity_pending',
          },
        },
      ],
    ]);
    const failure = await api.actOnStrategy(VERSION, { action: 'resume', text: 'Volvió.' }).then(
      () => null,
      (error: unknown) => (error as { failure: Parameters<typeof describeFailure>[0] }).failure,
    );
    expect(failure).toMatchObject({ code: 'action_rejected', actionReason: 'integrity_pending' });
    expect(failure === null ? '' : describeFailure(failure)).toContain('incidente de integridad');
  });
});
