import type { Metadata } from 'next';
import dynamic from 'next/dynamic';
import { MotorDesktop } from '../../src/components/MotorDesktop';

/**
 * Motor (ADR-0032 §4; concepto de interfaz §3 y §16). La variante servida por la API pide la última
 * nota o el último estado del motor de investigación; el escritorio, que no muestra el motor, dice
 * dónde se ve. El empaquetador quita del escritorio el componente que llama a la API (`F2-UI-001`).
 */
export const metadata: Metadata = { title: 'Motor' };

const Motor =
  process.env.NEXT_PUBLIC_BUOH_WEB_TARGET === 'api'
    ? dynamic(() => import('../../src/components/MotorReal').then((module) => module.MotorReal))
    : MotorDesktop;

export default function MotorPage() {
  return <Motor />;
}
