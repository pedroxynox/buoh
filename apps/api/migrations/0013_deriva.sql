-- F2.10 · La deriva de cada versión en shadow (ADR-0025 §9; ADR-0026 §7; precisión del PR 7b de su
-- §13), en el esquema buoh_api. Como las demás tablas, son append-only: el rol buoh_api solo inserta y
-- lee, y los triggers rechazan UPDATE, DELETE y TRUNCATE, también al dueño. La función
-- buoh_reject_mutation() es de la migración 0001.

-- Las horas en que la estrategia podía decidir en la ventana de su prueba fuera de muestra, en
-- milisegundos (DecidableClock de @buoh/backtest/estadistica), que da el hijo de la prueba con su
-- backtest y se guarda con ella, en la misma transacción. Solo una prueba con resultado la tiene.
CREATE TABLE strategy_oos_decidable (
  account_id uuid NOT NULL,
  version_id text NOT NULL,
  decidable_ms bigint NOT NULL CHECK (decidable_ms >= 0),
  PRIMARY KEY (account_id, version_id),
  FOREIGN KEY (account_id, version_id) REFERENCES strategy_oos_tests (account_id, version_id)
);

-- Cada vez que la cola empieza la base o la prueba diaria de la deriva de una versión en shadow: un
-- intento sin su fila en strategy_drift_bases o en strategy_drift_tests, con su día, no terminó, como
-- en las réplicas (0011). test_date es el día UTC de la prueba, solo en una prueba.
CREATE TABLE strategy_drift_attempts (
  attempt_id uuid PRIMARY KEY,
  account_id uuid NOT NULL,
  version_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('basis', 'test')),
  test_date text CHECK (test_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  started_at_utc text NOT NULL
    CHECK (started_at_utc ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$'),
  FOREIGN KEY (account_id, version_id) REFERENCES strategy_versions (account_id, version_id),
  CHECK ((kind = 'test') = (test_date IS NOT NULL))
);

CREATE INDEX strategy_drift_attempts_by_version
  ON strategy_drift_attempts (account_id, version_id, kind, test_date);

-- La base de la deriva de una versión en shadow, una sola vez: computed, con basis_jcs, el JCS de lo
-- que comparan sus pruebas diarias, de la validación y de la prueba fuera de muestra de la versión
-- congelada de la que viene (las operaciones, las horas en que podía decidir y el resultado de cada
-- operación, en su orden), con la validación repetida en el hijo de la réplica, que tiene que salir
-- con el hash lógico de la réplica; o failed, con su código, que deja la versión sin pruebas.
CREATE TABLE strategy_drift_bases (
  account_id uuid NOT NULL,
  version_id text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('computed', 'failed')),
  code text CHECK (code IN (
    'basis_mismatch', 'data_unavailable', 'interrupted', 'out_of_memory',
    'out_of_sample_unavailable', 'part_integrity_failed', 'timeout')),
  basis_jcs text CHECK (octet_length(basis_jcs) <= 16777216),
  computed_at_utc text NOT NULL
    CHECK (computed_at_utc ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$'),
  PRIMARY KEY (account_id, version_id),
  FOREIGN KEY (account_id, version_id) REFERENCES strategy_versions (account_id, version_id),
  CHECK ((outcome = 'failed') = (code IS NOT NULL)),
  CHECK ((basis_jcs IS NULL) = (outcome = 'failed')),
  CHECK (basis_jcs IS NULL OR (basis_jcs::jsonb ->> 'version_id') IS NOT DISTINCT FROM version_id)
);

-- La prueba diaria de la deriva de una versión en shadow, una por día UTC (test_date), con lo
-- liquidado hasta las 00:00 de ese día: no_drift, drift, con su motivo (frequency o result), o
-- failed, con su código. statistics_jcs es el JCS de lo que comparó y de cada prueba. Una deriva que
-- pausa la versión cita su evento del ciclo de vida, del sistema, y su entrada
-- strategy_drift_detected; si la versión ya no estaba active al guardarla, no la pausa.
CREATE TABLE strategy_drift_tests (
  account_id uuid NOT NULL,
  version_id text NOT NULL,
  test_date text NOT NULL CHECK (test_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  outcome text NOT NULL CHECK (outcome IN ('no_drift', 'drift', 'failed')),
  reason text CHECK (reason IN ('frequency', 'result')),
  code text CHECK (code IN ('interrupted', 'out_of_memory', 'timeout')),
  statistics_jcs text CHECK (octet_length(statistics_jcs) <= 65536),
  lifecycle_event_id uuid REFERENCES strategy_lifecycle_events (event_id),
  audit_event_id uuid,
  completed_at_utc text NOT NULL
    CHECK (completed_at_utc ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$'),
  PRIMARY KEY (account_id, version_id, test_date),
  FOREIGN KEY (account_id, version_id) REFERENCES strategy_versions (account_id, version_id),
  FOREIGN KEY (audit_event_id, account_id) REFERENCES audit_events (audit_event_id, account_id),
  CHECK ((outcome = 'drift') = (reason IS NOT NULL)),
  CHECK ((outcome = 'failed') = (code IS NOT NULL)),
  CHECK ((statistics_jcs IS NULL) = (outcome = 'failed')),
  CHECK ((lifecycle_event_id IS NULL) = (audit_event_id IS NULL)),
  CHECK (lifecycle_event_id IS NULL OR outcome = 'drift'),
  CHECK (statistics_jcs IS NULL OR (statistics_jcs::jsonb ->> 'test_date') IS NOT DISTINCT FROM test_date)
);

CREATE TRIGGER strategy_oos_decidable_append_only
  BEFORE UPDATE OR DELETE ON strategy_oos_decidable
  FOR EACH ROW EXECUTE FUNCTION buoh_reject_mutation();
CREATE TRIGGER strategy_oos_decidable_no_truncate
  BEFORE TRUNCATE ON strategy_oos_decidable
  FOR EACH STATEMENT EXECUTE FUNCTION buoh_reject_mutation();
CREATE TRIGGER strategy_drift_attempts_append_only
  BEFORE UPDATE OR DELETE ON strategy_drift_attempts
  FOR EACH ROW EXECUTE FUNCTION buoh_reject_mutation();
CREATE TRIGGER strategy_drift_attempts_no_truncate
  BEFORE TRUNCATE ON strategy_drift_attempts
  FOR EACH STATEMENT EXECUTE FUNCTION buoh_reject_mutation();
CREATE TRIGGER strategy_drift_bases_append_only
  BEFORE UPDATE OR DELETE ON strategy_drift_bases
  FOR EACH ROW EXECUTE FUNCTION buoh_reject_mutation();
CREATE TRIGGER strategy_drift_bases_no_truncate
  BEFORE TRUNCATE ON strategy_drift_bases
  FOR EACH STATEMENT EXECUTE FUNCTION buoh_reject_mutation();
CREATE TRIGGER strategy_drift_tests_append_only
  BEFORE UPDATE OR DELETE ON strategy_drift_tests
  FOR EACH ROW EXECUTE FUNCTION buoh_reject_mutation();
CREATE TRIGGER strategy_drift_tests_no_truncate
  BEFORE TRUNCATE ON strategy_drift_tests
  FOR EACH STATEMENT EXECUTE FUNCTION buoh_reject_mutation();
