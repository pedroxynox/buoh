'use client';

import { useEffect, useState } from 'react';
import { PageHeader } from './AppShell';
import { MotorView } from './laboratorio/Motor';
import { useLaboratoryEngine } from './laboratorio/store-motor';

/** La hora del navegador cada segundo, para decir hace cuánto llegó el motor, sin pedir nada. */
function useNowMs(): number | null {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    const handle = window.setInterval(() => {
      setNow(Date.now());
    }, 1000);
    return () => {
      window.clearInterval(handle);
    };
  }, []);
  return now;
}

/**
 * Motor de la web servida por la API (ADR-0032 §4): la tarjeta «Motor de investigación» que antes
 * estaba en Laboratorio, entera, con la última nota o el último estado del motor, que se vuelve a
 * pedir cada 30 segundos con la página a la vista (`store-motor.ts`; ADR-0027 §6, «La pantalla»).
 * No arranca, no para ni cambia nada del motor.
 */
export function MotorReal() {
  const engine = useLaboratoryEngine();
  const nowMs = useNowMs();
  return (
    <>
      <PageHeader
        eyebrow="Motor"
        title="¿Cómo va el motor de investigación?"
        summary="El motor busca estrategias en su VPS y nunca opera. Aquí se ven su salud, el camino de su búsqueda con su avance y su pronóstico, su agenda, la memoria y el disco del VPS, su velocidad, sus errores y los datos que puede usar; sus búsquedas y sus finalistas están en Laboratorio."
      />
      <MotorView state={engine} nowMs={nowMs} />
    </>
  );
}
