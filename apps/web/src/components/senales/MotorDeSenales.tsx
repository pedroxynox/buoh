import type { SignalsEngine, StrategyDefinition } from '@buoh/contracts';
import { Badge, Callout, Card, ModeBadge } from '@buoh/design-system/react';
import { formatUtc } from '@buoh/prototype-data';
import Link from 'next/link';
import { DataMeta } from '../Pieces';
import { sequenceTitle } from '../datos/datasets';
import { isFresh, statusAgeText, versionName, versionStateText } from './textos';

/** Lo que se sabe del estado del motor: leyendo, un fallo con su texto fijo, o la respuesta. */
export type EngineState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly message: string; readonly unauthenticated: boolean }
  | { readonly kind: 'ready'; readonly data: SignalsEngine };

/**
 * El estado del motor de señales (`F2-SHADOW-001`; ADR-0026 §6; concepto de interfaz §19): si su
 * último minuto está al día, hace cuánto lo guardó, cada versión de la cuenta que sigue, en marcha o
 * detenida, con sus causas y cómo vuelve, hasta dónde leyó cada secuencia y el retraso entre el tick y
 * la decisión. Sin controles: el motor se arranca y se para en el VPS, y las versiones se pausan desde
 * el Laboratorio. Recibe el estado y no pide nada.
 */
export function MotorDeSenalesView({
  state,
  definitions,
}: {
  readonly state: EngineState;
  readonly definitions: ReadonlyMap<string, StrategyDefinition>;
}) {
  return (
    <Card
      title="Motor de señales"
      subtitle="Sigue en vivo las versiones que apruebas, sin enviar órdenes"
      headingLevel={2}
      actions={<ModeBadge mode="shadow" />}
    >
      {state.kind === 'loading' ? (
        <p className="b-secondary">Cargando el estado del motor de señales…</p>
      ) : state.kind === 'error' ? (
        <Callout tone="rojo" icon="alertTriangle" title="No se pudo cargar">
          {state.message}
          {state.unauthenticated ? (
            <p>
              <Link className="w-link" href="/acceso">
                Iniciar sesión
              </Link>
            </p>
          ) : null}
        </Callout>
      ) : state.data.status === null ? (
        <p className="b-secondary">
          El motor de señales todavía no guardó su estado: aún no está en marcha en producción.
          Cuando arranque, guardará uno cada minuto.
        </p>
      ) : (
        <Status data={state.data} definitions={definitions} />
      )}
      <p className="b-secondary w-small">
        El motor guarda su estado al terminar cada minuto; esta tarjeta lo vuelve a pedir cada 30
        segundos con la página a la vista. Las horas son UTC.
      </p>
    </Card>
  );
}

function Status({
  data,
  definitions,
}: {
  readonly data: SignalsEngine;
  readonly definitions: ReadonlyMap<string, StrategyDefinition>;
}) {
  const status = data.status;
  if (status === null) {
    return null;
  }
  const fresh = isFresh(status, data.read_at_utc);
  return (
    <div className="w-stack">
      {fresh ? (
        <Badge tone="aurora" icon="check">
          {`Al día: guardó su último minuto hace ${statusAgeText(status, data.read_at_utc)}`}
        </Badge>
      ) : (
        <Callout tone="naranja" icon="alertTriangle" title="Sin noticias del motor">
          {`Su último estado es de hace ${statusAgeText(status, data.read_at_utc)}: puede estar parado o reiniciándose. Mientras falta, ninguna versión decide, y lo que no decidió queda omitido con su causa.`}
        </Callout>
      )}
      <DataMeta
        items={[
          ['Último minuto', <span className="b-num">{formatUtc(status.minute_utc)}</span>],
          ['Guardado', <span className="b-num">{formatUtc(status.recorded_at_utc)}</span>],
          ['Versión del motor', <code>{status.engine_version}</code>],
          [
            'Retraso del tick a la decisión',
            status.delay_ms === null
              ? 'Sin dato: no hubo decisiones en ese minuto, o el motor sigue también versiones de otras cuentas'
              : `${String(status.delay_ms.mean)} ms de media y ${String(status.delay_ms.max)} ms como mucho, en ${String(status.delay_ms.decisions)} decisiones`,
          ],
        ]}
      />
      {status.versions.length === 0 ? (
        <p className="b-secondary">
          No sigue ninguna versión tuya: sigue las que apruebas para shadow en el Laboratorio.
        </p>
      ) : (
        <div className="w-table-wrap">
          <table className="b-table">
            <thead>
              <tr>
                <th scope="col">Versión</th>
                <th scope="col">Estado</th>
              </tr>
            </thead>
            <tbody>
              {status.versions.map((version) => (
                <tr key={version.strategy_version_id}>
                  <td className="w-small">
                    <strong>{versionName(version.strategy_version_id, definitions)}</strong>
                  </td>
                  <td>
                    <div className="w-stack">
                      {version.running ? (
                        <Badge tone="aurora" icon="check">
                          En marcha
                        </Badge>
                      ) : (
                        <Badge tone="naranja" icon="pauseCircle">
                          Detenida
                        </Badge>
                      )}
                      <span className="b-secondary w-small">{versionStateText(version)}</span>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {status.sequences.length === 0 ? null : (
        <p className="b-secondary w-small">
          {`Hasta dónde leyó: ${status.sequences
            .map((item) =>
              item.last_applied === null
                ? `${sequenceTitle(item.sequence)}, todavía nada`
                : `${sequenceTitle(item.sequence)}, log ${String(item.last_applied.log_number)}, segmento ${String(item.last_applied.segment_index)}, posición ${String(item.last_applied.position)}`,
            )
            .join('; ')}.`}
        </p>
      )}
    </div>
  );
}
