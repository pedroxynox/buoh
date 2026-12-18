import { Callout, Card } from '@buoh/design-system/react';
import Link from 'next/link';
import { PageHeader } from './AppShell';
import { GLOSSARY_PATH } from './laboratorio/Ayuda';

/**
 * Motor del escritorio (ADR-0032 §4): el escritorio no muestra el motor, así que la sección solo
 * dice dónde se ve, sin datos y sin llamar a la API (`F2-UI-001`). La marca «Datos ficticios» la pone
 * la barra superior, como en todo el escritorio.
 */
export function MotorDesktop() {
  return (
    <>
      <PageHeader
        eyebrow="Motor"
        title="¿Cómo va el motor de investigación?"
        summary="El motor busca estrategias en su VPS y nunca opera. Su salud, su avance y los datos que puede usar se ven solo en la web servida por la API."
      />
      <Card
        title="Motor de investigación"
        subtitle="Solo en la web servida por la API"
        headingLevel={2}
      >
        <Callout icon="info" title="El escritorio no muestra el motor">
          El motor solo se ve en la web servida por la API, con la sesión iniciada. Aquí no hay
          datos ni se pide nada.
        </Callout>
        <p className="b-secondary w-small">
          Cada término del motor se explica en una línea en{' '}
          <Link className="w-link" href={GLOSSARY_PATH}>
            Qué significa cada término
          </Link>
          .
        </p>
      </Card>
    </>
  );
}
