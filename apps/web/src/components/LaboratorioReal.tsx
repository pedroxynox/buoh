'use client';

import { Card } from '@buoh/design-system/react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { LaboratorySearchBacktests } from '@buoh/contracts';
import { PageHeader } from './AppShell';
import { api, ApiCallError, describeFailure } from './auth/api';
import {
  AccionConfirmacionView,
  ACTION_DIALOG_TITLE,
  actionRequest,
  SenalesVersionView,
  type ActionDraft,
  type EngineLogState,
  type SignalsEngineState,
} from './laboratorio/Acciones';
import { HelpLink } from './laboratorio/Ayuda';
import {
  BACKTEST_DIALOG_TITLE,
  BacktestView,
  type BacktestsPageState,
  type BacktestState,
} from './laboratorio/Backtests';
import {
  ConfirmacionView,
  DECISION_DIALOG_TITLE,
  decisionRequest,
  EvidenciaView,
  type DecisionDraft,
  type EvidenceState,
  type ShadowState,
} from './laboratorio/Evidencia';
import {
  BusquedasView,
  BusquedaView,
  SEARCH_DIALOG_TITLE,
  type SearchState,
} from './laboratorio/Busquedas';
import { type FinalistsState } from './laboratorio/Finalistas';
import { type ConfirmationState } from './laboratorio/Confirmacion';
import { confirmable, RepeticionesView } from './laboratorio/Repeticiones';
import { loadPageOrLast } from './Paginas';
import { InformesView, InformeView, type ReportState } from './laboratorio/Informes';
import {
  currentSearchId,
  knownSearchId,
  nextSearchGeneration,
  useLaboratoryEngine,
} from './laboratorio/store-motor';
import { VersionesView, VersionView, type VersionState } from './laboratorio/Versiones';
import { Ventana } from './Ventana';

function failureOf(caught: unknown, fallback: string) {
  return {
    message: caught instanceof ApiCallError ? describeFailure(caught.failure) : fallback,
    unauthenticated: caught instanceof ApiCallError && caught.failure.code === 'unauthenticated',
  };
}

/**
 * Lo que se pide al abrir la página y, con `generation`, otra vez cada vez que cambia: leyendo, la
 * respuesta con la hora de su lectura o el fallo con su texto fijo. Una respuesta que llega después
 * de cerrar la página no se usa.
 */
function useLoaded<T>(load: () => Promise<T>, fallback: string, generation = 0) {
  type State =
    | { readonly kind: 'loading' }
    | { readonly kind: 'error'; readonly message: string; readonly unauthenticated: boolean }
    | {
        readonly kind: 'ready';
        readonly data: T;
        readonly readAtUtc: string;
        /** La de la petición que la trajo: mientras llega la siguiente, sigue a la vista esta. */
        readonly generation: number;
      };
  const [state, setState] = useState<State>({ kind: 'loading' });
  useEffect(() => {
    let active = true;
    load()
      .then((data) => {
        if (active) {
          setState({ kind: 'ready', data, readAtUtc: new Date().toISOString(), generation });
        }
      })
      .catch((caught: unknown) => {
        // También al volver a pedirla: el fallo se dice, no se esconde detrás de la lista anterior.
        if (active) setState({ kind: 'error', ...failureOf(caught, fallback) });
      });
    return () => {
      active = false;
    };
  }, [load, fallback, generation]);
  return state;
}

/**
 * Las veces que cambió la búsqueda en curso del motor desde su primera respuesta: las búsquedas y
 * los informes se vuelven a pedir con cada cambio (ADR-0027 §6).
 */
function useSearchGeneration(id: string | null | undefined): number {
  const [state, setState] = useState<{
    readonly id: string | null | undefined;
    readonly generation: number;
  }>({ id: undefined, generation: 0 });
  // Se ajusta al pintar, como recomienda React para un estado que sigue a otro valor.
  const next = nextSearchGeneration(state, id);
  if (next !== state) {
    setState(next);
  }
  return next.generation;
}

