import { readFileSync } from 'node:fs';

import {
  canonicalJson,
  deriveStrategyVersionId,
  SHADOW_MANUAL_STOP_CAUSES,
  type ShadowInput,
  type StrategyDefinition,
} from '@buoh/contracts';
import { EVALUATOR_MANUAL_STOP_CAUSES, prepareHost } from '@buoh/strategy-sdk';
import { describe, expect, it } from 'vitest';

import { batchHostInput, ShadowEngine, type EngineSnapshot } from '../src/index.js';
import {
  actionOf,
  checkActivation,
  RegistrySync,
  ShadowRunner,
  ShadowService,
  type DatasetCatalog,
  type LifecycleEvent,
  type PublishedDataset,
  type RegistryVersion,
  type ServiceAlert,
  type StoredEvidence,
  type StrategyRegistry,
  type WarmupPoint,
} from '../src/servicio.js';
import {
  A,
  at,
  dayRecords,
  definition,
  engineWith,
  Log,
  must,
  PROFILE,
  ticks,
} from './support/engine.js';
import { MemoryLogs } from './support/logs.js';
import { MemoryStore } from './support/service.js';

/**
 * El registro de estrategias que lee el motor (ADR-0026 §2 y §4; PR 3b2 de su §13): qué evento del
 * ciclo de vida es cada acción, las comprobaciones antes de activar una versión, la activación con
 * su informe de evidencia y su arranque, y las pausas, las reanudaciones y la retirada en su orden.
 * Los informes son los de los vectores de `test-vectors/evaluation-oos/v1`, sintéticos. Sin red ni
 * base.
 */

interface VectorCase {
  readonly expected: { readonly report: Record<string, unknown>; readonly report_id: string };
}
const cases = (
  JSON.parse(
    readFileSync(
      new URL('../../../test-vectors/evaluation-oos/v1/oos.json', import.meta.url),
      'utf8',
    ),
  ) as { cases: VectorCase[] }
).cases;

/** El informe del caso `index` de los vectores, con su identidad, como lo guarda la API. */
function evidenceOf(index: number): StoredEvidence & { readonly report: Record<string, unknown> } {
  const { report, report_id } = must(cases[index]).expected;
  return { report, report_id, report_jcs: canonicalJson(report as never) };
}

const PASSED = evidenceOf(1);
const FAILED = evidenceOf(0);

/** La versión de `shadow` que sale de la versión congelada del informe. */
function shadowDefinition(report = PASSED.report): StrategyDefinition {
  return {
    ...definition(),
    execution_mode: 'shadow',
    promoted_from: {
      evaluation_id: String(report['evaluation_id']),
      version_id: String(report['version_id']),
    },
  };
}

let ids = 0;
function event(
  state: LifecycleEvent['state'],
  recordedAt: string,
  actor: LifecycleEvent['actor'] = 'account',
): LifecycleEvent {
  ids += 1;
  return {
    actor,
    audit_event_id: `019b76da-a800-7000-8000-${(0xa000 + ids).toString(16).padStart(12, '0')}`,
    event_id: `019b76da-a800-7000-8000-${(0xe000 + ids).toString(16).padStart(12, '0')}`,
    recorded_at_utc: recordedAt,
    state,
  };
}

function versionOf(
  strategy: StrategyDefinition,
  events: readonly LifecycleEvent[],
): RegistryVersion & { events: LifecycleEvent[] } {
  return {
    account_id: strategy.responsible,
    definition_jcs: canonicalJson(strategy),
    events: [...events],
    promoted_from_version_id: must(strategy.promoted_from).version_id,
    version_id: deriveStrategyVersionId(strategy),
  };
}

class MemoryRegistry implements StrategyRegistry {
  versions: (RegistryVersion & { events: LifecycleEvent[] })[] = [];
  readonly reports = new Map<string, StoredEvidence>();
  fail = false;

  shadowVersions(): Promise<readonly RegistryVersion[]> {
    return this.fail
      ? Promise.reject(Object.assign(new Error('sin base en dpg-x'), { code: '57P01' }))
      : Promise.resolve(this.versions);
  }

  evidence(_accountId: string, versionId: string): Promise<StoredEvidence | null> {
    return Promise.resolve(this.reports.get(versionId) ?? null);
  }
}

