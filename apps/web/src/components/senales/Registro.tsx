import type { ShadowRegistryEntry, StrategyDefinition } from '@buoh/contracts';
import { formatUtc } from '@buoh/prototype-data';
import { entryText, versionName } from './textos';

/**
 * Una tabla de filas del registro del motor de señales (ADR-0026 §6), de la más nueva a la más
 * vieja: su instante, su versión si es de varias, su número en la cadena, lo que dice en una frase y
 * el principio de su hash. Sin controles: el registro no se cambia. La usan el registro de una versión,
 * en el Laboratorio, y los eventos del motor, en la Auditoría. Recibe las filas y no pide nada.
 */
export function RegistroTable({
  rows,
  definitions = null,
  caption,
}: {
  readonly rows: readonly ShadowRegistryEntry[];
  /** Los nombres de las versiones, si la tabla es de varias; `null` en la de una sola. */
  readonly definitions?: ReadonlyMap<string, StrategyDefinition> | null;
  readonly caption: string;
}) {
  return (
    <div className="w-table-wrap">
      <table className="b-table">
        <caption className="b-secondary w-small">{caption}</caption>
        <thead>
          <tr>
            <th scope="col">Cuándo</th>
            {definitions === null ? null : <th scope="col">Versión</th>}
            <th scope="col">Fila</th>
            <th scope="col">Evento</th>
            <th scope="col">Huella</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={`${row.strategy_version_id} ${String(row.chain_number)}`}>
              <td className="b-num w-small">{formatUtc(row.instant_utc)}</td>
              {definitions === null ? null : (
                <td className="w-small">{versionName(row.strategy_version_id, definitions)}</td>
              )}
              <td className="b-num w-small">{String(row.chain_number)}</td>
              <td>{entryText(row)}</td>
              <td className="b-num w-small">{`${row.row_sha256.slice(0, 12)}…`}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Las definiciones de las versiones de una lista, por su identidad, para nombrarlas. */
export function definitionsOf(
  versions: readonly { readonly version_id: string; readonly definition: StrategyDefinition }[],
): ReadonlyMap<string, StrategyDefinition> {
  return new Map(versions.map((version) => [version.version_id, version.definition]));
}
