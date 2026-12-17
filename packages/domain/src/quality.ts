import {
  marketTickSchema,
  sourceEventSchema,
  validateConditionCausality,
  type DataQualityIncident,
  type MarketTick,
  type OperationalConditionEvent,
  type SourceEvent,
} from '@buoh/contracts';

import {
  applyConnectionClosed,
  applyConnectionOpened,
  applyHistoryRecovery,
  applyTickContinuity,
  applyTickWatermark,
  assertProvenance,
  buildIncident,
  emptyRuleState,
  pendingGapOf,
  pendingGapsOf,
  sourceEventKey,
  type IncidentBody,
  type PendingGap,
  type RuleSink,
} from './derivation-rules.js';
import { historyFrameOf, historyTicksOf, type HistoryFrame } from './history-ticks.js';
import { normalizeRawFrame, type UnflaggedTick } from './normalizer.js';
import { derivationThresholds, type PipelineProfile } from './profile.js';

export {
  DERIVABLE_INCIDENT_SEVERITY,
  RESOLUTION_REASONS,
  type PendingGap,
} from './derivation-rules.js';

type IncidentType = DataQualityIncident['incident_type'];

export interface DerivedMarketData {
  /** Condiciones en orden de reducer: `occurred_at_utc`, `condition_event_id`. */
  readonly conditions: OperationalConditionEvent[];
  /** Incidencias en orden canónico: `observed_at_utc`, `incident_type`, `incident_id`. */
  readonly incidents: DataQualityIncident[];
  /** Tipos cuya última acción es `opened`, únicos y ordenados. */
  readonly openConditionTypes: string[];
  /** Huecos pendientes, uno por símbolo de `pendingContinuitySymbols`, en el mismo orden. */
  readonly pendingGaps: PendingGap[];
  /**
   * Símbolos cuya continuidad tras una pérdida de conexión aún no está demostrada: ni la separación
   * respecto del high-watermark quedó dentro de `maximum_event_gap_ms` (un perfil de medición no lo
   * tiene) ni existe todavía un `HistoryRecoveryResult` que la decida. No produce incidencia; impide
   * reportar `healthy`.
   */
  readonly pendingContinuitySymbols: string[];
  /** Ticks en orden canónico: `event_time_utc`, `tick_fingerprint_sha256`, `observation_id`. */
  readonly ticks: MarketTick[];
}