/** Un dataset de R_100 que toca la ventana fuera de muestra de los informes, con su esquema. */
function liveDataset(schema = PROFILE.source_schema_sha256): PublishedDataset {
  return {
    dataset_id: `sha256:${'d'.repeat(64)}`,
    event_from_ms: Date.parse('2027-01-01T00:00:00.000Z'),
    event_to_ms: Date.parse('2027-01-02T00:00:00.000Z'),
    first_segment: 0,
    last_segment: 0,
    log_number: 9,
    manifest: {
      manifest_document_sha256: 'a'.repeat(64),
      manifest_key: 'datasets/manifests/x.json',
      manifest_object_bytes_sha256: 'b'.repeat(64),
    },
    published_at_ms: Date.parse('2027-01-02T06:00:00.000Z'),
    quality_profile_sha256: PROFILE.quality_profile_sha256,
    sequence: 'R_100',
    source_schema_sha256: schema,
  };
}

async function setup(store = new MemoryStore()) {
  const logs = new MemoryLogs();
  const log = new Log('019b76da-a800-7000-8000-1', 'R_100').opened(A, null, at(0, 500));
  ticks(log, A, 1, 30);
  logs.add('R_100', 1, log.events);
  const alerts: ServiceAlert[] = [];
  const clock = { ms: Date.parse(at(31)) };
  const service = await ShadowService.open({
    alert: (alert) => alerts.push(alert),
    capture: logs,
    held: () => true,
    now: () => clock.ms,
    store,
  });
  const registry = new MemoryRegistry();
  const datasets: PublishedDataset[] = [liveDataset()];
  const catalog: DatasetCatalog = {
    published: (sequences) =>
      Promise.resolve(datasets.filter((item) => sequences.includes(item.sequence))),
  };
  const batches = { ready: true, caughtUp: () => batches.ready };
  const prepared: { fromMs: number; point: WarmupPoint }[] = [];
  const sync = new RegistrySync({
    alert: (alert) => alerts.push(alert),
    batches,
    catalog,
    registry,
    service,
    warmups: {
      prepare: (strategy, fromMs, point) => {
        prepared.push({ fromMs, point });
        return Promise.resolve({
          items: (async function* () {
            // Sin arranque: la prueba es del registro.
          })(),
          prelude: prepareHost(strategy, dayRecords().map(batchHostInput)),
          recordsUntilMs: null,
        });
      },
    },
  });
  const catchUp = async () => {
    while ((await service.step()) === 'behind') {
      // Hasta ponerse al día.
    }
  };
  return { alerts, batches, catchUp, clock, datasets, prepared, registry, service, store, sync };
}

const inputs = (rows: readonly unknown[]) =>
  rows.flatMap((row) =>
    typeof row === 'object' && row !== null && 'input' in row ? [row as ShadowInput] : [],
  );

describe('actionOf (ADR-0022 §10 y ADR-0026 §4)', () => {
  it('paused de la cuenta es la pausa del propietario, y del sistema, la deriva; active reanuda; retired retira', () => {
    const at0 = '2026-01-01T00:00:01.000Z';
    expect(actionOf(event('paused', at0))).toMatchObject({ cause: 'owner_pause', kind: 'pause' });
    expect(actionOf(event('paused', at0, 'system'))).toMatchObject({
      cause: 'drift',
      kind: 'pause',
    });
    expect(actionOf(event('active', at0))).toMatchObject({ kind: 'resume' });
    expect(actionOf(event('retired', at0))).toMatchObject({ kind: 'retirement' });
    expect(actionOf(event('reviewed', at0, 'system'))).toBeNull();
    const item = event('paused', at0);
    expect(actionOf(item)).toMatchObject({
      api_recorded_at_utc: at0,
      lifecycle_event_id: item.event_id,
    });
  });
});

describe('las causas que levanta una reanudación (PR 5 de ADR-0026 §13)', () => {
  it('son las del evaluador que vuelven solo a mano: la API las mira al reanudar una versión active', () => {
    // La API admite reanudar una versión active solo si el motor la tiene detenida por una de
    // SHADOW_MANUAL_STOP_CAUSES, y el evaluador vacía las suyas al aplicar la reanudación.
    expect([...SHADOW_MANUAL_STOP_CAUSES].sort()).toEqual([...EVALUATOR_MANUAL_STOP_CAUSES].sort());
  });
});

