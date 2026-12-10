'use client';

import { Card } from '@buoh/design-system/react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { PageHeader } from './AppShell';
import { api, ApiCallError, describeFailure } from './auth/api';
import { BacktestsView, BacktestView, type BacktestState } from './laboratorio/Backtests';
import { BusquedasView, BusquedaView, type SearchState } from './laboratorio/Busquedas';
import { InformesView, InformeView, type ReportState } from './laboratorio/Informes';
import { MotorView, type EngineState } from './laboratorio/Motor';
import { VersionesView, VersionView, type VersionState } from './laboratorio/Versiones';

function failureOf(caught: unknown, fallback: string) {
  return {
    message: caught instanceof ApiCallError ? describeFailure(caught.failure) : fallback,
    unauthenticated: caught instanceof ApiCallError && caught.failure.code === 'unauthenticated',
  };
}

/**
 * Lo que se pide una vez al abrir la página: leyendo, la respuesta con la hora de su lectura o el
 * fallo con su texto fijo. Una respuesta que llega después de cerrar la página no se usa.
 */
function useLoaded<T>(load: () => Promise<T>, fallback: string) {
  type State =
    | { readonly kind: 'loading' }
    | { readonly kind: 'error'; readonly message: string; readonly unauthenticated: boolean }
    | { readonly kind: 'ready'; readonly data: T; readonly readAtUtc: string };
  const [state, setState] = useState<State>({ kind: 'loading' });
  useEffect(() => {
    let active = true;
    load()
      .then((data) => {
        if (active) setState({ kind: 'ready', data, readAtUtc: new Date().toISOString() });
      })
      .catch((caught: unknown) => {
        if (active) setState({ kind: 'error', ...failureOf(caught, fallback) });
      });
    return () => {
      active = false;
    };
  }, [load, fallback]);
  return state;
}

/**
 * Lo que se pide al elegir un elemento de una lista: ninguno, leyendo, la respuesta o el fallo. La
 * respuesta de uno elegido antes no reemplaza la del último.
 */
function useSelected<T>(load: (id: string) => Promise<T>, fallback: string) {
  type State =
    | { readonly kind: 'none' }
    | { readonly kind: 'loading'; readonly id: string }
    | {
        readonly kind: 'error';
        readonly id: string;
        readonly message: string;
        readonly unauthenticated: boolean;
      }
    | { readonly kind: 'ready'; readonly id: string; readonly data: T; readonly readAtUtc: string };
  const [state, setState] = useState<State>({ kind: 'none' });
  const requested = useRef<string | null>(null);
  useEffect(
    () => () => {
      requested.current = null;
    },
    [],
  );
  const select = useCallback(
    (id: string) => {
      requested.current = id;
      setState({ kind: 'loading', id });
      load(id)
        .then((data) => {
          if (requested.current === id) {
            setState({ kind: 'ready', id, data, readAtUtc: new Date().toISOString() });
          }
        })
        .catch((caught: unknown) => {
          if (requested.current === id) {
            setState({ kind: 'error', id, ...failureOf(caught, fallback) });
          }
        });
    },
    [load, fallback],
  );
  return [state, select, state.kind === 'none' ? null : state.id] as const;
}

const loadEngine = () => api.laboratoryEngine();
const loadSearches = () => api.laboratorySearches();
const loadSearch = (id: string) => api.laboratorySearch(id);
const loadBacktests = () => api.laboratoryBacktests();
const loadBacktest = (id: string) => api.laboratoryBacktest(id);
const loadReports = () => api.laboratoryReports();
const loadReport = (id: string) => api.laboratoryReport(id);
const loadVersions = () => api.strategyVersions();
const loadVersion = (id: string) => api.strategyVersion(id);

