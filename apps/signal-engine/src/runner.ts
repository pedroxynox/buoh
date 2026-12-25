import { SHADOW_VERSIONS_MAX } from '@buoh/contracts';
import { failureReason } from '@buoh/market-data-worker/lectura';

import type { BatchFeed } from './batches.js';
import type { DatasetCatalog } from './datasets.js';
import {
  actionOf,
  checkActivation,
  type ActivationSource,
  type RegistryVersion,
  type StrategyRegistry,
} from './registry.js';
import {
  ALERT_REPEAT_MS,
  POLL_INTERVAL_MS,
  WriteFailedError,
  type ServiceAlert,
  type ShadowService,
} from './service.js';
import type { WarmupReader } from './warmup.js';

/**
 * Lo que corre el servicio del motor además de la captura (ADR-0026 §2; precisión del PR 3b2 de su
 * §13): el registro de estrategias cada 10 s, con la activación de cada versión nueva y las acciones
 * de las que ya sigue, y los logs de los lotes cada 30 s, en un solo bucle con las vueltas de la
 * captura, que el servicio hace de una en una.
 */

/** Cada cuánto se lee el registro de estrategias de la API (§2). */
export const REGISTRY_INTERVAL_MS = 10_000;

const iso = (ms: number): string => new Date(ms).toISOString();

/** Un aviso que no se repite con la misma causa antes de `ALERT_REPEAT_MS`. */
export function onceAMinute(
  alert: (alert: ServiceAlert) => void,
  now: () => number,
): (alert: ServiceAlert) => void {
  const last = new Map<string, { readonly reason: string; readonly atMs: number }>();
  return (item) => {
    const key = `${item.event}:${item.sequence ?? ''}`;
    const at = now();
    const known = last.get(key);
    if (known?.reason === item.reason && at - known.atMs < ALERT_REPEAT_MS) {
      return;
    }
    last.set(key, { atMs: at, reason: item.reason });
    alert(item);
  };
}

export interface RegistrySyncDeps {
  readonly registry: StrategyRegistry;
  readonly service: ShadowService;
  readonly batches: Pick<BatchFeed, 'caughtUp'>;
  readonly catalog: DatasetCatalog;
  readonly warmups: Pick<WarmupReader, 'prepare'>;
  readonly alert: (alert: ServiceAlert) => void;
}

/**
 * El registro de estrategias (ADR-0026 §2 y §4): de cada versión que el motor sigue, aplica en
 * orden los eventos de su ciclo de vida posteriores al último que aplicó; y activa cada versión en
 * `shadow` que no sigue y no está retirada, con su primer evento, la aprobación, y después sus
 * acciones. Una versión se activa con la secuencia de su símbolo y los logs de los lotes al día: si
 * el motor todavía no lee su símbolo, empieza a leerlo y la activa en una vuelta siguiente.
 */
export class RegistrySync {
  readonly #deps: RegistrySyncDeps;

  constructor(deps: RegistrySyncDeps) {
    this.#deps = deps;
  }

  async sync(): Promise<void> {
    const { alert, registry, service } = this.#deps;
    if (service.restarting) {
      return;
    }
    let versions: readonly RegistryVersion[];
    try {
      versions = await registry.shadowVersions();
    } catch (error) {
      alert({
        event: 'shadow_registry_read_failed',
        reason: failureReason(error),
        sequence: null,
      });
      return;
    }
    for (const version of versions) {
      const last = service.versionLifecycle().get(version.version_id);
      if (last === undefined) {
        if (version.events.at(-1)?.state === 'retired') {
          continue;
        }
        if (!(await this.activate(version))) {
          continue;
        }
      }
      await this.applyActions(version);
    }
  }

  /** Los eventos posteriores al último que aplicó la versión, en orden. */
  private async applyActions(version: RegistryVersion): Promise<void> {
    const { service } = this.#deps;
    const last = service.versionLifecycle().get(version.version_id);
    const index = version.events.findIndex((event) => event.event_id === last);
    if (last === undefined || index < 0) {
      return;
    }
    for (const event of version.events.slice(index + 1)) {
      const action = actionOf(event);
      if (action !== null) {
        await service.applyAction(version.version_id, action);
      }
      if (action?.kind === 'retirement') {
        return;
      }
    }
  }

  /** Activa la versión; da si quedó activa. */
  private async activate(version: RegistryVersion): Promise<boolean> {
    const { alert, batches, registry, service } = this.#deps;
    const fail = (reason: string) => {
      alert({ event: 'shadow_activation_failed', reason, sequence: version.version_id });
      return false;
    };
    let checked: ActivationSource | { readonly rejected: string };
    let schema: string | null;
    try {
      checked = checkActivation(
        version,
        await registry.evidence(version.account_id, version.promoted_from_version_id),
      );
      if ('rejected' in checked) {
        return fail(checked.rejected);
      }
      const symbol = checked.definition.market.symbol;
      if (!service.follows(symbol)) {
        service.follow(symbol);
        return false;
      }
      if (!service.caughtUp(symbol) || !batches.caughtUp()) {
        return false;
      }
      if (service.versionLifecycle().size >= SHADOW_VERSIONS_MAX) {
        // El motor sigue como mucho 10 versiones (§1), y la API no promueve una undécima.
        return fail('shadow_limit');
      }
      schema = await this.evaluationSchema(checked);
    } catch (error) {
      return fail(failureReason(error));
    }
    if (schema === null) {
      return fail('evaluation_schema_unknown');
    }
    try {
      await this.activateChecked(checked, schema);
      return true;
    } catch (error) {
      if (error instanceof WriteFailedError) {
        throw error;
      }
      // El código de `WarmupError`, el de la lectura de una parte (`BacktestError`) o el de
      // PostgreSQL o R2, sin su mensaje.
      return fail(failureReason(error));
    }
  }

