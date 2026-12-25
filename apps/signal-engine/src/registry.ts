import {
  canonicalJson,
  deriveEvidenceReportId,
  deriveStrategyVersionId,
  EVALUATION_LIVE_SYMBOLS,
  evidenceReportSchema,
  strategyDefinitionSchema,
  type EvidenceReport,
  type StrategyDefinition,
} from '@buoh/contracts';
import type { Pool } from 'pg';

import type { ApiAction } from './version.js';

/**
 * El registro de estrategias de la API, como lo lee el motor cada 10 s (ADR-0026 §2 y §4; precisión
 * del PR 3b2 de su §13), con el rol del motor y `SELECT` en `buoh_api`: cada versión en `shadow`, con
 * su definición y los eventos de su ciclo de vida, y el informe de evidencia de la versión congelada
 * de la que viene (`strategy_oos_tests`), que da su identidad, sus supuestos de ejecución y su
 * ventana fuera de muestra. Solo lee.
 */

const API_SCHEMA = 'buoh_api';
const LIVE_SYMBOLS: ReadonlySet<string> = new Set(EVALUATION_LIVE_SYMBOLS);

/** Un evento del ciclo de vida de una versión en `shadow` (ADR-0022 §10). */
export interface LifecycleEvent {
  readonly event_id: string;
  readonly state: 'active' | 'draft' | 'paused' | 'retired' | 'reviewed';
  readonly actor: 'account' | 'research_engine' | 'system';
  readonly recorded_at_utc: string;
  readonly audit_event_id: string;
}

/** Una versión en `shadow` del registro, con sus eventos en su orden de escritura. */
export interface RegistryVersion {
  readonly account_id: string;
  readonly version_id: string;
  readonly definition_jcs: string;
  readonly promoted_from_version_id: string;
  readonly events: readonly LifecycleEvent[];
}

/** El informe de evidencia de una versión congelada, en JCS, con su identidad. */
export interface StoredEvidence {
  readonly report_id: string;
  readonly report_jcs: string;
}

export interface StrategyRegistry {
  /** Las versiones en `shadow`, en el orden de su registro. */
  shadowVersions(): Promise<readonly RegistryVersion[]>;
  /** El informe de la prueba fuera de muestra de una versión congelada, o `null` si no lo tiene. */
  evidence(accountId: string, versionId: string): Promise<StoredEvidence | null>;
}

/** Lo que el motor aplica de un evento del ciclo de vida posterior a la activación (§4). */
export type RegistryAction = ApiAction &
  (
    | { readonly kind: 'pause'; readonly cause: 'drift' | 'owner_pause' }
    | { readonly kind: 'resume' | 'retirement' }
  );

/**
 * La acción de un evento posterior a la activación (ADR-0022 §10 y ADR-0026 §4): `paused` de la
 * cuenta es la pausa del propietario, y del sistema, la pausa por deriva (ADR-0025 §9); `active`,
 * una reanudación, tras una pausa o tras una detención del motor; `retired`, la retirada. Cualquier
 * otro no es de una versión en `shadow`, y da `null`.
 */
export function actionOf(event: LifecycleEvent): RegistryAction | null {
  const common = {
    api_recorded_at_utc: event.recorded_at_utc,
    lifecycle_event_id: event.event_id,
  };
  switch (event.state) {
    case 'paused':
      return {
        ...common,
        cause: event.actor === 'system' ? 'drift' : 'owner_pause',
        kind: 'pause',
      };
    case 'active':
      return { ...common, kind: 'resume' };
    case 'retired':
      return { ...common, kind: 'retirement' };
    case 'draft':
    case 'reviewed':
      return null;
  }
}

/** Lo que el motor necesita de una versión para activarla, comprobado (§2). */
export interface ActivationSource {
  readonly definition: StrategyDefinition;
  /** Su primer evento, `active`, de la cuenta: la aprobación del propietario. */
  readonly approval: LifecycleEvent;
  readonly report: EvidenceReport;
  readonly report_id: string;
}

export type ActivationRejection =
  'definition_mismatch' | 'evidence_missing' | 'evidence_mismatch' | 'not_activable';

/**
 * Comprueba lo registrado de una versión en `shadow` antes de activarla: su definición es la de su
 * identidad, de ticks de un símbolo en vivo, en `shadow`, y viene de su versión congelada; su primer
 * evento es su aprobación, `active`, de la cuenta; y el informe es el de su evaluación, con su
 * identidad, aprobable (`passed` o `demonstration`). Da el motivo si algo no cuadra.
 */
