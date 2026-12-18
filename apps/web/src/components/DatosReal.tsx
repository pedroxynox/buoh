'use client';

import type { DataDataset } from '@buoh/contracts';
import { Card } from '@buoh/design-system/react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { PageHeader } from './AppShell';
import { api, ApiCallError, describeFailure } from './auth/api';
import { DatasetsPublicadosView, type DatasetsState } from './datos/DatasetsPublicados';
import { DatasetDetalle } from './datos/Detalle';
import {
  CLOSED,
  goToPage,
  pageFailed,
  pageReceived,
  toggleSequence,
  type PagesStep,
  type SequencePages,
} from './datos/paginas';
import { loadPageOrLast } from './Paginas';
import { Ventana } from './Ventana';

type Pages = ReadonlyMap<string, SequencePages>;

/** El dataset de la ventana flotante, con su secuencia. */
interface OpenDataset {
  readonly sequence: string;
  readonly dataset: DataDataset;
}

/**
 * Datos de la web servida por la API (concepto de interfaz §14; ADR-0032 §2): pide al abrir la página
 * el resumen de cada secuencia y guarda la hora de la lectura, porque no se actualiza sola. Al abrir
 * una secuencia pide su página 1, y al pulsar un número, esa, de 20 en 20; si la pedida pasa de la
 * última, porque la secuencia cambió, pide la última. Guarda las leídas mientras la página sigue
 * abierta. El detalle de un dataset, con su identificador y sus incidencias por tipo y gravedad, se
 * abre en la ventana flotante (ADR-0032 §3). Sin sesión, invita a iniciarla.
 */
export function DatosReal() {
  const [state, setState] = useState<DatasetsState>({ kind: 'loading' });
  const [pages, setPages] = useState<Pages>(new Map());
  const [detail, setDetail] = useState<OpenDataset | null>(null);
  // Las páginas de ahora, para decidir qué pedir, y si la página sigue abierta.
  const latest = useRef<Pages>(pages);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    api
      .dataDatasetSummaries()
      .then((data) => {
        if (!mounted.current) return;
        setState({ kind: 'ready', data, readAtUtc: new Date().toISOString() });
      })
      .catch((caught: unknown) => {
        if (mounted.current) {
          setState({
            kind: 'error',
            message:
              caught instanceof ApiCallError
                ? describeFailure(caught.failure)
                : 'No se pudieron cargar los datasets publicados.',
            unauthenticated:
              caught instanceof ApiCallError && caught.failure.code === 'unauthenticated',
          });
        }
      });
    return () => {
      mounted.current = false;
    };
  }, []);

  const update = useCallback(
    (sequence: string, next: (current: SequencePages) => SequencePages) => {
      const all = new Map(latest.current).set(
        sequence,
        next(latest.current.get(sequence) ?? CLOSED),
      );
      latest.current = all;
      setPages(all);
    },
    [],
  );

  /** Da el paso y, si dice qué página pedir, la pide y guarda lo que llegue. */
  const step = useCallback(
    (sequence: string, take: (current: SequencePages) => PagesStep) => {
      const { state: next, request } = take(latest.current.get(sequence) ?? CLOSED);
      update(sequence, () => next);
      if (request === null) return;
      loadPageOrLast(api.dataDatasetsPage, sequence, request)
        .then((page) => {
          if (!mounted.current) return;
          const readAtUtc = new Date().toISOString();
          update(sequence, (now) => pageReceived(now, request, page, readAtUtc));
        })
        .catch((caught: unknown) => {
          if (!mounted.current) return;
          update(sequence, (now) =>
            pageFailed(
              now,
              request,
              caught instanceof ApiCallError
                ? describeFailure(caught.failure)
                : 'No se pudo cargar la página de datasets.',
              caught instanceof ApiCallError && caught.failure.code === 'unauthenticated',
            ),
          );
        });
    },
    [update],
  );

  const onToggle = useCallback(
    (sequence: string) => {
      step(sequence, toggleSequence);
    },
    [step],
  );

  const onPage = useCallback(
    (sequence: string, page: number) => {
      step(sequence, (current) => goToPage(current, page));
    },
    [step],
  );

  const onOpen = useCallback((sequence: string, dataset: DataDataset) => {
    setDetail({ sequence, dataset });
  }, []);

  const onClose = useCallback(() => {
    setDetail(null);
  }, []);

  return (
    <>
      <PageHeader
        eyebrow="Datos"
        title="¿Puedo confiar en estos datos?"
        summary="Cada dataset publicado tiene un identificador que permite reconstruirlo igual, y buoh lo comprueba en dos modos poco después de publicarlo. Los datasets no vencen."
      />

      <DatasetsPublicadosView
        state={state}
        pages={pages}
        openId={detail?.dataset.dataset_id ?? null}
        onToggle={onToggle}
        onPage={onPage}
        onOpen={onOpen}
      />

      <Ventana open={detail !== null} title="Detalle del dataset" onClose={onClose}>
        {detail === null ? null : (
          <DatasetDetalle dataset={detail.dataset} sequence={detail.sequence} />
        )}
      </Ventana>

      <div className="w-grid w-grid--2">
        <Card title="Cómo se verifica" subtitle="Dos modos, sin contactar a la fuente">
          <ol className="b-secondary w-small w-stack">
            <li>
              Comprobación: se leen sus objetos y se comprueba cada hash, sin recalcular nada.
            </li>
            <li>
              Recálculo: se vuelven a derivar los ticks, las incidencias y las condiciones de sus
              frames crudos, con las mismas versiones.
            </li>
            <li>En los dos, el identificador tiene que salir idéntico al publicado.</li>
          </ol>
        </Card>
        <Card title="Qué nunca pasa" subtitle="Reglas de los datos">
          <ul className="b-secondary w-small w-stack">
            <li>Un dato crudo no se reescribe.</li>
            <li>Un hueco no se rellena ni se suaviza.</li>
            <li>
              La incidencia de un dataset no desaparece al resolverse: queda en el dataset, que no
              vence. Su detalle las cuenta por tipo y gravedad; la lista de cada una todavía no está
              en la web.
            </li>
          </ul>
        </Card>
      </div>
    </>
  );
}
