'use client';

import { Card } from '@buoh/design-system/react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { PageHeader } from './AppShell';
import { api, ApiCallError, describeFailure } from './auth/api';
import { DatasetsPublicadosView, type DatasetsState } from './datos/DatasetsPublicados';
import {
  firstPage,
  olderFailed,
  olderReceived,
  showNewer,
  showOlder,
  type SequencePages,
} from './datos/paginas';

type Pages = ReadonlyMap<string, SequencePages>;

/**
 * Datos de la web servida por la API (concepto de interfaz §14; ADR-0020 §10): pide al abrir la página
 * los datasets publicados, del más nuevo al más viejo, con su verificación, y guarda la hora de la
 * lectura, porque no se actualiza sola. De una secuencia con más de una página, pide las más viejas
 * al pulsar su botón, de una en una, y guarda las leídas (ADR-0019 §8). Las incidencias de cada
 * dataset se cuentan por tipo y gravedad: ninguna pantalla las muestra todavía una por una. Sin
 * sesión, invita a iniciarla.
 */
export function DatosReal() {
  const [state, setState] = useState<DatasetsState>({ kind: 'loading' });
  const [pages, setPages] = useState<Pages>(new Map());
  // Las páginas de ahora, para pedir desde la última que se ve, y si la página sigue abierta.
  const latest = useRef<Pages>(pages);
  const mounted = useRef(true);
  // Las secuencias con una página siguiente en camino: una sola a la vez.
  const reading = useRef(new Set<string>());

  useEffect(() => {
    latest.current = pages;
  }, [pages]);

  useEffect(() => {
    let active = true;
    mounted.current = true;
    api
      .dataDatasets()
      .then((data) => {
        if (!active) return;
        const readAtUtc = new Date().toISOString();
        setPages(
          new Map(data.sequences.map((group) => [group.sequence, firstPage(group, readAtUtc)])),
        );
        setState({ kind: 'ready', data, readAtUtc });
      })
      .catch((caught: unknown) => {
        if (active) {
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
      active = false;
      mounted.current = false;
    };
  }, []);

  const update = useCallback(
    (sequence: string, next: (current: SequencePages) => SequencePages) => {
      setPages((all) => {
        const current = all.get(sequence);
        return current === undefined ? all : new Map(all).set(sequence, next(current));
      });
    },
    [],
  );

  const onNewer = useCallback(
    (sequence: string) => {
      update(sequence, showNewer);
    },
    [update],
  );

  const onOlder = useCallback(
    (sequence: string) => {
      const current = latest.current.get(sequence);
      if (current === undefined || reading.current.has(sequence)) return;
      const { before } = showOlder(current);
      update(sequence, (now) => showOlder(now).state);
      if (before === null) return;
      // Mientras se lee, los botones de la secuencia no responden: la respuesta es de esta página.
      reading.current.add(sequence);
      api
        .dataDatasetsBefore(sequence, before)
        .then((group) => {
          reading.current.delete(sequence);
          if (!mounted.current) return;
          const readAtUtc = new Date().toISOString();
          update(sequence, (now) => olderReceived(now, group, readAtUtc));
        })
        .catch((caught: unknown) => {
          reading.current.delete(sequence);
          if (!mounted.current) return;
          update(sequence, (now) =>
            olderFailed(
              now,
              caught instanceof ApiCallError
                ? describeFailure(caught.failure)
                : 'No se pudieron cargar los datasets más viejos.',
              caught instanceof ApiCallError && caught.failure.code === 'unauthenticated',
            ),
          );
        });
    },
    [update],
  );

  return (
    <>
      <PageHeader
        eyebrow="Datos"
        title="¿Puedo confiar en estos datos?"
        summary="Cada dataset publicado tiene un identificador que permite reconstruirlo igual, y buoh lo comprueba en dos modos poco después de publicarlo. Los datasets no vencen."
      />

      <DatasetsPublicadosView state={state} pages={pages} onNewer={onNewer} onOlder={onOlder} />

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
              vence. Aquí se cuentan por tipo; la lista de cada una todavía no está en la web.
            </li>
          </ul>
        </Card>
      </div>
    </>
  );
}
