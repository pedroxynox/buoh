import { Card } from '@buoh/design-system/react';
import { ENGINE_HELP } from './ayuda-motor';

/** El `id` de la ayuda, al que enlaza la tarjeta del motor. */
export const HELP_CARD_ID = 'laboratorio-ayuda';

/**
 * La ayuda de una línea para cada término técnico del Laboratorio (ADR-0027 §1, punto 11; concepto
 * de interfaz §16): una tabla por tema, con el término y lo que significa. Texto fijo; no pide nada.
 */
export function AyudaView() {
  return (
    <Card
      title="Qué significa cada término"
      subtitle="Una línea para cada uno, en palabras sencillas"
      headingLevel={2}
    >
      <div id={HELP_CARD_ID} className="w-stack">
        {ENGINE_HELP.map((group) => (
          <section key={group.title}>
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
        Lo que dice este panel lo calcula el motor y no es evidencia: la evidencia llega con la
        evaluación, con la prueba fuera de muestra.
      </p>
    </Card>
  );
}
