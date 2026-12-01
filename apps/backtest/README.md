# @buoh/backtest

El backtest de [ADR-0024](../../docs/arquitectura/adr/0024-semantica-del-backtest.md) (F2.7), que corre en el VPS del motor de investigación y, desde F2.8, en la API como réplica (§9). Hoy trae lo del PR 4b de su §12: la lectura por partes, las comprobaciones de la serie y la vista de cada dataset para el motor. El backtest con sus métricas, su resultado y sus encargos llega con el 4c.

No trae ningún cliente de red, y `test/no-network.test.ts` lo comprueba sobre el JavaScript compilado. Tampoco lee reloj, azar ni archivos: lee los objetos con el `ObjectReader` que le pasa quien lo lanza, como el almacenamiento de la API o la caché del VPS.

## Lo que hay

- **La lectura por partes** (§8, con la precisión del PR 4b en §12): `readDatasetManifest` comprueba el manifiesto de un dataset con los SHA-256 de la API, su JCS, su contrato, su `dataset_id` y sus versiones; `readParts` da las partes de un rol de una en una, cada una verificada entera antes de salir (su hash físico antes de descomprimirla, su tamaño, el gzip en flujo, 64 KiB por línea, cada línea en JCS con su contrato, y su hash lógico y su número de registros al final); y `readDocument`, el perfil o el esquema de fuente. De un dataset de la captura solo lee `source_events`.
- **Las comprobaciones de la serie** (§4): `seriesLayout` comprueba, sin leer nada, que cada dataset es de su secuencia, está verificado en los dos modos y sigue al anterior en su log desde el segmento 0 o en el log siguiente, que los registros de los lotes empiezan en su log 1 y que la serie tiene datos de una clase y un símbolo, con las cotizaciones y los horarios. `checkSeries` comprueba además que la historia de ticks llega hasta el primer tick en vivo.
- **La vista de cada dataset para el motor** (§2 y §9): `writeDatasetView` escribe la vista de un dataset de la captura en partes de NDJSON en gzip, una línea en JCS por `DataViewEvent`, y da el estado con el que sigue su log (`SavedLogView`, JSON); `writeLogEndView`, el final del log, con el instante del primer evento del log siguiente (`logStartInstant`).

## Comandos

Desde la raíz: `pnpm run test`, que lo construye antes.
