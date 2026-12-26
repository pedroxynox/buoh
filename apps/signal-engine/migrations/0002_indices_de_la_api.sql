-- F2.9 · Los índices de las lecturas de la API en buoh_senales (ADR-0026 §6; precisión del PR 5 de
-- su §13). La API lee, con buoh_api_lectura, las señales de cada versión de la más nueva a la más
-- vieja (GET /api/v1/senales) y, para la Auditoría, las filas de la cadena de cada versión que son
-- activaciones, detenciones, vueltas, incidentes de integridad, faltas del motor y retiradas
-- (GET /api/v1/senales/eventos). Sin estos índices, las dos lecturas recorrerían la tabla entera, que
-- crece unos cientos de filas al día por versión. El predicado del segundo es el mismo que el de su
-- consulta (apps/api/src/signals/reader.ts), para que PostgreSQL lo use. No son tablas: el rol del
-- motor no necesita ningún privilegio nuevo.

CREATE INDEX signal_events_by_version ON signal_events (strategy_version_id, chain_number);

CREATE INDEX chain_rows_engine_events ON chain_rows (strategy_version_id, chain_number)
  WHERE ((row_jcs::jsonb ->> 'input') IN ('activation', 'engine_unavailable', 'integrity', 'retirement')
     OR (row_jcs::jsonb ->> 'decision') IN ('detener', 'reanudar'));
