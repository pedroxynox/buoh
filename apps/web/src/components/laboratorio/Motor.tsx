import type { LaboratoryEngine } from '@buoh/contracts';
import { Badge, Callout, Card } from '@buoh/design-system/react';
import { formatUtc } from '@buoh/prototype-data';
import Link from 'next/link';
import { describeFailure } from '../auth/api';
import { DataMeta } from '../Pieces';
import {
  AGENDA_REASON_NAMES,
  AGENDA_STATE_NAMES,
  engineForecast,
  engineHealth,
  engineProgress,
  type EngineHealth,
  forecastText,
  phasePath,
  phaseText,
  SEARCH_CAP_MS,
} from './salud-motor';
import { ENGINE_REFRESH_MS, type EngineReadState, receivedAgoText } from './store-motor';
import {
  binaryBytesText,
  bytesText,
  ENGINE_ERROR_NAMES,
  engineView,
  EXCLUSION_NAMES,
  type EngineView,
  ROLE_NAMES,
  shortHex,
  shortId,
  UPDATE_CODE_NAMES,
  UPDATE_RESULT_NAMES,
} from './textos-motor';

/** Lo que se sabe del motor: lo que guarda la lectura que se actualiza sola (`store-motor.ts`). */
export type EngineState = EngineReadState;

type Latest = NonNullable<LaboratoryEngine['latest']>;
type Note = NonNullable<Extract<Latest, { source: 'note' }>['note']>;
type NoteSearch = NonNullable<Note['search']>;

function updateText(update: NonNullable<EngineView['last_update']>): string {
  const commit = update.commit === null ? '' : ` ${update.commit.slice(0, 7)}`;
  const code = update.code === null ? '' : `: ${UPDATE_CODE_NAMES[update.code]} (${update.code})`;
  return `${UPDATE_RESULT_NAMES[update.result]}${commit}${code}, ${formatUtc(update.checked_at_utc)}`;
}

/** La salud en una frase, arriba, con su motivo debajo (ADR-0027 §5): palabras, no solo un color. */
function HealthLine({ health }: { readonly health: EngineHealth }) {
  return (
    <div className="w-stack" role="status">
      <p>
        <Badge tone={health.tone} icon={health.icon} strong>
          {health.title}
        </Badge>
      </p>
      <ul className="b-secondary w-small w-stack">
        {health.reasons.map((reason) => (
          <li key={reason}>{reason}</li>
        ))}
      </ul>
    </div>
  );
}

const STEP_STATE_NAMES = { done: 'hecha', current: 'en curso', pending: 'pendiente' } as const;

/** Las fases de la búsqueda como un camino, con la actual marcada (ADR-0027 §1, punto 2). */
function PhasePath({ search }: { readonly search: NoteSearch }) {
  return (
    <>
      <h3>Camino de la búsqueda</h3>
      <ol className="w-small w-stack">
        {phasePath(search).map((step) => {
          const text = `${phaseText(step)}: ${STEP_STATE_NAMES[step.state]}${step.started_at_utc === null ? '' : `, desde el ${formatUtc(step.started_at_utc)}`}`;
          return (
            <li
              key={`${step.phase}-${step.role ?? ''}`}
              aria-current={step.state === 'current' ? 'step' : undefined}
              className={step.state === 'pending' ? 'b-secondary' : undefined}
            >
              {step.state === 'current' ? <strong>{text}</strong> : text}
            </li>
          );
        })}
      </ol>
    </>
  );
}

