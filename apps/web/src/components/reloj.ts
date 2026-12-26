'use client';

import { useEffect, useState } from 'react';

/**
 * La hora del navegador cada segundo, sin pedir nada: para decir hace cuánto llegó el motor de
 * investigación (Motor) y si una señal sigue vigente (Señales). `null` antes del primer segundo.
 */
export function useNowMs(): number | null {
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