interface ObservedTick {
  readonly order: number;
  readonly tick: UnflaggedTick;
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

/** La clave de las marcas de un tick: su observación y su hora (ADR-0020 §3). */
function tickKey(tick: Pick<UnflaggedTick, 'event_time_utc' | 'observation_id'>): string {
  return JSON.stringify([tick.observation_id, tick.event_time_utc]);
}

/**
 * Si un resultado decide el hueco pendiente de su símbolo con el rango exacto que pide la sesión:
 * su inicio + 1 ms y su fin − 1 ms (`pendingGapOf`; ADR-0020 §3). `pending` es la continuidad
 * pendiente antes de aplicarlo.
 */
export function resolvesExactly(
  event: { from_event_time_utc: string; symbol: string; to_event_time_utc: string },
  pending: Parameters<typeof pendingGapOf>[1] | undefined,
): boolean {
  if (pending?.end === undefined) {
    return false;
  }
  const gap = pendingGapOf(event.symbol, pending);
  return (
    event.from_event_time_utc === gap.from_event_time_utc &&
    event.to_event_time_utc === gap.to_event_time_utc
  );
}

// Orden canónico de ticks, incidencias y condiciones del dataset. contracts lo vuelve a comprobar
// con sus propios comparadores: dataset-consistency.ts para ticks e incidencias y conditions.ts para
// condiciones. Deben coincidir con estos (estado-del-codigo D-06 y D-13).
function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Orden de los ticks de un dataset; lo reutilizan las reglas de los lotes (`batch-series.ts`). */
export function compareTicks(left: MarketTick, right: MarketTick): number {
  return (
    compareStrings(left.event_time_utc, right.event_time_utc) ||
    compareStrings(left.tick_fingerprint_sha256, right.tick_fingerprint_sha256) ||
    compareStrings(left.observation_id, right.observation_id)
  );
}

/** Orden de las incidencias de un dataset; lo reutilizan las reglas de los lotes. */
export function compareIncidents(left: DataQualityIncident, right: DataQualityIncident): number {
  return (
    compareStrings(left.observed_at_utc, right.observed_at_utc) ||
    compareStrings(left.incident_type, right.incident_type) ||
    compareStrings(left.incident_id, right.incident_id)
  );
}

function compareConditions(
  left: OperationalConditionEvent,
  right: OperationalConditionEvent,
): number {
  return (
    compareStrings(left.occurred_at_utc, right.occurred_at_utc) ||
    compareStrings(left.condition_event_id, right.condition_event_id)
  );
}

/**
 * Motor puro de normalización y calidad (reglas 1.0.0, 2.0.0, 3.0.0 y 5.0.0).
 *
 * Recorre los source events en orden de observación persistido y produce ticks, incidencias
 * derivables y eventos de condición. Solo usa source events, esquema, perfil y versiones; no lee
 * reloj, red, aleatoriedad ni artefactos derivados previos, por lo que replay recompone lo mismo.
 * Las reglas del high-watermark, la continuidad, las conexiones y los huecos son las de
 * `derivation-rules.ts`, que comparte con la derivación en pliegue del estado vivo (ADR-0017 §3).
 *
 * Con un perfil de medición deriva el estado vivo sin umbrales (ADR-0015 §2): sin `delivery_delayed`,
 * y con la continuidad tras un cierre no pedido pendiente hasta que la decide la historia. Publicar
 * con él sigue prohibido (`buildDatasetPublication`).
 *
 * Con las reglas 3.0.0 y 5.0.0, un `HistoryRecoveryResult` `complete` que resuelve el hueco pendiente de esta
 * derivación con su rango exacto convierte en `MarketTick` los ticks de su historia
 * (`historyTicksOf`; ADR-0020 §3). Entran en la posición del resultado, en orden de tiempo, con
 * `duplicate_exact` y `source_time_conflict`, pero sin el high-watermark, la continuidad,
 * `out_of_order` ni `delivery_delayed`, y no son extremos de un hueco. Las marcas van con cada tick
 * (`observation_id` y `event_time_utc`), porque los de una página comparten el `observation_id` de
 * su frame. Con las 5.0.0, también un cierre pedido deja la continuidad pendiente, sin
 * `connection_lost` (ADR-0031 §2; `applyConnectionClosed`).
 */
export function deriveMarketData(
  segments: readonly (readonly unknown[])[],
  profile: PipelineProfile,
): DerivedMarketData {
  const { maximum_delivery_delay_ms: maximumDelay, maximum_event_gap_ms: maximumGap } =
    derivationThresholds(profile);
  const events: SourceEvent[] = segments.flat().map((event) => sourceEventSchema.parse(event));

  const incidents: DataQualityIncident[] = [];
  const conditions: OperationalConditionEvent[] = [];
  // Marcas por tick: su `observation_id` y su hora, porque los ticks de una página de historia
  // comparten el `observation_id` de su frame. Un tick del flujo es el único de su observación.
  const flags = new Map<string, Set<IncidentType>>();
  const streamTickKeys = new Map<string, string>();
  const observedTicks: ObservedTick[] = [];
  const historyTicks: UnflaggedTick[] = [];
  const historyFrames = new Map<string, HistoryFrame[]>();
  const firstByFingerprint = new Map<string, string>();
  const firstByEventTime = new Map<string, { fingerprint: string; observationId: string }>();
  const state = emptyRuleState();
  const sink: RuleSink = {
    condition: (condition) => conditions.push(condition),
    incident: (incident) => incidents.push(incident),
  };

  const addFlag = (key: string, type: IncidentType) => {
    const set = flags.get(key) ?? new Set<IncidentType>();
    set.add(type);
    flags.set(key, set);
  };

  const emitIncident = (body: IncidentBody) => {
    incidents.push(buildIncident(profile, body));
  };

  /**
   * `duplicate_exact` y `source_time_conflict` de un tick, del flujo o de la historia, contra los
   * anteriores. Las incidencias citan la observación (el frame), y la evidencia dice qué tick.
   */
  const checkIdentity = (tick: UnflaggedTick, key: string) => {
    const observationId = tick.observation_id;
    const fingerprint = tick.tick_fingerprint_sha256;
    const common = {
      observed_at_utc: tick.received_at_utc,
      observed_ref: observationId,
      symbol: tick.symbol,
    };

    // duplicate_exact: fingerprint igual a una observación previa del dataset.
    const firstWithFingerprint = firstByFingerprint.get(fingerprint);
    if (firstWithFingerprint === undefined) {
      firstByFingerprint.set(fingerprint, observationId);
    } else {
      emitIncident({
        ...common,
        evidence: { tick_fingerprint_sha256: fingerprint },
        incident_type: 'duplicate_exact',
        related_refs: [firstWithFingerprint],
      });
      addFlag(key, 'duplicate_exact');
    }

    // source_time_conflict: misma fuente+símbolo+tiempo con fingerprint distinto de la primera
    // observación de ese instante.
    const timeKey = JSON.stringify([tick.source, tick.symbol, tick.event_time_utc]);
    const reference = firstByEventTime.get(timeKey);
    if (reference === undefined) {
      firstByEventTime.set(timeKey, { fingerprint, observationId });
    } else if (reference.fingerprint !== fingerprint) {
      emitIncident({
        ...common,
        evidence: {
          event_time_utc: tick.event_time_utc,
          tick_fingerprints: sortedUnique([fingerprint, reference.fingerprint]),
        },
        incident_type: 'source_time_conflict',
        related_refs: [reference.observationId],
      });
      addFlag(key, 'source_time_conflict');
    }
  };

  const onRawFrame = (event: Extract<SourceEvent, { kind: 'raw_source_frame' }>, order: number) => {
    const result = normalizeRawFrame(event, profile);
    if (!result.ok && result.reason === 'non_tick') {
      // Reglas 2.0.0: mensaje que no es tick; queda en el log raw sin tick ni incidencia. Con las
      // 3.0.0, una respuesta `history` espera el resultado de su recuperación (ADR-0020 §3).
      if (profile.rules.history_ticks && result.msg_type === 'history') {
        const list = historyFrames.get(event.connection_id) ?? [];
        list.push(historyFrameOf(event));
        historyFrames.set(event.connection_id, list);
      }
      return;
    }
    if (!result.ok) {
      emitIncident({
        evidence: { raw_payload_sha256: event.raw_payload_sha256, reason: result.reason },
        incident_type: 'invalid_source_frame',
        observed_at_utc: event.received_at_utc,
        observed_ref: event.observation_id,
        related_refs: [],
        symbol: result.symbol,
      });
      return;
    }

    const { tick } = result;
    const key = tickKey(tick);
    streamTickKeys.set(tick.observation_id, key);
    observedTicks.push({ order, tick });
    checkIdentity(tick, key);

    const common = {
      observed_at_utc: tick.received_at_utc,
      observed_ref: tick.observation_id,
      symbol: tick.symbol,
    };

    // out_of_order: evento estrictamente anterior al high-watermark del símbolo.
    const watermark = applyTickWatermark(state, tick);
    if (watermark !== undefined) {
      emitIncident({
        ...common,
        evidence: { event_time_utc: tick.event_time_utc, high_watermark_utc: watermark.eventTime },
        incident_type: 'out_of_order',
        related_refs: [watermark.observationId],
      });
      addFlag(key, 'out_of_order');
    }

    applyTickContinuity(state, tick, maximumGap);

    // delivery_delayed: recepción menos evento supera el perfil. Sin umbral no se evalúa.
    const delay = Date.parse(tick.received_at_utc) - Date.parse(tick.event_time_utc);
    if (maximumDelay !== null && delay > maximumDelay) {
      emitIncident({
        ...common,
        evidence: { delay_ms: delay, maximum_delivery_delay_ms: maximumDelay },
        incident_type: 'delivery_delayed',
        related_refs: [],
      });
      addFlag(key, 'delivery_delayed');
    }
  };

  /**
   * Observaciones que delimitan el hueco entre las ya registradas: la de mayor tiempo anterior a
   * `from` y la de menor tiempo posterior a `to` (empates: la primera observada).
   */
  const gapBoundaries = (event: {
    from_event_time_utc: string;
    symbol: string;
    to_event_time_utc: string;
  }) => {
    let before: ObservedTick | undefined;
    let after: ObservedTick | undefined;
    for (const candidate of observedTicks) {
      const { tick } = candidate;
      if (tick.symbol !== event.symbol) {
        continue;
      }
      if (
        tick.event_time_utc < event.from_event_time_utc &&
        (before === undefined || tick.event_time_utc > before.tick.event_time_utc)
      ) {
        before = candidate;
      }
      if (
        tick.event_time_utc > event.to_event_time_utc &&
        (after === undefined || tick.event_time_utc < after.tick.event_time_utc)
      ) {
        after = candidate;
      }
    }
    return {
      ...(after === undefined ? {} : { after: after.tick.observation_id }),
      ...(before === undefined ? {} : { before: before.tick.observation_id }),
    };
  };

  const seenIds = new Set<string>();
  events.forEach((event, order) => {
    assertProvenance(event, profile);
    const id = sourceEventKey(event);
    if (seenIds.has(id)) {
      throw new TypeError(`ID de source event repetido: ${id}`);
    }
    seenIds.add(id);
    switch (event.kind) {
      case 'raw_source_frame':
        onRawFrame(event, order);
        break;
      case 'connection_closed':
        applyConnectionClosed(state, event, profile, sink);
        break;
      case 'connection_opened':
        applyConnectionOpened(state, event, profile, sink);
        break;
      case 'history_recovery_result': {
        const pendingBefore = state.pendingContinuity.get(event.symbol);
        const extremes = applyHistoryRecovery(state, event, profile, sink, () =>
          gapBoundaries(event),
        );
        if (extremes?.after !== undefined) {
          addFlag(streamTickKeys.get(extremes.after) ?? extremes.after, 'event_gap_unresolved');
        }
        if (profile.rules.history_ticks) {
          const frames = historyFrames.get(event.connection_id) ?? [];
          historyFrames.delete(event.connection_id);
          if (event.status === 'complete' && resolvesExactly(event, pendingBefore)) {
            for (const recovered of historyTicksOf(event, frames)) {
              historyTicks.push(recovered);
              checkIdentity(recovered, tickKey(recovered));
            }
          }
        }
        break;
      }
    }
  });

  const ticks = [...observedTicks.map(({ tick }) => tick), ...historyTicks]
    .map((tick) =>
      marketTickSchema.parse({
        ...tick,
        quality_flags: [...(flags.get(tickKey(tick)) ?? [])].sort(),
      }),
    )
    .sort(compareTicks);
  const orderedIncidents = incidents.toSorted(compareIncidents);
  const causality = validateConditionCausality({
    conditions: conditions.toSorted(compareConditions),
    incidents: orderedIncidents,
    sourceEvents: events,
  });
  const { pendingGaps, pendingSymbols } = pendingGapsOf(state.pendingContinuity);

  return {
    conditions: causality.conditions,
    incidents: orderedIncidents,
    openConditionTypes: causality.openConditionTypes,
    pendingContinuitySymbols: pendingSymbols,
    pendingGaps,
    ticks,
  };
}