describe('checkActivation (PR 3b2 de ADR-0026 §13)', () => {
  const strategy = shadowDefinition();
  const approved = versionOf(strategy, [event('active', at(31))]);

  it('acepta la versión de shadow de su informe aprobado, con su aprobación', () => {
    const checked = checkActivation(approved, PASSED);
    expect(checked).toMatchObject({ approval: approved.events[0], report_id: PASSED.report_id });
    const demonstration = evidenceOf(7);
    expect(
      checkActivation(
        versionOf(shadowDefinition(demonstration.report), approved.events),
        demonstration,
      ),
    ).not.toHaveProperty('rejected');
  });

  it('rechaza una definición que no es la de su identidad, un primer evento que no es la aprobación y un informe que falta, no es el suyo o no se aprueba', () => {
    expect(
      checkActivation({ ...approved, definition_jcs: `${approved.definition_jcs} ` }, PASSED),
    ).toEqual({
      rejected: 'definition_mismatch',
    });
    expect(
      checkActivation({ ...approved, version_id: `sha256:${'0'.repeat(64)}` }, PASSED),
    ).toEqual({ rejected: 'definition_mismatch' });
    expect(
      checkActivation({ ...approved, events: [event('active', at(31), 'system')] }, PASSED),
    ).toEqual({
      rejected: 'not_activable',
    });
    expect(
      checkActivation(
        { ...approved, events: [event('paused', at(31)), event('active', at(32))] },
        PASSED,
      ),
    ).toEqual({ rejected: 'not_activable' });
    // Una versión de shadow de otra congelada, con la misma evaluación: el informe no es el suyo.
    const other: StrategyDefinition = {
      ...strategy,
      promoted_from: {
        evaluation_id: must(strategy.promoted_from).evaluation_id,
        version_id: `sha256:${'7'.repeat(64)}`,
      },
    };
    expect(checkActivation(versionOf(other, approved.events), PASSED)).toEqual({
      rejected: 'evidence_mismatch',
    });
    expect(checkActivation(approved, null)).toEqual({ rejected: 'evidence_missing' });
    expect(checkActivation(approved, FAILED)).toEqual({ rejected: 'evidence_mismatch' });
    expect(checkActivation(approved, { ...PASSED, report_id: FAILED.report_id })).toEqual({
      rejected: 'evidence_mismatch',
    });
    expect(
      checkActivation(approved, { ...PASSED, report_jcs: JSON.stringify(PASSED.report, null, 1) }),
    ).toEqual({ rejected: 'evidence_mismatch' });
  });
});

