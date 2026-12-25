# Vectores de la cobertura de los datos del motor

Vectores de la precisión del PR de la agenda en [ADR-0023](../../../docs/arquitectura/adr/0023-motor-de-investigacion.md) §14: lo que da `GET /api/v2/investigacion/datasets` (`ResearchDatasetCoverage`) de unos datasets publicados, la búsqueda que compone con ello la agenda del motor y que la API la acepta, y que la API rechaza las que la agenda componía antes ([contratos de dominio](../../../docs/arquitectura/contratos-de-dominio.md), «Mensajes de la API», «El conjunto»). Los datos son sintéticos: ninguna cifra es de producción.

- `coverage.json`: en `cases`, cada caso da:
  - `datasets`: los datasets publicados de R_100, su historia, las cotizaciones, los horarios y la historia del horario de un día (`lotes_historia_horarios_b`), con su log, sus segmentos, su publicación, si pasaron la verificación en los dos modos y el primer y el último instante de sus ticks;
  - `coverage`: lo que da la API de ellos, con los tramos de `ResearchDatasets`, si el último dataset de cada secuencia, en el orden de su log, está en un tramo y cuándo se publicó;
  - `entry`: los días de una entrada de la agenda de R_100, con su arranque, su entrenamiento y su validación, su final fijo o `null`, y las secuencias de sus dos series, la del mercado y la barajada;
  - `expected`: el período y las secuencias de la búsqueda que compone la agenda con `coverage`, o `null` si espera;
  - `rejected`: búsquedas que la API rechaza con esos datasets, con su motivo, como la que la agenda componía antes de la versión 2 hasta el principio del día de los datos más recientes.
- `manifest.json`: el tamaño y el SHA-256 de los bytes de cada archivo. Cambiar un vector cambia su hash, y la prueba falla hasta actualizar el manifiesto.

Cubren la serie entera, con la historia y la captura en vivo, que termina el día de la publicación del último dataset de los horarios y no el de los datos; la historia con su último dataset sin verificar, que ya no sigue a la captura; un primer log de la historia sin verificar antes del período, que no impide seguirla; los horarios con su último dataset sin verificar; un final fijo después de esa publicación y otro el mismo día; la historia de un día sin verificar; y las cotizaciones con un log que falta.

Los tramos, el último dataset de cada secuencia y los períodos se dedujeron a mano de las reglas de «El conjunto», fuera de `apps/api` y de `research/python`. Los comprueban `apps/api/test/research-coverage-vectors.test.ts`, con `researchDatasetCoverageOf` y `selectResearchDatasets`, y `research/python/tests/test_agenda.py`, con `compose_spec`.