/**
 * Laboratorio de la web servida por la API (ADR-0022 §10 y §13, PR 5; ADR-0023 §10, PR 6b de su
 * §14; ADR-0024 §10, PR 6b de su §12; concepto de interfaz §15 a §17): pide al abrir la página el
 * última nota o el último estado del motor de investigación, sus búsquedas, las repeticiones de sus finalistas, sus
 * informes semanales y las versiones de estrategia de la cuenta y, al elegir una búsqueda, una
 * repetición, un informe o una versión, su detalle, y guarda la hora de cada lectura, porque no se
 * actualiza sola. No aprueba, no rechaza, no arranca ni para nada: la aprobación llega
 * con la evaluación, cuando existe el informe que la justifica. Sin sesión, invita a iniciarla.
 */
export function LaboratorioReal() {
  const engine = useLoaded(loadEngine, 'No se pudo cargar el estado del motor.');
  const searches = useLoaded(loadSearches, 'No se pudieron cargar las búsquedas.');
  const backtests = useLoaded(loadBacktests, 'No se pudieron cargar las repeticiones.');
  const reports = useLoaded(loadReports, 'No se pudieron cargar los informes.');
  const versions = useLoaded(loadVersions, 'No se pudieron cargar las versiones de estrategia.');
  const [search, selectSearch, searchId] = useSelected(
    loadSearch,
    'No se pudo cargar la búsqueda.',
  );
  const [backtest, selectBacktest, backtestId] = useSelected(
    loadBacktest,
    'No se pudo cargar la repetición.',
  );
  const [report, selectReport, reportId] = useSelected(loadReport, 'No se pudo cargar el informe.');
  const [version, selectVersion, versionId] = useSelected(
    loadVersion,
    'No se pudo cargar la versión.',
  );

  const engineState: EngineState =
    engine.kind === 'ready' ? { kind: 'ready', data: engine.data } : engine;
  const searchState: SearchState =
    search.kind === 'loading' || search.kind === 'error'
      ? { ...search, searchId: search.id }
      : search;
  const backtestState: BacktestState =
    backtest.kind === 'loading' || backtest.kind === 'error'
      ? { ...backtest, backtestId: backtest.id }
      : backtest;
  const reportState: ReportState =
    report.kind === 'loading' || report.kind === 'error'
      ? { ...report, reportId: report.id }
      : report;
  const versionState: VersionState =
    version.kind === 'loading' || version.kind === 'error'
      ? { ...version, versionId: version.id }
      : version;

  const hasSearches = searches.kind === 'ready' && searches.data.searches.length > 0;
  const hasBacktests = backtests.kind === 'ready' && backtests.data.backtests.length > 0;
  const hasReports = reports.kind === 'ready' && reports.data.reports.length > 0;
  const hasVersions = versions.kind === 'ready' && versions.data.versions.length > 0;

  return (
    <>
      <PageHeader
        eyebrow="Laboratorio"
        title="¿Esta estrategia tiene evidencia?"
        summary="El motor de investigación busca estrategias en su VPS y propone las pocas que pasan una búsqueda honesta. Aquí se ven su estado, sus búsquedas, la repetición de cada finalista con el evaluador de buoh y su contexto, y sus informes semanales, y cada versión de estrategia con sus reglas en palabras y su ciclo de vida; su informe de evidencia y la aprobación para shadow llegan con la evaluación."
      />

      <MotorView state={engineState} />
      <BusquedasView state={searches} selectedId={searchId} onSelect={selectSearch} />
      {hasSearches ? <BusquedaView state={searchState} /> : null}
      <BacktestsView state={backtests} selectedId={backtestId} onSelect={selectBacktest} />
      {hasBacktests ? <BacktestView state={backtestState} /> : null}
      <InformesView state={reports} selectedId={reportId} onSelect={selectReport} />
      {hasReports ? <InformeView state={reportState} /> : null}
      <VersionesView state={versions} selectedId={versionId} onSelect={selectVersion} />
      {hasVersions ? <VersionView state={versionState} /> : null}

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
              sus pérdidas: llega con la evaluación.
            </li>
            <li>
              La réplica de cada repetición en la API, que es la evidencia, y la prueba fuera de
              muestra: llegan con la evaluación. Las repeticiones de esta página corrieron en el VPS
              y son investigación.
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