describe('RegistrySync (PR 3b2 de ADR-0026 §13)', () => {
  it('empieza a leer el símbolo, y con su secuencia y los lotes al día, activa la versión con su informe y su arranque', async () => {
    const { alerts, batches, catchUp, prepared, registry, service, store, sync } = await setup();
    const strategy = shadowDefinition();
    const approval = event('active', at(31));
    registry.versions = [versionOf(strategy, [approval])];
    registry.reports.set(String(PASSED.report['version_id']), PASSED);
    await sync.sync();
    expect(service.follows('R_100')).toBe(true);
    expect(store.rows).toEqual([]);
    await catchUp();
    batches.ready = false;
    await sync.sync();
    expect(store.rows).toEqual([]);
    batches.ready = true;
    await sync.sync();
    expect(alerts).toEqual([]);
    const [activation] = inputs(store.rows);
    expect(activation).toMatchObject({
      api_recorded_at_utc: approval.recorded_at_utc,
      input: 'activation',
      lifecycle_event_id: approval.event_id,
      // El mayor de 7 días y el arranque mínimo, de su registro previo: aquí, 7 días.
      start: {
        execution: { cost_scale: '1', latency_ms: 1000 },
        indicators_from_utc: new Date(Date.parse(at(31)) - 7 * 86_400_000).toISOString(),
      },
    });
    // El arranque, desde el principio de los indicadores, hasta la posición de la secuencia.
    expect(prepared).toHaveLength(1);
    expect(must(prepared[0]).fromMs).toBe(Date.parse(at(31)) - 7 * 86_400_000);
    expect(must(prepared[0]).point.position).toMatchObject({ log_number: 1, segment_index: 0 });
    expect([...must(prepared[0]).point.batches.keys()].sort()).toEqual([
      'lotes_cotizaciones',
      'lotes_horarios',
    ]);
    expect(service.versionLifecycle().get(deriveStrategyVersionId(strategy))).toBe(
      approval.event_id,
    );
    const snapshot = must(store.states.at(-1)).snapshot.versions[0];
    expect(snapshot?.context).toMatchObject({
      evidence: { approval_audit_event_id: approval.audit_event_id, report_id: PASSED.report_id },
      source_schema_sha256: PROFILE.source_schema_sha256,
    });
  });

  it('aplica en su orden las pausas, las reanudaciones y la retirada, una vez, y no vuelve a activar una retirada', async () => {
    const { catchUp, registry, service, store, sync } = await setup();
    const strategy = shadowDefinition();
    const id = deriveStrategyVersionId(strategy);
    const version = versionOf(strategy, [event('active', at(31)), event('paused', at(32))]);
    registry.versions = [version];
    registry.reports.set(String(PASSED.report['version_id']), PASSED);
    await sync.sync();
    await catchUp();
    await sync.sync();
    expect(inputs(store.rows).map((row) => row.input)).toEqual(['activation', 'pause']);
    version.events.push(event('active', at(33)), event('paused', at(34), 'system'));
    await sync.sync();
    await sync.sync();
    expect(
      inputs(store.rows).map((row) => (row.input === 'pause' ? `pause:${row.cause}` : row.input)),
    ).toEqual(['activation', 'pause:owner_pause', 'resume', 'pause:drift']);
    version.events.push(event('retired', at(35)));
    await sync.sync();
    expect(service.versionLifecycle().has(id)).toBe(false);
    const rows = store.rows.length;
    await sync.sync();
    expect(store.rows).toHaveLength(rows);
    expect(inputs(store.rows).at(-1)?.input).toBe('retirement');
  });

  it('avisa sin activar sin informe, con un informe que no es el suyo, con dos esquemas en su ventana o si no lee el registro', async () => {
    const { alerts, catchUp, datasets, registry, service, store, sync } = await setup();
    const strategy = shadowDefinition();
    const frozen = String(PASSED.report['version_id']);
    registry.versions = [versionOf(strategy, [event('active', at(31))])];
    await sync.sync();
    registry.reports.set(frozen, FAILED);
    await sync.sync();
    registry.reports.set(frozen, PASSED);
    datasets.push({ ...liveDataset('e'.repeat(64)), dataset_id: `sha256:${'c'.repeat(64)}` });
    await sync.sync();
    await catchUp();
    await sync.sync();
    registry.fail = true;
    await sync.sync();
    const id = deriveStrategyVersionId(strategy);
    expect(alerts).toEqual([
      { event: 'shadow_activation_failed', reason: 'evidence_missing', sequence: id },
      { event: 'shadow_activation_failed', reason: 'evidence_mismatch', sequence: id },
      { event: 'shadow_activation_failed', reason: 'evaluation_schema_unknown', sequence: id },
      { event: 'shadow_registry_read_failed', reason: '57P01', sequence: null },
    ]);
    expect(store.rows).toEqual([]);
    expect(service.versionLifecycle().size).toBe(0);
  });
});

