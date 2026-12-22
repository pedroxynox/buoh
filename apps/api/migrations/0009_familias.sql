-- F2.8 · Los estadísticos de cada búsqueda que calcula la API desde sus listas, y los intentos de
-- su cola (ADR-0025 §3 y §10; PR 4a de su §15), en el esquema buoh_api. Como las demás tablas, son
-- append-only: el rol buoh_api solo inserta y lee, y los triggers rechazan UPDATE, DELETE y
-- TRUNCATE, también al dueño. La función buoh_reject_mutation() es de la migración 0001.

-- Cada vez que la cola de la API empieza a calcular los estadísticos de una búsqueda con resumen
-- (ADR-0019 §12): un intento sin su fila en research_search_statistics no terminó, porque un
-- despliegue, un reinicio o una señal lo cortó, o porque R2 no respondió. Así la cola cuenta los
-- cortes seguidos aunque se reinicie la API.
CREATE TABLE research_statistics_attempts (
  attempt_id uuid PRIMARY KEY,
  account_id uuid NOT NULL,
  search_id text NOT NULL,
  started_at_utc text NOT NULL
    CHECK (started_at_utc ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$'),
  FOREIGN KEY (account_id, search_id) REFERENCES research_search_summaries (account_id, search_id)
);

CREATE INDEX research_statistics_attempts_by_search
  ON research_statistics_attempts (account_id, search_id, started_at_utc);

-- Los estadísticos de una búsqueda con resumen, una sola vez y para siempre, también cuando sus
-- listas vencen (ADR-0025 §3): consistent, recalculados desde sus listas e iguales a los del
-- resumen; inconsistent, distintos, con los recalculados; asserted, los del resumen, porque sus
-- listas ya no estaban; o failed, con su código y sin estadísticos. statistics_jcs es, en JCS, la
-- búsqueda y, por serie, su papel, su símbolo y sus estadísticos de entrenamiento y de validación,
-- y statistics_id, su identidad (deriveResearchSearchStatisticsId), que comprueba la base.
CREATE TABLE research_search_statistics (
  account_id uuid NOT NULL,
  search_id text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('asserted', 'consistent', 'failed', 'inconsistent')),
  code text CHECK (code IN ('interrupted', 'out_of_memory', 'part_integrity_failed', 'timeout')),
  statistics_id text CHECK (statistics_id ~ '^sha256:[0-9a-f]{64}$'),
  statistics_jcs text,
  computed_at_utc text NOT NULL
    CHECK (computed_at_utc ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$'),
  PRIMARY KEY (account_id, search_id),
  FOREIGN KEY (account_id, search_id) REFERENCES research_search_summaries (account_id, search_id),
  CHECK ((outcome = 'failed') = (code IS NOT NULL)),
  CHECK ((outcome = 'failed') = (statistics_jcs IS NULL)),
  CHECK ((statistics_jcs IS NULL) = (statistics_id IS NULL)),
  CHECK (
    statistics_jcs IS NULL
    OR statistics_id = 'sha256:' || encode(sha256(convert_to(statistics_jcs, 'UTF8')), 'hex')
  )
);

CREATE TRIGGER research_statistics_attempts_append_only
  BEFORE UPDATE OR DELETE ON research_statistics_attempts
  FOR EACH ROW EXECUTE FUNCTION buoh_reject_mutation();
CREATE TRIGGER research_statistics_attempts_no_truncate
  BEFORE TRUNCATE ON research_statistics_attempts
  FOR EACH STATEMENT EXECUTE FUNCTION buoh_reject_mutation();
CREATE TRIGGER research_search_statistics_append_only
  BEFORE UPDATE OR DELETE ON research_search_statistics
  FOR EACH ROW EXECUTE FUNCTION buoh_reject_mutation();
CREATE TRIGGER research_search_statistics_no_truncate
  BEFORE TRUNCATE ON research_search_statistics
  FOR EACH STATEMENT EXECUTE FUNCTION buoh_reject_mutation();