/**
 * Lo que se pide al elegir un elemento de una lista: ninguno, leyendo, la respuesta o el fallo. La
 * respuesta de uno elegido antes no reemplaza la del último, y `clear` vuelve a ninguno, sin esperar
 * a la que falta.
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
  const clear = useCallback(() => {
    requested.current = null;
    setState({ kind: 'none' });
  }, []);
  return [state, select, state.kind === 'none' ? null : state.id, clear] as const;
}

const loadSearches = () => api.laboratorySearches();
const loadSearch = (id: string) => api.laboratorySearch(id);
const loadFinalists = (id: string) => api.laboratorySearchFinalists(id);
/** La clave de una página de repeticiones: la búsqueda y el número, separados por un espacio. */
const pageKey = (searchId: string, page: number) => `${searchId} ${String(page)}`;
/** Una página de repeticiones por su clave, o la última si pasa de ella. */
const loadBacktestsPage = (key: string) => {
  const [searchId = '', page = '1'] = key.split(' ');
  return loadPageOrLast(api.laboratorySearchBacktests, searchId, Number(page));
};
const loadConfirmation = (id: string) => api.laboratorySearchConfirmation(id);
/** Una página de las repeticiones de la confirmación por su clave, o la última si pasa de ella. */
const loadConfirmationPage = (key: string) => {
  const [searchId = '', page = '1'] = key.split(' ');
  return loadPageOrLast(api.laboratoryConfirmationBacktests, searchId, Number(page));
};
const loadBacktest = (id: string) => api.laboratoryBacktest(id);
const loadReports = () => api.laboratoryReports();
const loadReport = (id: string) => api.laboratoryReport(id);
const loadVersions = () => api.strategyVersions();
const loadVersion = (id: string) => api.strategyVersion(id);
const loadEvidence = (id: string) => api.strategyEvidence(id);
const loadSignalsEngine = () => api.signalsEngine();
const loadEngineLog = (id: string) => api.strategyEngineLog(id);
const loadShadowReport = (id: string) => api.strategyShadowReport(id);

/**
 * Laboratorio de la web servida por la API (ADR-0022 §10 y §13, PR 5; ADR-0023 §10, PR 6b de su
 * §14; ADR-0024 §10, PR 6b de su §12; ADR-0027 §6, PR 3a y PR 4a de su §9; concepto de interfaz
 * §15 a §17; ADR-0032 §3 y §5): pide al abrir la página las búsquedas del motor de investigación,
 * sus informes semanales y las versiones de estrategia de la cuenta y, al elegir un informe o una
 * versión, su detalle, y guarda la hora de cada lectura. El detalle de una búsqueda y el de una
 * repetición se abren en la ventana flotante. Al abrir la fila de una búsqueda con resumen pide sus
 * 5 finalistas con menor caída (ADR-0027 §6, PR 5b de su §9) y la página 1 de sus repeticiones, de
 * 10 en 10, y el botón de cada finalista abre su repetición. En una búsqueda del oro en velas pide
 * también su confirmación en ticks y la página 1 de sus repeticiones en ticks (PR 3d2 de ADR-0033 §9). El panel del motor está en su propia sección, Motor, y el
 * glosario en `/laboratorio/glosario/` (ADR-0032 §4 y §6), pero la página sigue pidiendo la nota
 * del motor cada 30 segundos con la página a la vista (`store-motor.ts`), sin mostrarla, para
 * marcar la búsqueda en curso y volver a pedir las búsquedas y los informes cuando cambia (ADR-0032
 * §5); lo demás no se actualiza solo. El resultado de cada búsqueda y el informe semanal van
 * también en frases, y el «?» de cada tarjeta lleva a su tabla del glosario (ADR-0027 §1, puntos 8,
 * 9 y 11). Al elegir una versión pide también su informe de evidencia (ADR-0025 §11, PR 7 de su
 * §15), y sus botones abren en la ventana flotante la confirmación de la aprobación o del rechazo:
 * solo al confirmarla manda la decisión, y después vuelve a pedir las versiones, la versión y su
 * informe. Desde el PR 5 de ADR-0026 §13 pide también, al abrir la página y tras cada decisión o
 * acción, el último estado del motor de señales, que marca en pausa una versión que el motor tiene
 * detenida, y, al elegir una versión de shadow, su registro del motor; los botones de su tarjeta
 * abren la confirmación de la pausa, la reanudación o la retirada, y solo al confirmarla manda la
 * acción, con el token CSRF, y vuelve a pedir lo mismo que tras una decisión, también el registro.
 * Desde el PR 7c, al elegir una versión de shadow pide también lo que liquidó y su deriva, que van
 * en su informe de evidencia, y lo vuelve a pedir con el registro. No arranca ni para nada. Sin
 * sesión, invita a iniciarla.
 */
