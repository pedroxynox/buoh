import type { LaboratoryEngine } from '@buoh/contracts';
import { Badge, Callout, Card } from '@buoh/design-system/react';
import { formatUtc } from '@buoh/prototype-data';
import Link from 'next/link';
import { DataMeta } from '../Pieces';
import {
  binaryBytesText,
  bytesText,
  ENGINE_ERROR_NAMES,
  ENGINE_STALE_MS,
  engineIsFresh,
  EXCLUSION_NAMES,
  ROLE_NAMES,
  shortHex,
  shortId,
  STAGE_NAMES,
  UPDATE_CODE_NAMES,
  UPDATE_RESULT_NAMES,
} from './textos-motor';

/** Lo que se sabe del motor: leyendo, un fallo con su texto fijo, o la respuesta. */
export type EngineState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly message: string; readonly unauthenticated: boolean }
  | { readonly kind: 'ready'; readonly data: LaboratoryEngine };

type Latest = NonNullable<LaboratoryEngine['latest']>;
type Status = NonNullable<Latest['status']>;

function updateText(update: NonNullable<Status['last_update']>): string {
  const commit = update.commit === null ? '' : ` ${update.commit.slice(0, 7)}`;
  const code = update.code === null ? '' : `: ${UPDATE_CODE_NAMES[update.code]} (${update.code})`;
  return `${UPDATE_RESULT_NAMES[update.result]}${commit}${code}, ${formatUtc(update.checked_at_utc)}`;
}

