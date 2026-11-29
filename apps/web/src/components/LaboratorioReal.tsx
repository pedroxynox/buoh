'use client';

import { Card } from '@buoh/design-system/react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { PageHeader } from './AppShell';
import { api, ApiCallError, describeFailure } from './auth/api';
import {
  VersionesView,
  VersionView,
  type VersionsState,
  type VersionState,
} from './laboratorio/Versiones';

function failureOf(caught: unknown, fallback: string) {
  return {
    message: caught instanceof ApiCallError ? describeFailure(caught.failure) : fallback,
    unauthenticated: caught instanceof ApiCallError && caught.failure.code === 'unauthenticated',
  };
}

/**
 * Laboratorio de la web servida por la API (ADR-0022 §10 y §13, PR 5; concepto de interfaz §15): pide
 * al abrir la página las versiones de estrategia de la cuenta y, al elegir una, sus reglas y su ciclo
 * de vida, y guarda la hora de cada lectura, porque no se actualiza sola. No aprueba, no rechaza ni
 * edita nada: la aprobación llega con la evaluación, cuando existe el informe que la justifica. Sin
 * sesión, invita a iniciarla.
 */
export function LaboratorioReal() {
  const [versions, setVersions] = useState<VersionsState>({ kind: 'loading' });
  const [version, setVersion] = useState<VersionState>({ kind: 'none' });
  // La última versión pedida: la respuesta de una elegida antes no la reemplaza.
  const requested = useRef<string | null>(null);

  useEffect(() => {
    let active = true;
    api
      .strategyVersions()
      .then((data) => {
        if (active) setVersions({ kind: 'ready', data, readAtUtc: new Date().toISOString() });
      })
      .catch((caught: unknown) => {
        if (active) {
          setVersions({
            kind: 'error',
            ...failureOf(caught, 'No se pudieron cargar las versiones de estrategia.'),
          });
        }
      });
    return () => {
      active = false;
      requested.current = null;
    };
  }, []);

  const select = useCallback((versionId: string) => {
    requested.current = versionId;
    setVersion({ kind: 'loading', versionId });
    api
      .strategyVersion(versionId)
      .then((data) => {
        if (requested.current === versionId) {
          setVersion({ kind: 'ready', data, readAtUtc: new Date().toISOString() });
        }
      })
      .catch((caught: unknown) => {
        if (requested.current === versionId) {
          setVersion({
            kind: 'error',
            versionId,
            ...failureOf(caught, 'No se pudo cargar la versión.'),
          });
        }
      });
  }, []);

  const selectedId =
    version.kind === 'none'
      ? null
      : version.kind === 'ready'
        ? version.data.version_id
        : version.versionId;
  const hasVersions = versions.kind === 'ready' && versions.data.versions.length > 0;

  return (
    <>
      <PageHeader
        eyebrow="Laboratorio"
        title="¿Esta estrategia tiene evidencia?"
        summary="Cada estrategia es una versión inmutable que propone el motor de investigación. Aquí se ven sus reglas en palabras y su ciclo de vida; su informe de evidencia y la aprobación para shadow llegan con el backtest y la evaluación."
      />

      <VersionesView state={versions} selectedId={selectedId} onSelect={select} />
      {hasVersions ? <VersionView state={version} /> : null}

      <div className="w-grid w-grid--2">
        <Card title="Cómo llega una versión a shadow" subtitle="Ciclo de vida">
          <ol className="b-secondary w-small w-stack">
            <li>Borrador: el motor de investigación la congela y la registra.</li>
            <li>
              Revisada: buoh comprueba que su registro previo está completo y la vuelve a evaluar
              con su propio evaluador, con sus variantes y sus filtros: tiene que dar lo mismo que
              en el motor. Si no, la retira.
            </li>
            <li>
              Activa en shadow: solo el propietario la aprueba, desde esta sección, después de ver
              su informe. Eso crea una versión nueva, igual salvo el modo y la referencia a la
              congelada.
            </li>
            <li>
              En pausa: la detiene el motor shadow, por ejemplo por datos degradados o por la caída
              máxima, la pausa una deriva o la pausa el propietario. Cada pausa lleva su causa.
            </li>
            <li>
              Retirada: buoh la retira si no pasa la revisión, o el propietario la retira o la
              rechaza. Es su último estado.
            </li>
          </ol>
        </Card>
        <Card title="Qué todavía no está" subtitle="Lo que llega con las entregas siguientes">
          <ul className="b-secondary w-small w-stack">
            <li>
              El informe de evidencia de cada versión, con sus tramos fuera de muestra, sus costes y
              sus pérdidas: llega con el backtest y la evaluación.
            </li>
            <li>Aprobar o rechazar una versión: llega con la evaluación, junto a su informe.</li>
            <li>
              Las detenciones del motor shadow: quedan en su registro, y una versión detenida se
              mostrará en pausa con su causa cuando llegue el motor.
            </li>
          </ul>
        </Card>
      </div>
    </>
  );
}
