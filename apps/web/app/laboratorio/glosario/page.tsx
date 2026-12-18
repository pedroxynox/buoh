import type { Metadata } from 'next';
import { PageHeader } from '../../../src/components/AppShell';
import { AyudaView } from '../../../src/components/laboratorio/Ayuda';

/**
 * El glosario de Laboratorio y de Motor (ADR-0032 §6; concepto de interfaz §16): las mismas tablas
 * en las dos variantes, con texto fijo, sin pedir nada a la API. En la web servida por la API no
 * lleva la marca «Datos ficticios», porque no muestra datos (`API_SCREENS_WITHOUT_DATA`).
 */
export const metadata: Metadata = { title: 'Qué significa cada término' };

export default function GlosarioPage() {
  return (
    <>
      <PageHeader
        eyebrow="Laboratorio y Motor"
        title="Qué significa cada término"
        summary="Cada término técnico de Laboratorio y de Motor, en una línea y en palabras sencillas, en una tabla por tema. El «?» de cada tarjeta lleva a la suya."
      />
      <AyudaView />
    </>
  );
}
