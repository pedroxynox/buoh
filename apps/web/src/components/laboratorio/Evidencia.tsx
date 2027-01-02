import type {
  EvidenceReport,
  StrategyDecisionRequest,
  StrategyEvidence,
  StrategyShadowReport,
  StrategyVersion,
} from '@buoh/contracts';
import {
  Badge,
  Callout,
  Card,
  EvidenceSourceBadge,
  MetricWithContext,
} from '@buoh/design-system/react';
import { formatUtc } from '@buoh/prototype-data';
import Link from 'next/link';
import { DataMeta } from '../Pieces';
import { focusOpener } from '../Ventana';
import { HelpLink } from './Ayuda';
import { isOwnerText } from './respuesta-evidencia';
import { centsText, drawdownText, netResultText, VARIANT_NAMES } from './textos-backtests';
import {
  assumptionsText,
  baselineText,
  bettingText,
  candleValidationText,
  completedText,
  confirmationText,
  confirmedOriginText,
  contextText,
  controlsText,
  dailySharpeText,
  decisionText,
  deflatedText,
  DEMONSTRATION_MARK,
  drawdownAgainstCap,
  familyPartText,
  frozenOutcomeText,
  frozenSummaryText,
  headline,
  isPromotable,
  LIMITATION_NAMES,
  MECHANISM_NAMES,
  neighborsText,
  promotionText,
  windowContext,
  windowPeriods,
} from './textos-evidencia';
import { intervalText, percentText, shortId } from './textos-motor';
import {
  basisText,
  drawdownRecountText,
  driftPausesText,
  latestTestText,
  proposesRetirement,
  shadowContext,
  shadowPendingReadyText,
  shadowRows,
  shadowSharpeText,
} from './textos-shadow';

/** Lo que se sabe del informe de la versión elegida: ninguno, leyendo, un fallo o la respuesta. */
export type EvidenceState =
  | { readonly kind: 'none' }
  | { readonly kind: 'loading'; readonly versionId: string }
  | {
      readonly kind: 'error';
      readonly versionId: string;
      readonly message: string;
      readonly unauthenticated: boolean;
    }
  | { readonly kind: 'ready'; readonly data: StrategyEvidence; readonly readAtUtc: string };

/**
 * Lo que se sabe de lo que liquidó en `shadow` la versión elegida (PR 7c de ADR-0026 §13): nada, en
 * una versión que no es de `shadow`, leyendo, un fallo o la respuesta.
 */
export type ShadowState =
  | { readonly kind: 'none' }
  | { readonly kind: 'loading'; readonly versionId: string }
  | {
      readonly kind: 'error';
      readonly versionId: string;
      readonly message: string;
      readonly unauthenticated: boolean;
    }
  | { readonly kind: 'ready'; readonly data: StrategyShadowReport; readonly readAtUtc: string };

/**
 * La decisión que el propietario está confirmando en la ventana flotante: cuál, su texto y si se
 * está enviando o falló, con el texto fijo de su fallo.
 */
export interface DecisionDraft {
  readonly versionId: string;
  readonly decision: StrategyDecisionRequest['decision'];
  readonly text: string;
  readonly status: 'editing' | 'sending' | 'error';
  readonly message?: string;
}

/** El `id` de la tarjeta del informe, que controlan los botones de cada fila. */
export const EVIDENCE_CARD_ID = 'laboratorio-informe';
/** El título de la ventana de la confirmación. */
export const DECISION_DIALOG_TITLE = 'Confirmar la decisión';

/** La petición de la decisión: el texto sin espacios de los lados, o `null` si va vacío. */
export function decisionRequest(draft: DecisionDraft): StrategyDecisionRequest {
  const text = draft.text.trim();
  return { decision: draft.decision, text: text === '' ? null : text };
}

/**
 * Si la confirmación se puede enviar: rechazar pide su motivo, y el texto, si lo hay, cabe en el
 * contrato (de 1 a 1000 caracteres, sin controles; `ownerTextSchema`).
 */