export function LaboratorioReal() {
  const engine = useLaboratoryEngine();
  const generation = useSearchGeneration(currentSearchId(engine));
  const searches = useLoaded(loadSearches, 'No se pudieron cargar las búsquedas.', generation);
  const reports = useLoaded(loadReports, 'No se pudieron cargar los informes.', generation);
  // Las decisiones aplicadas: cada una vuelve a pedir las versiones, que suman la de shadow.
  const [decided, setDecided] = useState(0);
  const versions = useLoaded(
    loadVersions,
    'No se pudieron cargar las versiones de estrategia.',
    decided,
  );
  const [search, selectSearch, searchId, closeSearch] = useSelected(
    loadSearch,
    'No se pudo cargar la búsqueda.',
  );
  const [backtest, selectBacktest, backtestId, closeBacktest] = useSelected(
    loadBacktest,
    'No se pudo cargar la repetición.',
  );
  const [finalists, selectFinalists, , clearFinalists] = useSelected(
    loadFinalists,
    'No se pudieron cargar las finalistas.',
  );
  const [backtestsPage, selectBacktestsPage, , clearBacktestsPage] = useSelected(
    loadBacktestsPage,
    'No se pudieron cargar las repeticiones.',
  );
  // La confirmación en ticks de la fila abierta y su página, si es del oro en velas (PR 3d2 de
  // ADR-0033 §9).
  const [confirmation, selectConfirmation, , clearConfirmation] = useSelected(
    loadConfirmation,
    'No se pudo cargar la confirmación.',
  );
  const [confirmationPage, selectConfirmationPage, , clearConfirmationPage] = useSelected(
    loadConfirmationPage,
    'No se pudieron cargar las repeticiones en ticks.',
  );
  const [shownConfirmationPage, setShownConfirmationPage] =
    useState<LaboratorySearchBacktests | null>(null);
  if (confirmationPage.kind === 'ready' && shownConfirmationPage !== confirmationPage.data) {
    setShownConfirmationPage(confirmationPage.data);
  }
  // La fila abierta, una a la vez: abrirla pide sus finalistas y su página 1; cerrarla las olvida.
  const [openSearchId, setOpenSearchId] = useState<string | null>(null);
  // La última página que llegó, que sigue a la vista mientras llega otra de la misma búsqueda. Se
  // ajusta al pintar, como `useSearchGeneration`.
  const [shownPage, setShownPage] = useState<LaboratorySearchBacktests | null>(null);
  if (backtestsPage.kind === 'ready' && shownPage !== backtestsPage.data) {
    setShownPage(backtestsPage.data);
  }
  const searchList = searches.kind === 'ready' ? searches.data.searches : null;
  const toggleSearch = useCallback(
    (id: string) => {
      setShownPage(null);
      setShownConfirmationPage(null);
      clearConfirmation();
      clearConfirmationPage();
      if (openSearchId === id) {
        setOpenSearchId(null);
        clearFinalists();
        clearBacktestsPage();
      } else {
        setOpenSearchId(id);
        selectFinalists(id);
        selectBacktestsPage(pageKey(id, 1));
        const entry = searchList?.find((item) => item.search_id === id);
        if (entry !== undefined && confirmable(entry)) {
          selectConfirmation(id);
          selectConfirmationPage(pageKey(id, 1));
        }
      }
    },
    [
      openSearchId,
      searchList,
      selectFinalists,
      selectBacktestsPage,
      selectConfirmation,
      selectConfirmationPage,
      clearFinalists,
      clearBacktestsPage,
      clearConfirmation,
      clearConfirmationPage,
    ],
  );
  const chooseConfirmationPage = useCallback(
    (page: number) => {
      if (openSearchId !== null) {
        selectConfirmationPage(pageKey(openSearchId, page));
      }
    },
    [openSearchId, selectConfirmationPage],
  );
  const choosePage = useCallback(
    (page: number) => {
      if (openSearchId !== null) {
        selectBacktestsPage(pageKey(openSearchId, page));
      }
    },
    [openSearchId, selectBacktestsPage],
  );
  const [report, selectReport, reportId] = useSelected(loadReport, 'No se pudo cargar el informe.');
  const [version, selectVersion, versionId] = useSelected(
    loadVersion,
    'No se pudo cargar la versión.',
  );
  const [evidence, selectEvidence] = useSelected(loadEvidence, 'No se pudo cargar el informe.');
  const signalsEngine = useLoaded(
    loadSignalsEngine,
    'No se pudo cargar el estado del motor de señales.',
    decided,
  );
  const [engineLog, selectEngineLog, , clearEngineLog] = useSelected(
    loadEngineLog,
    'No se pudo cargar el registro del motor.',
  );
  const [shadowReport, selectShadowReport, , clearShadowReport] = useSelected(
    loadShadowReport,
    'No se pudieron cargar sus cifras en shadow.',
  );
  // La evidencia de una versión de shadow es el informe de la congelada de la que viene, que dice
  // también si era una candidata de demostración (ADR-0025 §11).
  const listedVersions = versions.kind === 'ready' ? versions.data.versions : null;
  const chooseVersion = useCallback(
    (id: string) => {
      const listed = listedVersions?.find((item) => item.version_id === id);
      selectVersion(id);
      selectEvidence(listed?.definition.promoted_from?.version_id ?? id);
      if (listed?.definition.execution_mode === 'shadow') {
        selectEngineLog(id);
        selectShadowReport(id);
      } else {
        clearEngineLog();
        clearShadowReport();
      }
    },
    [
      listedVersions,
      selectVersion,
      selectEvidence,
      selectEngineLog,
      clearEngineLog,
      selectShadowReport,
      clearShadowReport,
    ],
  );
  // La decisión que se está confirmando, en la ventana flotante.
  const [draft, setDraft] = useState<DecisionDraft | null>(null);
  const evidenceId = evidence.kind === 'none' ? null : evidence.id;
  const openDecision = useCallback(
    (decision: DecisionDraft['decision']) => {
      if (evidenceId !== null) {
        setDraft({ versionId: evidenceId, decision, text: '', status: 'editing' });
      }
    },
    [evidenceId],
  );
  const closeDecision = useCallback(() => {
    setDraft((current) => (current?.status === 'sending' ? current : null));
  }, []);
  const writeText = useCallback((text: string) => {
    setDraft((current) =>
      current === null || current.status === 'sending' ? current : { ...current, text },
    );
  }, []);
  const confirmDecision = useCallback(() => {
    if (draft === null || draft.status === 'sending') {
      return;
    }
    const sending: DecisionDraft = { ...draft, status: 'sending' };
    setDraft(sending);
    api
      .decideStrategy(sending.versionId, decisionRequest(sending))
      .then(() => {
        setDraft(null);
        setDecided((count) => count + 1);
        chooseVersion(sending.versionId);
      })
      .catch((caught: unknown) => {
        setDraft({
          ...sending,
          status: 'error',
          message: failureOf(caught, 'No se pudo aplicar la decisión.').message,
        });
      });
  }, [draft, chooseVersion]);

  // La acción sobre una versión de shadow que se está confirmando, en la ventana flotante.
  const [action, setAction] = useState<ActionDraft | null>(null);
  const shownId = version.kind === 'ready' ? version.id : null;
  const openAction = useCallback(
    (name: ActionDraft['action']) => {
      if (shownId !== null) {
        setAction({ versionId: shownId, action: name, text: '', status: 'editing' });
      }
    },
    [shownId],
  );
  const closeAction = useCallback(() => {
    setAction((current) => (current?.status === 'sending' ? current : null));
  }, []);
  const writeActionText = useCallback((text: string) => {
    setAction((current) =>
      current === null || current.status === 'sending' ? current : { ...current, text },
    );
  }, []);
  const confirmAction = useCallback(() => {
    if (action === null || action.status === 'sending') {
      return;
    }
    const sending: ActionDraft = { ...action, status: 'sending' };
    setAction(sending);
    api
      .actOnStrategy(sending.versionId, actionRequest(sending))
      .then(() => {
        setAction(null);
        setDecided((count) => count + 1);
        chooseVersion(sending.versionId);
      })
      .catch((caught: unknown) => {
        setAction({
          ...sending,
          status: 'error',
          message: failureOf(caught, 'No se pudo aplicar la acción.').message,
        });
      });
  }, [action, chooseVersion]);

  const searchState: SearchState =
    search.kind === 'loading' || search.kind === 'error'
      ? { ...search, searchId: search.id }
      : search;
  const backtestState: BacktestState =
    backtest.kind === 'loading' || backtest.kind === 'error'
      ? { ...backtest, backtestId: backtest.id }
      : backtest;
  const finalistsState: FinalistsState =
    finalists.kind === 'loading' || finalists.kind === 'error'
      ? { ...finalists, searchId: finalists.id }
      : finalists;
  const pageOf = (key: string) => Number(key.split(' ')[1] ?? '1');
  const previousPage =
    shownPage !== null && shownPage.search_id === openSearchId ? { previous: shownPage } : {};
  const backtestsPageState: BacktestsPageState =
    backtestsPage.kind === 'error'
      ? { ...backtestsPage, page: pageOf(backtestsPage.id), ...previousPage }
      : backtestsPage.kind === 'loading'
        ? { kind: 'loading', page: pageOf(backtestsPage.id), ...previousPage }
        : backtestsPage;
  const confirmationState: ConfirmationState =
    confirmation.kind === 'loading' || confirmation.kind === 'error'
      ? { ...confirmation, searchId: confirmation.id }
      : confirmation;
  const previousConfirmationPage =
    shownConfirmationPage !== null && shownConfirmationPage.search_id === openSearchId
      ? { previous: shownConfirmationPage }
      : {};
  const confirmationPageState: BacktestsPageState =
    confirmationPage.kind === 'error'
      ? { ...confirmationPage, page: pageOf(confirmationPage.id), ...previousConfirmationPage }
      : confirmationPage.kind === 'loading'
        ? { kind: 'loading', page: pageOf(confirmationPage.id), ...previousConfirmationPage }
        : confirmationPage;
  const reportState: ReportState =
    report.kind === 'loading' || report.kind === 'error'
      ? { ...report, reportId: report.id }
      : report;
  const versionState: VersionState =
    version.kind === 'loading' || version.kind === 'error'
      ? { ...version, versionId: version.id }
      : version;
  const evidenceState: EvidenceState =
    evidence.kind === 'loading' || evidence.kind === 'error'
      ? { ...evidence, versionId: evidence.id }
      : evidence;
  const shownVersion =
    version.kind === 'ready' &&
    (version.id === evidenceId || version.data.definition.promoted_from?.version_id === evidenceId)
      ? version.data
      : null;
  const draftReport =
    draft !== null &&
    evidence.kind === 'ready' &&
    evidence.id === draft.versionId &&
    evidence.data.evidence !== null
      ? evidence.data.evidence.report
      : null;

  const engineLogState: EngineLogState =
    engineLog.kind === 'loading' || engineLog.kind === 'error'
      ? { ...engineLog, versionId: engineLog.id }
      : engineLog;
  // Lo de shadow va con el informe solo si es de la versión a la vista.
  const shadowState: ShadowState =
    shadowReport.kind === 'none' || version.kind !== 'ready' || shadowReport.id !== version.id
      ? { kind: 'none' }
      : shadowReport.kind === 'loading' || shadowReport.kind === 'error'
        ? { ...shadowReport, versionId: shadowReport.id }
        : shadowReport;
  const engineState: SignalsEngineState = signalsEngine;
  const actionVersion =
    action !== null && version.kind === 'ready' && version.id === action.versionId
      ? version.data
      : null;

  const hasReports = reports.kind === 'ready' && reports.data.reports.length > 0;
  const hasVersions = versions.kind === 'ready' && versions.data.versions.length > 0;
  // Una lista de antes del último cambio de búsqueda no se compara con la búsqueda nueva.
  const knownCurrent =
    searches.kind === 'ready' && searches.generation === generation
      ? knownSearchId(engine)
      : undefined;

  return (
    <>
      <PageHeader
        eyebrow="Laboratorio"
        title="¿Esta estrategia tiene evidencia?"
        summary="El motor de investigación busca estrategias en su VPS y propone las pocas que pasan una búsqueda honesta; su estado está en la sección Motor. Aquí se ven sus búsquedas, la repetición de cada finalista con el evaluador de buoh y su contexto, y sus informes semanales, y cada versión de estrategia con sus reglas en palabras, su ciclo de vida y su informe de evidencia, desde el que solo tú la apruebas para shadow o la rechazas."
      />

      <BusquedasView
        state={searches}
        selectedId={searchId}
        onSelect={selectSearch}
        currentSearchId={knownCurrent}
      />
      <Ventana
        open={searchId !== null}
        title={SEARCH_DIALOG_TITLE}
        onClose={closeSearch}
        actions={<HelpLink topic="busquedas" />}
      >
        <BusquedaView state={searchState} />
      </Ventana>
      <RepeticionesView
        searches={searches}
        currentSearchId={knownCurrent}
        openId={openSearchId}
        onToggle={toggleSearch}
        finalists={finalistsState}
        backtests={backtestsPageState}
        selectedBacktestId={backtestId}
        onOpenBacktest={selectBacktest}
        onPage={choosePage}
        confirmation={confirmationState}
        confirmationBacktests={confirmationPageState}
        onConfirmationPage={chooseConfirmationPage}
      />
      <Ventana
        open={backtestId !== null}
        title={BACKTEST_DIALOG_TITLE}
        onClose={closeBacktest}
        actions={<HelpLink topic="filtros" />}
      >
        <BacktestView state={backtestState} />
      </Ventana>
      <InformesView state={reports} selectedId={reportId} onSelect={selectReport} />
      {hasReports || (reports.kind === 'error' && reportId !== null) ? (
        <InformeView state={reportState} />
      ) : null}
      <VersionesView
        state={versions}
        selectedId={versionId}
        onSelect={chooseVersion}
        engine={signalsEngine.kind === 'ready' ? signalsEngine.data : null}
      />
      {hasVersions ? <VersionView state={versionState} /> : null}
      {hasVersions ? (
        <SenalesVersionView
          version={version.kind === 'ready' ? version.data : null}
          engine={engineState}
          log={engineLogState}
          onAction={openAction}
        />
      ) : null}
      <Ventana
        open={action !== null && actionVersion !== null}
        title={ACTION_DIALOG_TITLE}
        onClose={closeAction}
        actions={<HelpLink topic="estrategias" />}
      >
        {action !== null && actionVersion !== null ? (
          <AccionConfirmacionView
            draft={action}
            version={actionVersion}
            onText={writeActionText}
            onConfirm={confirmAction}
            onCancel={closeAction}
          />
        ) : null}
      </Ventana>
      {hasVersions ? (
        <EvidenciaView
          state={evidenceState}
          version={shownVersion}
          shadow={shadowState}
          onDecide={openDecision}
        />
      ) : null}
      <Ventana
        open={draft !== null && draftReport !== null}
        title={DECISION_DIALOG_TITLE}
        onClose={closeDecision}
        actions={<HelpLink topic="estrategias" />}
      >
        {draft !== null && draftReport !== null ? (
          <ConfirmacionView
            draft={draft}
            report={draftReport}
            onText={writeText}
            onConfirm={confirmDecision}
            onCancel={closeDecision}
          />
        ) : null}
      </Ventana>

      <div className="w-grid w-grid--2">
        <Card
          title="Cómo llega una versión a shadow"
          subtitle="Ciclo de vida"
          actions={<HelpLink topic="estrategias" />}
        >
          <ol className="b-secondary w-small w-stack">
            <li>Borrador: el motor de investigación la congela y la registra.</li>
            <li>
              Revisada: buoh comprueba que su registro previo está completo y la vuelve a evaluar
              con su propio evaluador, con sus variantes y sus filtros: tiene que dar lo mismo que
              en el motor. Si no, la retira.
            </li>
            <li>
              Activa en shadow: solo el propietario la aprueba, desde esta sección, después de ver
              su informe y de confirmarlo, si superó su criterio de promoción o es de demostración.
              Eso crea una versión nueva, igual salvo el modo y la referencia a la congelada.
            </li>
            <li>
              En pausa: la detiene el motor shadow, por ejemplo por datos degradados o por la caída
              máxima, la pausa una deriva o la pausa el propietario. Cada pausa lleva su causa. Una
              detención por datos degradados vuelve sola; las demás, solo si el propietario la
              reanuda desde esta sección, con un análisis escrito.
            </li>
            <li>
              Retirada: buoh la retira si no pasa la revisión, o el propietario la retira o la
              rechaza. Es su último estado.
            </li>
          </ol>
        </Card>
        <Card
          title="Qué todavía no está"
          subtitle="Lo que llega con las entregas siguientes"
          actions={<HelpLink topic="filtros" />}
        >
          <ul className="b-secondary w-small w-stack">
            <li>
              Las posiciones hipotéticas de cada versión de shadow, con su comparación con lo
              esperado y la deriva: llegan con el PR siguiente del motor de señales. Sus señales
              están en la sección Señales.
            </li>
            <li>
              La repetición de cada decisión del motor desde los datos publicados
              (decisions:replay): llega después.
            </li>
          </ul>
        </Card>
      </div>
    </>
  );
}