/** Lo evaluado de su presupuesto, el ritmo y el pronóstico, como estimación (ADR-0027 §4). */
function Progress({ note, search }: { readonly note: Note; readonly search: NoteSearch }) {
  const progress = engineProgress(search);
  const capAt = new Date(Date.parse(search.started_at_utc) + SEARCH_CAP_MS).toISOString();
  return (
    <>
      <h3>Avance y pronóstico</h3>
      <DataMeta
        items={[
          [
            'Candidatas evaluadas',
            `${String(progress.evaluated)} de un presupuesto de ${String(progress.budget)}`,
          ],
          ['Ritmo en la última hora', `${String(note.candidates_per_hour)} candidatas`],
          ['Tope de 48 horas', formatUtc(capAt)],
          ['Pronóstico (estimación)', forecastText(engineForecast({ ...note, search }))],
        ]}
      />
      <div className="w-table-wrap">
        <table className="b-table">
          <thead>
            <tr>
              <th scope="col">Serie</th>
              <th scope="col">Evaluadas</th>
              <th scope="col">Presupuesto</th>
            </tr>
          </thead>
          <tbody>
            {search.series.map((item) => (
              <tr key={item.role}>
                <td className="w-small">{ROLE_NAMES[item.role]}</td>
                <td className="b-num w-small">{String(item.candidates_evaluated)}</td>
                <td className="b-num w-small">{String(item.budget)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="b-secondary w-small">
        El presupuesto es un techo: el motor no evalúa dos veces la misma candidata. El pronóstico
        es el final de las candidatas al ritmo de la última hora, no el de la búsqueda: la
        validación, la PBO y el resumen tardan además.
      </p>
    </>
  );
}

/** La cola de la agenda: qué entrada corre, cuál sigue y por qué espera cada una (punto 5). */
function Agenda({ agenda }: { readonly agenda: Note['agenda'] }) {
  return (
    <>
      <h3>Agenda</h3>
      {agenda.length === 0 ? (
        <p className="b-secondary">La agenda no tiene entradas.</p>
      ) : (
        <div className="w-table-wrap">
          <table className="b-table">
            <thead>
              <tr>
                <th scope="col">Entrada</th>
                <th scope="col">Estado</th>
                <th scope="col">Por qué espera</th>
                <th scope="col">Búsqueda</th>
              </tr>
            </thead>
            <tbody>
              {agenda.map((item) => (
                <tr key={item.name}>
                  <td className="w-small">
                    <code>{item.name}</code>
                  </td>
                  <td className="w-small">{AGENDA_STATE_NAMES[item.state]}</td>
                  <td className="w-small">
                    {item.reason === null ? (
                      '—'
                    ) : (
                      <>
                        {AGENDA_REASON_NAMES[item.reason]} <code>{item.reason}</code>
                      </>
                    )}
                  </td>
                  <td className="b-num w-small">
                    {item.search_id === null ? 'Sin componer' : shortId(item.search_id)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

/** Las cifras de la última nota o del último estado, con sus errores y sus datasets dejados fuera. */
function StatusDetail({ status }: { readonly status: EngineView }) {
  const note = status.source === 'note';
  const { search } = status;
  return (
    <>
      <DataMeta
        items={[
          [note ? 'Nota escrita' : 'Estado escrito', formatUtc(status.written_at_utc)],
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
              : `${shortId(search.search_id)} · ${search.step}${search.role === null ? '' : ` · ${ROLE_NAMES[search.role]}`} · ${String(search.candidates_evaluated)} candidatas evaluadas · desde el ${formatUtc(search.started_at_utc)}`,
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
      <h3>{note ? 'Errores de la última hora' : 'Errores desde el estado anterior'}</h3>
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
    </>
  );
}

/** Lo que hay debajo de la frase: el aviso de lo que no se puede leer, o el detalle del documento. */
function LatestDetail({ data }: { readonly data: LaboratoryEngine }) {
  if (data.too_many_objects) {
    return (
      <Callout tone="rojo" icon="alertTriangle" title="Demasiadas notas o estados guardados">
        El prefijo de las notas o el de los estados tiene más objetos de los que buoh lee, y solo un
        motor que escribe de más llega ahí. Pide al VPS un diagnóstico (runbook del motor, «El
        diagnóstico»).
      </Callout>
    );
  }
  const { latest } = data;
  if (latest === null) {
    return (
      <p className="b-secondary">
        No hay ninguna nota ni ningún estado del motor: escribe una nota cada minuto y un estado
        cada hora desde que corre, y cada uno vence a los 8 días. Si acaba de empezar, espera unos
        minutos; si ya corría, puede llevar más de 8 días parado: pide al VPS un diagnóstico
        (runbook del motor, «El diagnóstico»).
      </p>
    );
  }
  const document = latest.source === 'note' ? latest.note : latest.status;
  if (document === null) {
    return (
      <Callout
        tone="rojo"
        icon="alertTriangle"
        title={
          latest.source === 'note'
            ? 'La última nota guardada no es válida'
            : 'El último estado guardado no es válido'
        }
      >
        {`El objeto ${shortHex(latest.object_sha256)}, guardado el ${formatUtc(latest.stored_at_utc)}, no cumple su contrato o su nombre no es el hash de su contenido. buoh no busca uno anterior para no ocultar una escritura mala.`}
      </Callout>
    );
  }
  const view = engineView(document);
  if (document.schema_version === '1.0.0') {
    return <StatusDetail status={view} />;
  }
  const { search } = document;
  return (
    <>
      {search === null ? null : (
        <>
          <PhasePath search={search} />
          <Progress note={document} search={search} />
        </>
      )}
      <Agenda agenda={document.agenda} />
      <StatusDetail status={view} />
    </>
  );
}

/** Si el actualizador rechazó un commit y la frase de arriba no lo dice ya (regla 3 de §5). */
function rejectedBelow(data: LaboratoryEngine, health: EngineHealth): boolean {
  const { latest } = data;
  const document = latest === null ? null : latest.source === 'note' ? latest.note : latest.status;
  return document?.last_update?.result === 'rejected' && health.rule !== 'updater_stopped';
}

function ReadyView({
  state,
  nowMs,
}: {
  readonly state: Extract<EngineState, { kind: 'ready' }>;
  readonly nowMs: number | null;
}) {
  const { data } = state;
  const health = engineHealth(data);
  return (
    <div className="w-stack">
      <HealthLine health={health} />
      {state.refreshFailure === null ? null : (
        <Callout tone="naranja" icon="alertTriangle" title="No se pudo actualizar">
          {`${describeFailure(state.refreshFailure)} Lo que se ve es la última lectura buena, y se vuelve a pedir en ${String(ENGINE_REFRESH_MS / 1000)} s.`}
        </Callout>
      )}
      {rejectedBelow(data, health) ? (
        <Callout tone="naranja" icon="alertTriangle" title="El motor no se actualiza solo">
          El actualizador rechazó un commit: el motor sigue con su versión y no vuelve a
          actualizarse solo hasta que el propietario lo destrabe con el script del VPS (ADR-0023
          §9).
        </Callout>
      ) : null}
      <LatestDetail data={data} />
      {data.future_notes ? (
        <Callout tone="naranja" icon="alertTriangle" title="Notas con una hora futura">
          buoh dejó fuera una carpeta de notas con una hora posterior a la de la lectura: el reloj
          del VPS puede estar desajustado, o alguien escribió una nota falsa. Pide al VPS un
          diagnóstico (runbook del motor, «El diagnóstico»).
        </Callout>
      ) : null}
      <p className="b-secondary w-small">
        {`Leído en la API el ${formatUtc(data.read_at_utc)}${nowMs === null ? '' : `; llegó hace ${receivedAgoText(nowMs - state.receivedAtMs)}`}. La página lo vuelve a pedir cada ${String(ENGINE_REFRESH_MS / 1000)} s mientras está a la vista; eso no renueva la sesión, que se cierra tras 1 hora sin actividad tuya (ADR-0019 §2).`}
      </p>
    </div>
  );
}

/**
 * El panel del motor de investigación (ADR-0023 §10; ADR-0027 §1, puntos 1 a 5, y §4 a §6, PR 3a
 * de su §9; concepto de interfaz §16): arriba, su salud en una frase; debajo, el camino de las
 * fases, el avance con su pronóstico, la agenda y las cifras de su última nota de cada minuto o, si
 * es más nuevo, de su último estado de cada hora. Recibe la lectura y la hora del navegador, que
 * solo dice hace cuánto llegó, y no pide nada.
 */
export function MotorView({
  state,
  nowMs = null,
}: {
  readonly state: EngineState;
  readonly nowMs?: number | null;
}) {
  return (
    <Card
      title="Motor de investigación"
      subtitle="Su salud y su última nota de cada minuto, o su último estado de cada hora"
      headingLevel={2}
    >
      {state.kind === 'loading' ? (
        <p className="b-secondary">Cargando el estado del motor…</p>
      ) : state.kind === 'failed' ? (
        state.failure.code === 'unauthenticated' ? (
          <Callout tone="naranja" icon="lock" title="La sesión se cerró">
            La sesión ya no vale: se cierra tras 1 hora sin actividad tuya, a las 24 horas o si la
            cierras desde otra. Las actualizaciones solas no la renuevan, y el panel dejó de pedir
            el estado del motor.
            <p>
              <Link className="w-link" href="/acceso">
                Iniciar sesión
              </Link>
            </p>
          </Callout>
        ) : (
          <Callout tone="rojo" icon="alertTriangle" title="No se pudo cargar el estado del motor">
            {describeFailure(state.failure)}
          </Callout>
        )
      ) : (
        <ReadyView state={state} nowMs={nowMs} />
      )}
      <p className="b-secondary w-small">
        El motor corre en su VPS y nunca opera: busca y propone, y lo que dice este panel lo dice el
        motor, no es evidencia hasta que buoh lo repite. Las horas son UTC.
      </p>
    </Card>
  );
}
