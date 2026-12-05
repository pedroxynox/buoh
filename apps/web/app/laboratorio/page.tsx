import type { Metadata } from 'next';
import dynamic from 'next/dynamic';
import { LaboratorioDesktop } from '../../src/components/LaboratorioDesktop';

/**
 * Laboratorio (concepto de interfaz §3). El escritorio lo dibuja con datos ficticios; la variante
 * servida por la API pide el estado del motor de investigación, sus búsquedas, las repeticiones de
 * sus finalistas y sus informes, y las versiones de estrategia reales de la cuenta (ADR-0022 §13, PR
 * 5; ADR-0023 §14, PR 6b; ADR-0024 §12, PR 6b; concepto de interfaz §15 a §17). El empaquetador
 * quita del escritorio el componente que llama a la API (`F2-UI-001`).
 */
export const metadata: Metadata = { title: 'Laboratorio' };

const Laboratorio =
  process.env.NEXT_PUBLIC_BUOH_WEB_TARGET === 'api'
    ? dynamic(() =>
        import('../../src/components/LaboratorioReal').then((module) => module.LaboratorioReal),
      )
    : LaboratorioDesktop;

export default function LaboratorioPage() {
  return <Laboratorio />;
}