/** El último estado del motor, con sus cifras y sus errores por código. */
function StatusDetail({
  status,
  readAtUtc,
}: {
  readonly status: Status;
  readonly readAtUtc: string;
}) {
  const fresh = engineIsFresh(status, readAtUtc);
  const { search } = status;
  return (
    <div className="w-stack">
      <p>
        {fresh ? (
          <Badge tone="aurora" icon="radar">
            En marcha
          </Badge>
        ) : (
          <Badge tone="naranja" icon="alertTriangle">
            {`Sin noticias desde el ${formatUtc(status.written_at_utc)}`}
          </Badge>
        )}
      </p>
      {fresh ? null : (
        <Callout tone="naranja" icon="clock" title="El motor no deja estados nuevos">
          {`Escribe uno cada hora, y el último tiene más de ${String(ENGINE_STALE_MS / 3_600_000)} horas. Puede estar parado o sin acceso al almacenamiento: pide al VPS un diagnóstico (runbook del motor, «El diagnóstico»).`}
        </Callout>
      )}
      {status.last_update?.result === 'rejected' ? (
        <Callout tone="naranja" icon="alertTriangle" title="El motor no se actualiza solo">
          El actualizador rechazó un commit: el motor sigue con su versión y no vuelve a
          actualizarse solo hasta que el propietario lo destrabe con el script del VPS (ADR-0023
          §9).
        </Callout>
      ) : null}
      <DataMeta
        items={[
          ['Estado escrito', formatUtc(status.written_at_utc)],
          [
            'Versión del motor',
            <span key="v" className="b-num">
              {status.engine_version}
            </span>,
          ],
          [
            'Búsqueda en curso',
            search === null
              ? 'Ninguna'
              : `${shortId(search.search_id)} · ${STAGE_NAMES[search.stage]} · ${ROLE_NAMES[search.role]} · ${String(search.candidates_evaluated)} candidatas evaluadas · desde el ${formatUtc(search.started_at_utc)}`,
          ],
          ['Candidatas en la última hora', String(status.candidates_per_hour)],
          [
            'Último punto de control',
            status.last_checkpoint_utc === null ? 'Ninguno' : formatUtc(status.last_checkpoint_utc),
          ],
          [
            'Última actualización',
            status.last_update === null ? 'Ninguna comprobada' : updateText(status.last_update),
          ],
          [
            'Disco',
            `${bytesText(status.disk.used_bytes)} usados de ${bytesText(status.disk.total_bytes)}`,
          ],
          [
            'Memoria',
            `${binaryBytesText(status.memory.anon_bytes)} de un tope de ${binaryBytesText(status.memory.max_bytes)}`,
          ],
        ]}
      />
      <h3>Errores desde el estado anterior</h3>
      {status.errors.length === 0 ? (
        <p className="b-secondary">Ninguno.</p>
      ) : (
        <div className="w-table-wrap">
          <table className="b-table">
            <thead>
              <tr>
                <th scope="col">Error</th>
                <th scope="col">Veces</th>
                <th scope="col">El último</th>
              </tr>
            </thead>
            <tbody>
              {status.errors.map((error) => (
                <tr key={error.code}>
                  <td className="w-small">
                    {ENGINE_ERROR_NAMES[error.code]} <code>{error.code}</code>
                  </td>
                  <td className="b-num w-small">{String(error.count)}</td>
                  <td className="b-num w-small">{formatUtc(error.last_at_utc)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <h3>Datasets que dejó fuera</h3>
      {status.excluded_datasets.length === 0 ? (
        <p className="b-secondary">Ninguno.</p>
      ) : (
        <ul className="w-small w-stack">
          {status.excluded_datasets.map((item) => (
            <li key={item.dataset_id}>
              <span className="b-num">{shortId(item.dataset_id)}</span>
              {`: ${EXCLUSION_NAMES[item.code]} `}
              <code>{item.code}</code>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function LatestDetail({
  latest,
  readAtUtc,
}: {
  readonly latest: Latest;
  readonly readAtUtc: string;
}) {
  if (latest.status === null) {
    return (
      <Callout tone="rojo" icon="alertTriangle" title="El último estado guardado no es válido">
        {`El objeto ${shortHex(latest.object_sha256)}, guardado el ${formatUtc(latest.stored_at_utc)}, no cumple su contrato o su nombre no es el hash de su contenido. buoh no busca uno anterior para no ocultar una escritura mala.`}
      </Callout>
    );
  }
  return <StatusDetail status={latest.status} readAtUtc={readAtUtc} />;
}

/**
 * El estado del motor de investigación (ADR-0023 §10; concepto de interfaz §16): en marcha, o sin
 * noticias desde cuándo, con su último estado de cada hora. Recibe el estado y no pide nada.
 */
export function MotorView({ state }: { readonly state: EngineState }) {
  return (
    <Card title="Motor de investigación" subtitle="Su último estado de cada hora" headingLevel={2}>
      {state.kind === 'loading' ? (
        <p className="b-secondary">Cargando el estado del motor…</p>
      ) : state.kind === 'error' ? (
        <Callout tone="rojo" icon="alertTriangle" title="No se pudo cargar el estado del motor">
          {state.message}
          {state.unauthenticated ? (
            <p>
              <Link className="w-link" href="/acceso">
                Iniciar sesión
              </Link>
            </p>
          ) : null}
        </Callout>
      ) : state.data.too_many_objects ? (
        <Callout tone="rojo" icon="alertTriangle" title="Demasiados estados guardados">
          El prefijo de los estados tiene más objetos de los que buoh lee, y solo un motor que
          escribe de más llega ahí. Pide al VPS un diagnóstico (runbook del motor, «El
          diagnóstico»).
        </Callout>
      ) : state.data.latest === null ? (
        <p className="b-secondary">
          No hay ningún estado del motor: escribe uno cada hora desde que corre, y cada uno vence a
          los 8 días. Si acaba de empezar, vuelve a abrir la página más tarde; si ya corría, puede
          llevar más de 8 días parado: pide al VPS un diagnóstico (runbook del motor, «El
          diagnóstico»).
        </p>
      ) : (
        <LatestDetail latest={state.data.latest} readAtUtc={state.data.read_at_utc} />
      )}
      <p className="b-secondary w-small">
        {`El motor corre en su VPS y nunca opera: busca y propone, y lo que calcula no es evidencia hasta que buoh lo repite. Las horas son UTC.${state.kind === 'ready' ? ` Leído el ${formatUtc(state.data.read_at_utc)}; la página no se actualiza sola.` : ''}`}
      </p>
    </Card>
  );
}
