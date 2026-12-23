import { Card } from '@buoh/design-system/react';
import Link from 'next/link';
import { ENGINE_HELP, type HelpTopic } from './ayuda-motor';

/**
 * La página del glosario (ADR-0032 §6). Sin la barra final, como los demás enlaces: `Link` la añade
 * en la exportación (`trailingSlash`).
 */
export const GLOSSARY_PATH = '/laboratorio/glosario';

/** El `id` de la tabla de un tema en el glosario. */
export function glossaryAnchor(topic: HelpTopic): string {
  return `glosario-${topic}`;
}

/** La dirección de la tabla de un tema en el glosario. */
export function glossaryHref(topic: HelpTopic): string {
  return `${GLOSSARY_PATH}#${glossaryAnchor(topic)}`;
}

/**
 * El «?» junto al título de una tarjeta de Laboratorio o de Motor, que lleva a la tabla de su tema
 * en el glosario, con su nombre para el lector de pantalla (ADR-0032 §6).
 */
export function HelpLink({ topic }: { readonly topic: HelpTopic }) {
  const group = ENGINE_HELP.find((item) => item.id === topic);
  return (
    <Link className="w-link w-help-link" href={glossaryHref(topic)}>
      <span aria-hidden="true">?</span>
      <span className="b-visually-hidden">Qué significa cada término: {group?.title ?? topic}</span>
    </Link>
  );
}

/**
 * El glosario, en su propia página (ADR-0027 §1, punto 11; ADR-0032 §6; concepto de interfaz §16):
 * una tabla por tema, con el término y lo que significa, y el ancla de cada una. Texto fijo; no pide
 * nada.
 */
export function AyudaView() {
  return (
    <Card
      title="Qué significa cada término"
      subtitle="Una línea para cada uno, en palabras sencillas"
      headingLevel={2}
    >
      <div className="w-stack">
        {ENGINE_HELP.map((group) => (
          <section key={group.id} id={glossaryAnchor(group.id)}>
            <h3>{group.title}</h3>
            <div className="w-table-wrap">
              <table className="b-table">
                <thead>
                  <tr>
                    <th scope="col">Término</th>
                    <th scope="col">Qué significa</th>
                  </tr>
                </thead>
                <tbody>
                  {group.terms.map((item) => (
                    <tr key={item.term}>
                      <th scope="row" className="w-small">
                        {item.term}
                      </th>
                      <td className="w-small">{item.help}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        ))}
      </div>
      <p className="b-secondary w-small">
        Lo que dicen el Laboratorio y el Motor de las búsquedas lo calcula el motor y no es
        evidencia: la evidencia es la réplica de buoh y la prueba fuera de muestra de cada versión
        congelada, que dice su informe de evidencia.
      </p>
    </Card>
  );
}