export function checkActivation(
  version: RegistryVersion,
  evidence: StoredEvidence | null,
): ActivationSource | { readonly rejected: ActivationRejection } {
  let definition: StrategyDefinition;
  try {
    definition = strategyDefinitionSchema.parse(JSON.parse(version.definition_jcs));
  } catch {
    return { rejected: 'definition_mismatch' };
  }
  const promoted = definition.promoted_from;
  if (promoted === null) {
    return { rejected: 'definition_mismatch' };
  }
  if (
    canonicalJson(definition) !== version.definition_jcs ||
    deriveStrategyVersionId(definition) !== version.version_id ||
    definition.execution_mode !== 'shadow' ||
    promoted.version_id !== version.promoted_from_version_id ||
    definition.responsible !== version.account_id
  ) {
    return { rejected: 'definition_mismatch' };
  }
  const approval = version.events[0];
  if (
    approval?.state !== 'active' ||
    approval.actor !== 'account' ||
    definition.market.data !== 'ticks' ||
    !LIVE_SYMBOLS.has(definition.market.symbol)
  ) {
    return { rejected: 'not_activable' };
  }
  if (evidence === null) {
    return { rejected: 'evidence_missing' };
  }
  let report: EvidenceReport;
  try {
    report = evidenceReportSchema.parse(JSON.parse(evidence.report_jcs));
  } catch {
    return { rejected: 'evidence_mismatch' };
  }
  if (
    canonicalJson(report) !== evidence.report_jcs ||
    deriveEvidenceReportId(report) !== evidence.report_id ||
    report.version_id !== version.promoted_from_version_id ||
    report.evaluation_id !== promoted.evaluation_id ||
    (report.outcome !== 'passed' && report.outcome !== 'demonstration')
  ) {
    return { rejected: 'evidence_mismatch' };
  }
  return { approval, definition, report, report_id: evidence.report_id };
}

/** El registro sobre PostgreSQL, con el rol del motor. */
export class PostgresStrategyRegistry implements StrategyRegistry {
  readonly #pool: Pick<Pool, 'query'>;

  constructor(pool: Pick<Pool, 'query'>) {
    this.#pool = pool;
  }

  async shadowVersions(): Promise<readonly RegistryVersion[]> {
    const { rows } = await this.#pool.query<{
      account_id: string;
      version_id: string;
      definition_jcs: string;
      promoted_from_version_id: string;
      event_id: string;
      state: LifecycleEvent['state'];
      actor: LifecycleEvent['actor'];
      recorded_at_utc: string;
      audit_event_id: string;
    }>(
      `SELECT v.account_id::text AS account_id, v.version_id, v.definition_jcs,
              v.promoted_from_version_id, e.event_id::text AS event_id, e.state, e.actor,
              e.recorded_at_utc, e.audit_event_id::text AS audit_event_id
         FROM ${API_SCHEMA}.strategy_versions v
         JOIN ${API_SCHEMA}.strategy_lifecycle_events e USING (account_id, version_id)
        WHERE v.execution_mode = 'shadow'
        ORDER BY v.write_order, e.write_order`,
    );
    const versions = new Map<string, RegistryVersion & { events: LifecycleEvent[] }>();
    for (const row of rows) {
      const key = `${row.account_id}:${row.version_id}`;
      let version = versions.get(key);
      if (version === undefined) {
        version = {
          account_id: row.account_id,
          definition_jcs: row.definition_jcs,
          events: [],
          promoted_from_version_id: row.promoted_from_version_id,
          version_id: row.version_id,
        };
        versions.set(key, version);
      }
      version.events.push({
        actor: row.actor,
        audit_event_id: row.audit_event_id,
        event_id: row.event_id,
        recorded_at_utc: row.recorded_at_utc,
        state: row.state,
      });
    }
    return [...versions.values()];
  }

  async evidence(accountId: string, versionId: string): Promise<StoredEvidence | null> {
    const { rows } = await this.#pool.query<StoredEvidence>(
      `SELECT report_id, report_jcs FROM ${API_SCHEMA}.strategy_oos_tests
        WHERE account_id = $1 AND version_id = $2`,
      [accountId, versionId],
    );
    return rows[0] ?? null;
  }
}
