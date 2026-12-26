'use client';

import type { StrategyDefinition } from '@buoh/contracts';
import { Card, PhaseLock } from '@buoh/design-system/react';
import { useEffect, useState } from 'react';
import { PageHeader } from './AppShell';
import { api, ApiCallError, describeFailure } from './auth/api';
import { useNowMs } from './reloj';
import { MotorDeSenalesView, type EngineState } from './senales/MotorDeSenales';
import { definitionsOf } from './senales/Registro';
import { SenalesView, type SignalsState } from './senales/Senales';

/** Cada cuánto se vuelven a pedir el estado del motor y las señales, con la página a la vista. */
export const SIGNALS_REFRESH_MS = 30_000;

function failureOf(caught: unknown, fallback: string) {
  return {
    kind: 'error',
    message: caught instanceof ApiCallError ? describeFailure(caught.failure) : fallback,
    unauthenticated: caught instanceof ApiCallError && caught.failure.code === 'unauthenticated',
  } as const;
}

/**
 * Señales de la web servida por la API (ADR-0026 §6; PR 5 de su §13; concepto de interfaz §19): pide
 * al abrir la página el estado del motor de señales y las señales de las versiones de la cuenta, y
 * los vuelve a pedir cada 30 segundos con la página a la vista, sin el token CSRF, así que no renueva
 * la inactividad de la sesión; pide una vez las versiones de estrategia, para nombrarlas. Cuenta
 * cada segundo con la hora del navegador, desde la de la lectura de la API, para que una señal que
 * vence deje de estar vigente sin esperar a la lectura siguiente. No arranca, no para ni cambia nada:
 * las versiones se pausan, se reanudan y se retiran desde el Laboratorio. Sin sesión, invita a
 * iniciarla.
 */
export function SenalesReal() {
  const [engine, setEngine] = useState<EngineState>({ kind: 'loading' });
  const [signals, setSignals] = useState<SignalsState>({ kind: 'loading' });
  const [definitions, setDefinitions] = useState<ReadonlyMap<string, StrategyDefinition>>(
    () => new Map(),
  );
  const nowMs = useNowMs();

  useEffect(() => {
    let active = true;
    // Los nombres de las versiones son una ayuda: sin ellos, cada versión lleva su identificador.
    api
      .strategyVersions()
      .then((versions) => {
        if (active) setDefinitions(definitionsOf(versions.versions));
      })
      .catch(() => undefined);
    const read = () => {
      api
        .signalsEngine()
        .then((data) => {
          if (active) setEngine({ kind: 'ready', data });
        })
        .catch((caught: unknown) => {
          if (active) setEngine(failureOf(caught, 'No se pudo cargar el estado del motor.'));
        });
      api
        .signals()
        .then((data) => {
          if (active) setSignals({ kind: 'ready', data, receivedAtMs: Date.now() });
        })
        .catch((caught: unknown) => {
          if (active) setSignals(failureOf(caught, 'No se pudieron cargar las señales.'));
        });
    };
    read();
    const handle = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') {
        read();
      }
    }, SIGNALS_REFRESH_MS);
    return () => {
      active = false;
      window.clearInterval(handle);
    };
  }, []);

  return (
    <>
      <PageHeader
        eyebrow="Señales"
        title="¿Qué propuso el bot y con qué evidencia?"
        summary="El motor de señales sigue en vivo, en modo shadow, las versiones que apruebas en el Laboratorio: decide con la misma calculadora que el backtest y nunca envía una orden. Cada señal dice qué versión la dio, cuándo vence, con qué calidad de datos y con qué evidencia."
      />
      <MotorDeSenalesView state={engine} definitions={definitions} />
      <SenalesView state={signals} definitions={definitions} nowMs={nowMs} />
      <div className="w-grid w-grid--2">
        <Card title="Lo que todavía no está" subtitle="Llega con las entregas siguientes">
          <ul className="b-secondary w-small w-stack">
            <li>
              Las posiciones hipotéticas de cada versión y su comparación con lo esperado, con la
              deriva: llegan con el PR siguiente del motor de señales.
            </li>
            <li>
              La repetición de cada decisión desde los datos publicados (decisions:replay): llega
              después.
            </li>
          </ul>
        </Card>
        <PhaseLock
          phase="3B"
          title="Señales para suscriptores"
          description="Accesos, historial de entrega y restricciones por mercado. No se venden señales antes de cumplir sus puertas."
        />
      </div>
    </>
  );
}