export function canConfirm(draft: DecisionDraft): boolean {
  const { text } = decisionRequest(draft);
  return (
    draft.status !== 'sending' && (text === null ? draft.decision === 'approve' : isOwnerText(text))
  );
}

/** La fila de `shadow` mientras no tiene cifras: leyendo, un fallo o sin un primer corte. */
function shadowPendingText(shadow: ShadowState, version: StrategyVersion | null): string {
  switch (shadow.kind) {
    case 'none':
      return '';
    case 'loading':
      return 'Cargando sus cifras en shadow…';
    case 'error':
      return `No se pudieron cargar sus cifras en shadow: ${shadow.message}`;
    case 'ready':
      return shadowPendingReadyText(shadow.data, version);
  }
}

/**
 * Las métricas de las tres ventanas, una fila por ventana, con su origen, y, en una versión de
 * `shadow`, la suya, con lo que liquidó (PR 7c de ADR-0026 §13): cada cifra con su modo.
 */
function WindowsTable({
  report,
  shadow,
  version,
}: {
  readonly report: EvidenceReport;
  readonly shadow: ShadowState;
  readonly version: StrategyVersion | null;
}) {
  const rows: readonly (readonly [string, EvidenceReport['train'] | null])[] = [
    ['Entrenamiento', report.train],
    ['Validación', report.validation],
    ['Fuera de muestra', report.out_of_sample],
  ];
  const results = shadow.kind === 'ready' ? shadow.data.results : null;
  return (
    <div className="w-table-wrap">
      <table className="b-table">
        <thead>
          <tr>
            <th scope="col">Ventana</th>
            <th scope="col">Origen</th>
            <th scope="col">Operaciones</th>
            <th scope="col">Resultado neto</th>
            <th scope="col">Caída máxima</th>
            <th scope="col">Sharpe diario</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([name, window]) => (
            <tr key={name}>
              <th scope="row">{name}</th>
              <td>
                <EvidenceSourceBadge source="backtest" />
              </td>
              {window === null ? (
                <td colSpan={4} className="w-small">
                  Sin resultado
                </td>
              ) : (
                <>
                  <td className="b-num">{String(window.metrics.trade_count)}</td>
                  <td className="b-num w-small">{netResultText(window.metrics)}</td>
                  <td className="w-small">{drawdownText(window.metrics.max_drawdown)}</td>
                  <td className="b-num w-small">{dailySharpeText(window)}</td>
                </>
              )}
            </tr>
          ))}
          {shadow.kind === 'none' ? null : (
            <tr>
              <th scope="row">En shadow</th>
              <td>
                <EvidenceSourceBadge source="shadow" />
              </td>
              {results === null ? (
                <td colSpan={4} className="w-small">
                  {shadowPendingText(shadow, version)}
                </td>
              ) : (
                <>
                  <td className="b-num">{String(results.trade_count)}</td>
                  <td className="b-num w-small">{netResultText(results)}</td>
                  <td className="w-small">{`${drawdownText(results.max_drawdown)} (de lo liquidado)`}</td>
                  <td className="b-num w-small">{shadowSharpeText(results)}</td>
                </>
              )}
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

/**
 * Lo que liquidó la versión en `shadow`, con su bloque de contexto y lo demás que mide, y su deriva:
 * lo que espera, su última prueba diaria, sus pausas y, con dos o más, la propuesta de retirarla
 * (ADR-0025 §9; PR 7c de ADR-0026 §13). Sin la respuesta, solo dice por qué.
 */
function ShadowSection({
  shadow,
  version,
}: {
  readonly shadow: ShadowState;
  readonly version: StrategyVersion | null;
}) {
  if (shadow.kind === 'none') {
    return null;
  }
  if (shadow.kind !== 'ready') {
    return (
      <>
        <h3>En shadow</h3>
        {shadow.kind === 'loading' ? (
          <p className="b-secondary">{shadowPendingText(shadow, version)}</p>
        ) : (
          <Callout
            tone="rojo"
            icon="alertTriangle"
            title="No se pudieron cargar sus cifras en shadow"
          >
            {shadow.message}
            {shadow.unauthenticated ? (
              <p>
                <Link className="w-link" href="/acceso">
                  Iniciar sesión
                </Link>
              </p>
            ) : null}
          </Callout>
        )}
      </>
    );
  }
  const report = shadow.data;
  const results = report.results;
  const { drift } = report;
  const recount = results === null ? null : drawdownRecountText(results);
  return (
    <>
      <h3>En shadow</h3>
      {results === null ? (
        <p className="b-secondary">{shadowPendingText(shadow, version)}</p>
      ) : (
        <>
          <MetricWithContext
            label="Resultado neto en shadow, después de costos"
            value={netResultText(results)}
            context={shadowContext(report, results, version)}
          />
          {recount === null ? null : (
            <Callout tone="naranja" icon="alertTriangle" title="La caída, contada otra vez">
              {recount}
            </Callout>
          )}
          <DataMeta items={shadowRows(results)} />
        </>
      )}
      <h3>Comparación con lo esperado: la deriva</h3>
      <p className="b-secondary w-small">
        Cada día, después de las 00:00 UTC y con su base calculada, buoh compara su ritmo y su
        resultado en shadow con los de su validación y su prueba fuera de muestra, también si el
        motor la tiene detenida, salvo con la versión pausada por ti o por la deriva; con una
        deriva, la pausa, y solo tú la reanudas.
      </p>
      <DataMeta
        items={[
          ['Lo esperado', basisText(drift.basis, version)],
          ['Última prueba diaria', latestTestText(drift.latest_test, drift.basis, version)],
          ['Pausas por deriva', driftPausesText(drift)],
        ]}
      />
      {proposesRetirement(drift, version) ? (
        <Callout tone="naranja" icon="alertTriangle" title="El informe propone retirarla">
          {`Se pausó por deriva ${String(drift.drift_pauses)} veces: buoh te propone retirarla. La decisión es tuya, con «Retirar…» en «En el motor de señales».`}
        </Callout>
      ) : null}
      <p className="b-secondary w-small">
        {`Cifras de shadow leídas el ${formatUtc(shadow.readAtUtc)}; no se actualizan solas.`}
      </p>
    </>
  );
}

/** Las variantes de la validación y sus tres tramos. */
function SensitivityTable({ report }: { readonly report: EvidenceReport }) {
  return (
    <div className="w-table-wrap">
      <table className="b-table">
        <thead>
          <tr>
            <th scope="col">Validación con…</th>
            <th scope="col">Resultado neto</th>
          </tr>
        </thead>
        <tbody>
          {report.variants.map((item) => (
            <tr key={item.variant}>
              <th scope="row">{VARIANT_NAMES[item.variant]}</th>
              <td className="b-num w-small">{centsText(item.net_result_cents)}</td>
            </tr>
          ))}
          {report.subwindows.map((item, index) => (
            <tr key={item.from_utc}>
              <th scope="row">{`Tramo ${String(index + 1)} de 3, ${intervalText(item)}`}</th>
              <td className="b-num w-small">{centsText(item.net_result_cents)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Todas las versiones congeladas del símbolo, de la más vieja a la más nueva, con esta. */
function FrozenTable({ report }: { readonly report: EvidenceReport }) {
  return (
    <div className="w-table-wrap">
      <table className="b-table">
        <thead>
          <tr>
            <th scope="col">Versión</th>
            <th scope="col">Congelada</th>
            <th scope="col">Familia</th>
            <th scope="col">Cómo terminó</th>
          </tr>
        </thead>
        <tbody>
          {report.frozen_versions.map((item) => (
            <tr key={item.version_id}>
              <td className="b-num w-small">
                {item.version_id === report.version_id
                  ? `${shortId(item.version_id)} (esta)`
                  : shortId(item.version_id)}
              </td>
              <td className="b-num w-small">{formatUtc(item.frozen_at_utc)}</td>
              <td className="w-small">{item.same_family ? 'La misma' : 'Otra'}</td>
              <td className="w-small">{frozenOutcomeText(item)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * De dónde sale una versión confirmada en ticks (ADR-0033 §6; PR 3d3 de su §9): su búsqueda en
 * velas, su confirmación, las dos familias que suma su Sharpe deflactado y su validación en velas,
 * que afirma el VPS, marcada «No es evidencia».
 */
function ConfirmedSection({ report }: { readonly report: EvidenceReport }) {
  const { confirmation } = report;
  const families = report.pre_registration.confirmation;
  if (confirmation === undefined || families === undefined) {
    return null;
  }
  return (
    <>
      <h3>Confirmada en ticks</h3>
      <p className="w-small">{confirmedOriginText(report)}</p>
      <DataMeta
        items={[
          [
            'Búsqueda en velas',
            <span key="search" className="b-num">
              {confirmation.search_id}
            </span>,
          ],
          [
            'Confirmación',
            <span key="confirmation" className="b-num">
              {confirmation.confirmation_id}
            </span>,
          ],
          ['Familia de la búsqueda en velas', familyPartText(families.candles)],
          ['Familia de ticks del oro, con la confirmación', familyPartText(families.ticks)],
        ]}
      />
      <p className="b-secondary w-small">
        Su Sharpe deflactado cuenta las pruebas de las dos familias juntas y usa la mayor varianza
        de la unión y de cada familia sola, así que su umbral no es más bajo que el de ninguna de
        las dos.
      </p>
      <h4>Su validación en velas de Deriv</h4>
      <p>
        <Badge tone="naranja" icon="alertTriangle">
          No es evidencia
        </Badge>
      </p>
      <DataMeta
        items={[
          [
            'Validación en velas, que afirma el VPS',
            candleValidationText(confirmation.candle_validation),
          ],
        ]}
      />
      <p className="b-secondary w-small">
        Es lo que midió la búsqueda en velas, donde se eligió la finalista: solo es contexto. La
        evidencia es su prueba fuera de muestra en ticks.
      </p>
    </>
  );
}

/** El informe entero, cada cifra con su contexto (concepto de interfaz §1 y §4). */
function Report({
  report,
  reportId,
  completedAtUtc,
  shadow,
  version,
}: {
  readonly report: EvidenceReport;
  readonly reportId: string;
  readonly completedAtUtc: string;
  readonly shadow: ShadowState;
  readonly version: StrategyVersion | null;
}) {
  const top = headline(report);
  const periods = windowPeriods(report);
  const pre = report.pre_registration;
  const result = report.out_of_sample;
  return (
    <div className="w-stack">
      {pre.demonstration ? (
        <Badge tone="violeta" icon="flask" strong>
          {DEMONSTRATION_MARK}
        </Badge>
      ) : null}
      <Callout tone={top.tone} icon={top.icon} title={top.title}>
        {top.text}
      </Callout>
      <DataMeta
        items={[
          [
            'Informe',
            <span key="id" className="b-num">
              {reportId}
            </span>,
          ],
          [
            'Evaluación',
            <span key="ev" className="b-num">
              {report.evaluation_id}
            </span>,
          ],
          ['Compuesto', completedText(completedAtUtc)],
        ]}
      />
      <ConfirmedSection report={report} />
      <h3>Fuera de muestra</h3>
      {result === null ? (
        <p className="b-secondary">
          Sin resultado fuera de muestra: su prueba terminó con un código, y la versión queda «no
          validada».
        </p>
      ) : (
        <>
          <MetricWithContext
            label="Resultado neto fuera de muestra, después de costos"
            value={netResultText(result.metrics)}
            context={windowContext(report, result, periods.outOfSample)}
          />
          <DataMeta
            items={[
              [
                'Prueba por apuestas',
                report.betting === null ? 'Sin calcular' : bettingText(report.betting),
              ],
              ['Caída máxima', drawdownAgainstCap(report) ?? 'Sin resultado'],
              [
                'Línea base',
                report.baseline === null ? 'Sin línea base' : baselineText(report.baseline),
              ],
              [
                'Contexto, que no decide',
                report.context === null ? 'Sin calcular' : contextText(report.context),
              ],
            ]}
          />
        </>
      )}
      <h3>{shadow.kind === 'none' ? 'Las tres ventanas' : 'Las tres ventanas y shadow'}</h3>
      <WindowsTable report={report} shadow={shadow} version={version} />
      <ShadowSection shadow={shadow} version={version} />
      <MetricWithContext
        label="Resultado neto en validación, después de costos"
        value={netResultText(report.validation.metrics)}
        context={windowContext(report, report.validation, periods.validation)}
      />
      <MetricWithContext
        label="Resultado neto en entrenamiento, después de costos"
        value={netResultText(report.train.metrics)}
        context={windowContext(report, report.train, periods.train)}
      />
      <DataMeta
        items={[
          ['Sharpe deflactado en validación', deflatedText(report.deflated_sharpe.validation)],
          ['Sharpe deflactado en entrenamiento', deflatedText(report.deflated_sharpe.train)],
          [
            'Familia',
            pre.confirmation === undefined
              ? pre.family.source === 'asserted'
                ? 'Afirmada por el VPS en alguna búsqueda, sin recalcular'
                : 'Recalculada por buoh desde las listas de sus búsquedas'
              : `${pre.family.source === 'asserted' ? 'Afirmada por el VPS en alguna búsqueda, sin recalcular' : 'Recalculada por buoh desde las listas de sus búsquedas y las filas del resumen de su confirmación'}; es la unión de la de su búsqueda en velas y la de ticks del oro`,
          ],
        ]}
      />
      <h3>Sensibilidad</h3>
      <SensitivityTable report={report} />
      <h3>Lo que afirma el VPS</h3>
      <p className="b-secondary w-small">
        Lo calcula el VPS del motor: solo puede impedir una congelación, nunca justificarla.
      </p>
      <DataMeta
        items={[
          ['Vecinas', neighborsText(report.vps_asserted.neighbors)],
          [
            'PBO de su búsqueda',
            report.vps_asserted.pbo === null
              ? 'Sin calcular'
              : percentText(report.vps_asserted.pbo),
          ],
          ['Controles', controlsText(report.vps_asserted)],
          ['Mecanismo', MECHANISM_NAMES[report.vps_asserted.mechanism]],
        ]}
      />
      <h3>Las versiones congeladas del símbolo</h3>
      <p className="b-secondary w-small">{frozenSummaryText(report)}</p>
      <FrozenTable report={report} />
      <h3>Registro previo</h3>
      <DataMeta
        items={[
          [
            'Hipótesis',
            'Con estas reglas y estos costos, el resultado por operación fuera de muestra es positivo, con una riqueza de 200 en la prueba por apuestas.',
          ],
          ['Registrado', formatUtc(pre.registered_at_utc)],
          ['Entrenamiento', intervalText(pre.windows.train)],
          ['Validación', intervalText(pre.windows.validation)],
          [
            'Fuera de muestra',
            `${intervalText(pre.windows.out_of_sample)}, ${String(pre.windows.out_of_sample.days)} días`,
          ],
          ['Criterio de promoción', promotionText(report)],
          ['Pausa', 'Por deriva o por la caída máxima'],
          ['Retiro', 'Lo decide el propietario'],
        ]}
      />
      <h3>Supuestos y limitaciones</h3>
      <p className="b-secondary w-small">{`Supuestos: ${assumptionsText(report.assumptions)}.`}</p>
      <ul className="b-secondary w-small w-stack">
        {report.limitations.map((item) => (
          <li key={item}>{LIMITATION_NAMES[item]}</li>
        ))}
      </ul>
    </div>
  );
}

/** Lo que puede hacer el propietario con el informe: ver su decisión, o aprobar y rechazar. */
function Decision({
  data,
  version,
  onDecide,
}: {
  readonly data: StrategyEvidence;
  readonly version: StrategyVersion | null;
  readonly onDecide?: (decision: StrategyDecisionRequest['decision']) => void;
}) {
  const { evidence, decision } = data;
  if (evidence === null) {
    return null;
  }
  if (decision !== null) {
    // Las cifras en shadow van con su versión de shadow (PR 7c de ADR-0026 §13).
    const pointer =
      decision.decision === 'approve' && version?.definition.execution_mode !== 'shadow'
        ? ' Elige esa versión en la lista para ver sus cifras en shadow junto a este informe.'
        : '';
    return (
      <Callout
        tone={decision.decision === 'approve' ? 'aurora' : 'niebla'}
        icon={decision.decision === 'approve' ? 'check' : 'circleSlash'}
        title={decision.decision === 'approve' ? 'Aprobada para shadow' : 'Rechazada'}
      >
        {`${decisionText(decision)}${pointer}`}
      </Callout>
    );
  }
  const state = version?.lifecycle[0]?.state;
  if (version === null || state !== 'reviewed') {
    return (
      <p className="b-secondary w-small">
        Sin decisión: solo se aprueba o se rechaza una versión revisada con su informe.
      </p>
    );
  }
  const promotable = isPromotable(evidence.report);
  return (
    <div className="w-stack">
      <h3>Tu decisión</h3>
      <p className="b-secondary w-small">
        {promotable
          ? 'Puedes aprobarla para shadow o rechazarla. Antes de aplicar nada, una ventana te pide confirmarlo.'
          : 'No superó su criterio de promoción ni es de demostración: solo se puede rechazar. Antes de aplicarlo, una ventana te pide confirmarlo.'}
      </p>
      <div className="w-row">
        {promotable ? (
          <button
            type="button"
            className="b-button"
            aria-haspopup="dialog"
            onClick={(event) => {
              focusOpener(event);
              onDecide?.('approve');
            }}
          >
            {evidence.report.pre_registration.demonstration
              ? 'Aprobar para shadow, como demostración…'
              : 'Aprobar para shadow…'}
          </button>
        ) : null}
        <button
          type="button"
          className="b-button b-button--secondary"
          aria-haspopup="dialog"
          onClick={(event) => {
            focusOpener(event);
            onDecide?.('reject');
          }}
        >
          Rechazar…
        </button>
      </div>
    </div>
  );
}

/**
 * La tarjeta del informe de evidencia de la versión elegida (ADR-0025 §11; concepto de interfaz
 * §18): el informe, cada cifra con su contexto, y la decisión del propietario, ya tomada o con sus
 * botones, que solo abren la confirmación. Recibe el estado y no pide nada.
 */
export function EvidenciaView({
  state,
  version = null,
  shadow = { kind: 'none' },
  onDecide,
}: {
  readonly state: EvidenceState;
  /** La versión elegida, ya leída, para saber su estado; `null` mientras no llega. */
  readonly version?: StrategyVersion | null;
  /**
   * Lo que liquidó en `shadow` la versión elegida, si es de `shadow` (PR 7c de ADR-0026 §13): va
   * junto al informe de la congelada de la que viene.
   */
  readonly shadow?: ShadowState;
  readonly onDecide?: (decision: StrategyDecisionRequest['decision']) => void;
}) {
  return (
    <Card
      title="Informe de evidencia"
      subtitle="Lo que decide si pasa a shadow"
      headingLevel={2}
      actions={<HelpLink topic="filtros" />}
    >
      <div id={EVIDENCE_CARD_ID} aria-live="polite">
        {state.kind === 'none' ? (
          <p className="b-secondary">
            Elige una versión de la lista para ver su informe de evidencia y, si está revisada,
            aprobarla o rechazarla.
          </p>
        ) : state.kind === 'loading' ? (
          <p className="b-secondary">Cargando el informe…</p>
        ) : state.kind === 'error' ? (
          <Callout tone="rojo" icon="alertTriangle" title="No se pudo cargar el informe">
            {state.message}
            {state.unauthenticated ? (
              <p>
                <Link className="w-link" href="/acceso">
                  Iniciar sesión
                </Link>
              </p>
            ) : null}
          </Callout>
        ) : state.data.evidence === null ? (
          <p className="b-secondary">
            {version?.definition.execution_mode === 'shadow'
              ? 'Es una versión de shadow: su evidencia es el informe de la versión congelada de la que viene.'
              : 'Todavía no tiene informe: buoh lo compone al terminar su prueba fuera de muestra, después de su revisión técnica y del final de su ventana. Vuelve a abrir la página más tarde.'}
          </p>
        ) : (
          <div className="w-stack">
            {version !== null && version.definition.execution_mode === 'shadow' ? (
              <p className="b-secondary">
                {`Esta versión de shadow viene de la versión congelada ${shortId(state.data.version_id)}, con sus mismas reglas: su evidencia es el informe de esa versión, y junto a sus ventanas van sus cifras en shadow.`}
              </p>
            ) : null}
            <Report
              report={state.data.evidence.report}
              reportId={state.data.evidence.report_id}
              completedAtUtc={state.data.evidence.completed_at_utc}
              shadow={version?.definition.execution_mode === 'shadow' ? shadow : { kind: 'none' }}
              version={version}
            />
            <Decision data={state.data} version={version} {...(onDecide ? { onDecide } : {})} />
          </div>
        )}
        {state.kind === 'ready' ? (
          <p className="b-secondary w-small">
            {`Las horas son UTC, y los importes, USD. Leído el ${formatUtc(state.readAtUtc)}; este informe no se actualiza solo.`}
          </p>
        ) : null}
      </div>
    </Card>
  );
}

/**
 * La confirmación de la decisión, en la ventana flotante (ADR-0025 §11): lo que hace, la marca de
 * demostración, el texto del propietario, que rechazar exige, y los botones para confirmar o volver.
 * Recibe el borrador y no pide nada.
 */
export function ConfirmacionView({
  draft,
  report,
  onText,
  onConfirm,
  onCancel,
}: {
  readonly draft: DecisionDraft;
  readonly report: EvidenceReport;
  readonly onText?: (text: string) => void;
  readonly onConfirm?: () => void;
  readonly onCancel?: () => void;
}) {
  const approve = draft.decision === 'approve';
  const label = approve
    ? 'Por qué la apruebas (opcional, queda en la auditoría)'
    : 'Por qué la rechazas (obligatorio, queda en la auditoría)';
  return (
    <div className="w-stack">
      {report.pre_registration.demonstration ? (
        <Badge tone="violeta" icon="flask" strong>
          {DEMONSTRATION_MARK}
        </Badge>
      ) : null}
      <p>
        <strong>
          {approve
            ? `¿Aprobar ${report.pre_registration.strategy.strategy_id} v${report.pre_registration.strategy.semantic_version} para shadow?`
            : `¿Rechazar ${report.pre_registration.strategy.strategy_id} v${report.pre_registration.strategy.semantic_version}?`}
        </strong>
      </p>
      <p className="b-secondary">{confirmationText(draft.decision, report)}</p>
      <div className="b-field">
        <label className="b-field__label" htmlFor="laboratorio-decision-texto">
          {label}
        </label>
        <textarea
          id="laboratorio-decision-texto"
          className="b-input"
          rows={3}
          maxLength={1000}
          value={draft.text}
          required={!approve}
          disabled={draft.status === 'sending'}
          onChange={(event) => onText?.(event.target.value)}
        />
      </div>
      {draft.status === 'error' ? (
        <Callout tone="rojo" icon="alertTriangle" title="No se aplicó">
          {draft.message ?? 'Ocurrió un error inesperado. Inténtalo de nuevo.'}
        </Callout>
      ) : null}
      <div className="w-row">
        <button
          type="button"
          className="b-button"
          disabled={!canConfirm(draft)}
          onClick={() => onConfirm?.()}
        >
          {draft.status === 'sending'
            ? 'Enviando…'
            : approve
              ? 'Sí, aprobar para shadow'
              : 'Sí, rechazar y retirar'}
        </button>
        <button
          type="button"
          className="b-button b-button--secondary"
          disabled={draft.status === 'sending'}
          onClick={() => onCancel?.()}
        >
          Volver sin decidir
        </button>
      </div>
    </div>
  );
}
