import type { Metadata } from 'next';
import dynamic from 'next/dynamic';
import { SenalesDesktop } from '../../src/components/SenalesDesktop';

/**
 * Señales (concepto de interfaz §3 y §19). El escritorio la dibuja con datos ficticios; la variante
 * servida por la API pide el estado del motor de señales y las señales reales de la cuenta (ADR-0026
 * §6; PR 5 de su §13). El empaquetador quita del escritorio el componente que llama a la API
 * (`F2-UI-001`).
 */
export const metadata: Metadata = { title: 'Señales' };

const Senales =
  process.env.NEXT_PUBLIC_BUOH_WEB_TARGET === 'api'
    ? dynamic(() => import('../../src/components/SenalesReal').then((module) => module.SenalesReal))
    : SenalesDesktop;

export default function SenalesPage() {
  return <Senales />;
}