describe('RegistrySync tras un reinicio y con 10 versiones (PR 3b2 de ADR-0026 §13)', () => {
  it('tras una fila registrada que no sale igual, no vuelve a aplicar las acciones registradas después', async () => {
    const first = await setup();
    const strategy = shadowDefinition();
    const id = deriveStrategyVersionId(strategy);
    const resume = event('active', at(33));
    first.registry.versions = [
      versionOf(strategy, [event('active', at(31)), event('paused', at(32)), resume]),
    ];
    first.registry.reports.set(String(PASSED.report['version_id']), PASSED);
    await first.sync.sync();
    await first.catchUp();
    await first.sync.sync();
    expect(inputs(first.store.rows).map((row) => row.input)).toEqual([
      'activation',
      'pause',
      'resume',
    ]);
    // La fila de la pausa, registrada después del último estado, alterada en la base: el reinicio
    // deja de comparar ahí, y la reanudación no se vuelve a aplicar.
    const index = first.store.rows.findIndex((row) => 'input' in row && row.input === 'pause');
    first.store.rows[index] = { ...must(first.store.rows[index]), row_sha256: 'f'.repeat(64) };
    const second = await setup(first.store);
    second.registry.versions = first.registry.versions;
    second.registry.reports.set(String(PASSED.report['version_id']), PASSED);
    expect(second.service.versionLifecycle().get(id)).toBe(resume.event_id);
    const rows = first.store.rows.length;
    await second.sync.sync();
    expect(inputs(first.store.rows.slice(rows)).map((row) => row.input)).toEqual([]);
    expect(
      inputs(first.store.rows).filter(
        (row) => row.input === 'integrity' && row.failed_check === 'replayed_row',
      ),
    ).toHaveLength(1);
  });

  it('si la última acción registrada es la retirada, guarda el incidente y deja la versión retirada', () => {
    // En el servicio, la retirada se guarda con el estado, en la misma transacción; el núcleo la
    // trata igual si llega registrada después del estado guardado.
    const { engine, id } = engineWith();
    const saved = JSON.parse(JSON.stringify(engine.snapshot())) as EngineSnapshot;
    const pause = event('paused', at(2));
    engine.applyAction(
      id,
      { ...must(actionOf(pause)), kind: 'pause', cause: 'owner_pause' },
      Date.parse(at(2)),
    );
    const retirement = event('retired', at(3));
    engine.applyAction(
      id,
      { ...must(actionOf(retirement)), kind: 'retirement' },
      Date.parse(at(3)),
    );
    const registered = engine
      .takeOutput()
      .rows.map((row) =>
        'input' in row && row.input === 'pause' ? { ...row, row_sha256: 'f'.repeat(64) } : row,
      );
    const last = must(registered.at(-1));
    const restored = ShadowEngine.restore(saved, new Map([['R_100', PROFILE]]));
    restored.beginRestart(
      new Map([
        [
          id,
          {
            head: { last_row_sha256: last.row_sha256, next_number: last.chain_number + 1 },
            payloads: new Map(),
            rows: registered,
          },
        ],
      ]),
      Date.parse(at(4)),
    );
    restored.endRestart(Date.parse(at(3)), Date.parse(at(4)));
    const rows = restored.takeOutput().rows;
    // El incidente, después de la última fila registrada, y la detención que da, antes de retirarla.
    expect(rows.map((row) => ('input' in row ? row.input : row.decision))).toEqual([
      'integrity',
      'detener',
    ]);
    expect(rows[0]).toMatchObject({
      chain_number: last.chain_number + 1,
      failed_check: 'replayed_row',
    });
    expect(restored.versionLifecycle().has(id)).toBe(false);
    expect(restored.snapshot().versions).toEqual([]);
  });

  it('no activa una undécima versión: avisa con shadow_limit', async () => {
    const { alerts, catchUp, registry, service, sync } = await setup();
    const strategies = Array.from({ length: 11 }, (_, index) => ({
      ...shadowDefinition(),
      strategy_id: `limite-${String(index).padStart(2, '0')}`,
    }));
    registry.versions = strategies.map((item) => versionOf(item, [event('active', at(31))]));
    registry.reports.set(String(PASSED.report['version_id']), PASSED);
    await sync.sync();
    await catchUp();
    await sync.sync();
    expect(service.versionLifecycle().size).toBe(10);
    expect(alerts).toEqual([
      {
        event: 'shadow_activation_failed',
        reason: 'shadow_limit',
        sequence: deriveStrategyVersionId(must(strategies[10])),
      },
    ]);
  });
});

describe('ShadowRunner (PR 3b2 de ADR-0026 §13)', () => {
  it('corre la captura, los lotes cada 30 s y el registro cada 10 s, y al abortarse para y guarda el estado', async () => {
    const { clock, service, store } = await setup();
    const calls: string[] = [];
    const controller = new AbortController();
    let sleeps = 0;
    const result = await new ShadowRunner({
      alert: () => undefined,
      batches: { sync: () => Promise.resolve(void calls.push(`lotes:${String(clock.ms)}`)) },
      held: () => true,
      now: () => clock.ms,
      registry: { sync: () => Promise.resolve(void calls.push(`registro:${String(clock.ms)}`)) },
      service,
      sleep: (ms) => {
        sleeps += 1;
        clock.ms += ms;
        if (sleeps === 80) {
          controller.abort();
        }
        return Promise.resolve();
      },
    }).run(controller.signal, { batchMs: 30_000, registryMs: 10_000 });
    expect(result).toBe('stopped');
    const start = Date.parse(at(31));
    // 80 vueltas de 500 ms: los lotes en 0 y 30 s, y el registro en 0, 10, 20 y 30 s.
    expect(calls).toEqual([
      `lotes:${String(start)}`,
      `registro:${String(start)}`,
      `registro:${String(start + 10_000)}`,
      `registro:${String(start + 20_000)}`,
      `lotes:${String(start + 30_000)}`,
      `registro:${String(start + 30_000)}`,
    ]);
    expect(store.states).toHaveLength(1);
  });

  it('sin el bloqueo, termina sin escribir más', async () => {
    const { service, store } = await setup();
    const result = await new ShadowRunner({
      alert: () => undefined,
      batches: { sync: () => Promise.resolve() },
      held: () => false,
      now: () => 0,
      registry: { sync: () => Promise.resolve() },
      service,
      sleep: () => Promise.resolve(),
    }).run(new AbortController().signal, { batchMs: 30_000, registryMs: 10_000 });
    expect(result).toBe('lock_lost');
    expect(store.states).toEqual([]);
  });
});
