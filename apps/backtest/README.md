# @buoh/backtest

El backtest de [ADR-0024](../../docs/arquitectura/adr/0024-semantica-del-backtest.md) (F2.7), que corre en el VPS del motor de investigación y, desde F2.8, en la API como réplica (§9). Trae lo de los PR 4b y 4c de su §12: la lectura por partes, las comprobaciones de la serie, la vista de cada dataset para el motor y el backtest, con sus métricas y su resultado. Los encargos del motor llegan con el PR 5 de esa sección.

No trae ningún cliente de red, y `test/no-network.test.ts` lo comprueba sobre el JavaScript compilado. El backtest tampoco lee reloj, azar ni archivos: lee los objetos con el `ObjectReader` que le pasa quien lo lanza, como el almacenamiento de la API o la caché del VPS. Solo `backtestEnvironment` lee las versiones de sus paquetes y el modelo de la CPU, que se guardan con el resultado, fuera de la comparación (§7).

## Lo que hay

- **La lectura por partes** (§8, con la precisión del PR 4b en §12): `readDatasetManifest` comprueba el manifiesto de un dataset con los SHA-256 de la API, su JCS, su contrato, su `dataset_id` y sus versiones; `readParts` da las partes de un rol de una en una, cada una verificada entera antes de salir (su hash físico antes de descomprimirla, su tamaño, el gzip en flujo, 64 KiB por línea, cada línea en JCS con su contrato, y su hash lógico y su número de registros al final); y `readDocument`, el perfil o el esquema de fuente. De un dataset de la captura solo lee `source_events` y, para contarlas, sus incidencias.
- **Las comprobaciones de la serie** (§4): `seriesLayout` comprueba, sin leer nada, que cada dataset es de su secuencia, está verificado en los dos modos y sigue al anterior en su log desde el segmento 0 o en el log siguiente, que los registros de los lotes empiezan en su log 1 y que la serie tiene datos de una clase y un símbolo, con las cotizaciones y los horarios. `checkSeries` comprueba además que la historia de ticks llega hasta el primer tick en vivo.
- **La vista de cada dataset para el motor** (§2 y §9): `writeDatasetView` escribe la vista de un dataset de la captura en partes de NDJSON en gzip, una línea en JCS por `DataViewEvent`, y da el estado con el que sigue su log (`SavedLogView`, JSON); `writeLogEndView`, el final del log, con el instante del primer evento del log siguiente (`logStartInstant`).

- **El backtest** (§1, §3 a §7 y §10, con la precisión del PR 4c en §12): `runBacktests` corre de 1 a 50 `BacktestSpec` de la misma serie en un solo recorrido de sus datos, cada uno con su anfitrión, y da el resultado de cada uno (`BacktestResult`, con sus partes de `BacktestDecision` y `BacktestPosition` en el `ResultStore` que le pasan), el mismo que si corriera solo. Es lo que exporta la ruta `@buoh/backtest/ejecutar`, la del proceso hijo de la API, con sus límites (`REPLICA_CHILD_LIMITS`). Los vectores de [`test-vectors/backtest/v1`](../../test-vectors/backtest/v1/) fijan sus filas, sus métricas y sus supuestos, y `scripts/evidencia-f2-7/medir-memoria-backtest.mjs` mide su memoria.

## Comandos

Desde la raíz: `pnpm run test`, que lo construye antes.
