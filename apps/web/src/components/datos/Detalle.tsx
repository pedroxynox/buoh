'use client';

import type { DataDataset } from '@buoh/contracts';
import { Callout, SeverityTag } from '@buoh/design-system/react';
import { formatUtc } from '@buoh/prototype-data';
import { useState } from 'react';
import { DataMeta } from '../Pieces';
import {
  datasetEnd,
  datasetOrigin,
  datasetPeriod,
  datasetRecords,
  incidentCountText,
  sequenceTitle,
  verificationText,
} from './datasets';

type Verification = DataDataset['verifications']['verify_only'];

/** El último resultado de un modo y, si lo hay, su hora. */
function verificationLine(verification: Verification): string {
  return verification === null
    ? verificationText(verification)
    : `${verificationText(verification)}, el ${formatUtc(verification.verified_at_utc)}`;
}

/** Lo que pasó al copiar el identificador, dicho también al lector de pantalla. */
type CopyState = 'idle' | 'copied' | 'failed';

/**
 * El botón que copia el `dataset_id` entero. Sin permiso del navegador, como en una página que no es
 * HTTPS, lo dice: el identificador sigue a la vista para seleccionarlo.
 */
function CopyButton({ text }: { readonly text: string }) {
  const [state, setState] = useState<CopyState>('idle');
  return (
    <span className="w-row">
      <button
        type="button"
        className="b-button b-button--secondary"
        onClick={() => {
          // Fuera de HTTPS el navegador no da el portapapeles: `clipboard` no existe.
          if (typeof navigator === 'undefined' || !('clipboard' in navigator)) {
            setState('failed');
            return;
          }
          navigator.clipboard.writeText(text).then(
            () => {
              setState('copied');
            },
            () => {
              setState('failed');
            },
          );
        }}
      >
        Copiar el identificador
      </button>
      <span className="b-secondary w-small" aria-live="polite">
        {state === 'copied'
          ? 'Copiado.'
          : state === 'failed'
            ? 'No se pudo copiar: selecciónalo a mano.'
            : ''}
      </span>
    </span>
  );
}

/**
 * El detalle de un dataset publicado, dentro de la ventana flotante (ADR-0032 §2 y §3; concepto de
 * interfaz §14): su `dataset_id` entero, con el botón para copiarlo, sus incidencias por tipo y
 * gravedad y los demás datos de su fila, sin controles para cambiar nada.
 */
export function DatasetDetalle({
  dataset,
  sequence,
}: {
  readonly dataset: DataDataset;
  readonly sequence: string;
}) {
  const { verify_only: verifyOnly, recompute } = dataset.verifications;
  return (
    <div className="w-stack">
      <section className="w-stack">
        <h3>Identificador</h3>
        <DataMeta items={[['dataset_id', <span className="b-num">{dataset.dataset_id}</span>]]} />
        <CopyButton text={dataset.dataset_id} />
      </section>
      <section className="w-stack">
        <h3>Incidencias</h3>
        {dataset.incidents.length === 0 ? (
          <p className="w-small">Ninguna.</p>
        ) : (
          <ul className="w-stack w-small">
            {dataset.incidents.map((item) => (
              <li key={`${item.incident_type} ${item.severity}`} className="w-row">
                <span>{incidentCountText(item.incident_type, item.count)}</span>
                <SeverityTag severity={item.severity} />
              </li>
            ))}
          </ul>
        )}
        {dataset.incident_count === 0 ? null : (
          <Callout tone="niebla" icon="info" title="Quedan en el dataset">
            Una incidencia no desaparece al resolverse: queda en el dataset, que no vence. La lista
            de cada una todavía no está en la web.
          </Callout>
        )}
      </section>
      <section>
        <h3>Su fila</h3>
        <DataMeta
          items={[
            ['Secuencia', sequenceTitle(sequence)],
            ['Símbolos', dataset.symbols.join(', ')],
            ['Publicado', formatUtc(dataset.published_at_utc)],
            ['Período', datasetPeriod(dataset)],
            ['Origen', datasetOrigin(dataset)],
            ['Registros', datasetRecords(dataset)],
            ['Final', datasetEnd(dataset)],
            ['Comprobación', verificationLine(verifyOnly)],
            ['Recálculo', verificationLine(recompute)],
            ['Reglas', `${dataset.quality_rule_version}, perfil ${dataset.quality_profile_id}`],
          ]}
        />
      </section>
    </div>
  );
}
