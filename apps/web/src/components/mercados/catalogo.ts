/**
 * La búsqueda del catálogo de Deriv en Mercados (ADR-0032 §1; concepto de interfaz §11): por símbolo o
 * por nombre, sin distinguir mayúsculas ni tildes. Es pura, para probarla sin DOM.
 */
import type { DataCatalog } from '@buoh/contracts';

export type CatalogEntry = NonNullable<DataCatalog['catalog']>['entries'][number];

/**
 * El texto sin tildes ni otras marcas, en minúsculas, con cada tramo de espacios en uno solo, también
 * los duros, y sin espacios en los extremos.
 */
export function searchKey(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/gu, ' ').trim();
}

/**
 * Los instrumentos cuyo símbolo o nombre contiene `query`, en el orden del catálogo. Una búsqueda
 * vacía, o solo con espacios, los da todos.
 */
export function filterCatalog(
  entries: readonly CatalogEntry[],
  query: string,
): readonly CatalogEntry[] {
  const key = searchKey(query);
  if (key === '') {
    return entries;
  }
  return entries.filter(
    (entry) =>
      searchKey(entry.underlying_symbol).includes(key) ||
      searchKey(entry.underlying_symbol_name).includes(key),
  );
}