  private async activateChecked(source: ActivationSource, schema: string): Promise<void> {
    const { definition, approval, report } = source;
    const windows = report.pre_registration.windows;
    // El arranque, como en la prueba fuera de muestra: el mayor de 7 días y el arranque mínimo
    // (ADR-0025 §7), que fijó la congelación en su registro previo.
    const span =
      Date.parse(windows.out_of_sample.from_utc) -
      Date.parse(windows.out_of_sample_indicators_from_utc);
    const indicatorsFromMs = Date.parse(approval.recorded_at_utc) - span;
    await this.#deps.service.activateWith(definition.market.symbol, async (point) => {
      const warmup = await this.#deps.warmups.prepare(definition, indicatorsFromMs, {
        batches: point.batches,
        position: point.position,
      });
      return {
        activation: {
          api_recorded_at_utc: approval.recorded_at_utc,
          context: {
            definition,
            evidence: {
              approval_audit_event_id: approval.audit_event_id,
              report_id: source.report_id,
            },
            source_schema_sha256: schema,
          },
          lifecycle_event_id: approval.event_id,
          prelude: warmup.prelude,
          start: {
            execution: {
              cost_scale: '1',
              latency_ms: report.pre_registration.execution.latency_ms,
            },
            indicators_from_utc: iso(indicatorsFromMs),
          },
        },
        atLeastMs: warmup.recordsUntilMs,
        items: warmup.items,
      };
    });
  }

  /**
   * El esquema de fuente de la evaluación (precisión del PR 3b2): el de los datasets de la captura de
   * su símbolo que tocan su ventana fuera de muestra, `[desde, hasta)`, si es uno solo; si no, `null`.
   */
  private async evaluationSchema(source: ActivationSource): Promise<string | null> {
    const window = source.report.pre_registration.windows.out_of_sample;
    const fromMs = Date.parse(window.from_utc);
    const toMs = Date.parse(window.to_utc);
    const schemas = new Set(
      (await this.#deps.catalog.published([source.definition.market.symbol]))
        .filter(
          (dataset) =>
            dataset.event_from_ms !== null &&
            dataset.event_to_ms !== null &&
            dataset.event_from_ms < toMs &&
            dataset.event_to_ms >= fromMs,
        )
        .map((dataset) => dataset.source_schema_sha256),
    );
    return schemas.size === 1 ? ([...schemas][0] ?? null) : null;
  }
}

export interface ShadowRunnerDeps {
  readonly service: ShadowService;
  readonly registry: Pick<RegistrySync, 'sync'>;
  readonly batches: Pick<BatchFeed, 'sync'>;
  readonly now: () => number;
  readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly held: () => boolean;
  readonly alert: (alert: ServiceAlert) => void;
}

/**
 * El bucle del servicio (§2 y §5): cada vuelta de la captura, cada `POLL_INTERVAL_MS` o seguidas
 * mientras alguna secuencia se pone al día; los logs de los lotes cada `BATCH_INTERVAL_MS` y el
 * registro cada `REGISTRY_INTERVAL_MS`, los dos fuera del reinicio. Al abortarse `signal`, termina la
 * vuelta en curso y para el servicio, que guarda su estado. Sin el bloqueo, termina sin escribir más.
 */
export class ShadowRunner {
  readonly #deps: ShadowRunnerDeps;

  constructor(deps: ShadowRunnerDeps) {
    this.#deps = deps;
  }

  async run(
    signal: AbortSignal,
    intervals: { readonly batchMs: number; readonly registryMs: number },
  ): Promise<'lock_lost' | 'stopped'> {
    const { alert, batches, held, now, registry, service, sleep } = this.#deps;
    let nextBatch = 0;
    let nextRegistry = 0;
    const guarded = async (task: () => Promise<void>) => {
      try {
        await task();
      } catch (error) {
        if (!(error instanceof WriteFailedError)) {
          throw error;
        }
        alert({ event: 'shadow_write_failed', reason: error.reason, sequence: null });
      }
    };
    while (!signal.aborted) {
      if (!held()) {
        return 'lock_lost';
      }
      if (!service.restarting && now() >= nextBatch) {
        nextBatch = now() + intervals.batchMs;
        await guarded(() => batches.sync());
      }
      if (!service.restarting && now() >= nextRegistry) {
        nextRegistry = now() + intervals.registryMs;
        await guarded(() => registry.sync());
      }
      if ((await service.step()) === 'caught_up') {
        await sleep(POLL_INTERVAL_MS, signal);
      }
    }
    if (!held()) {
      return 'lock_lost';
    }
    await service.stop();
    return 'stopped';
  }
}
