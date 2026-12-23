-- F2.8 · La réplica y la revisión técnica de cada versión congelada (ADR-0025 §6 y §10; PR 5a de
-- su §15), en el esquema buoh_api. Como las demás tablas, son append-only: el rol buoh_api solo
-- inserta y lee, y los triggers rechazan UPDATE, DELETE y TRUNCATE, también al dueño. La función
-- buoh_reject_mutation() es de la migración 0001.

-- Cada vez que la cola de la API empieza la réplica de una versión congelada (ADR-0019 §12): un
-- intento sin su fila en strategy_reviews no terminó, porque un despliegue, un reinicio o una señal
-- lo cortó, o porque R2 no respondió. Así la cola cuenta los cortes seguidos aunque se reinicie la
-- API, como con los estadísticos (0009).
CREATE TABLE strategy_replica_attempts (
  attempt_id uuid PRIMARY KEY,
  account_id uuid NOT NULL,
  version_id text NOT NULL,
  started_at_utc text NOT NULL
    CHECK (started_at_utc ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$'),
  FOREIGN KEY (account_id, version_id) REFERENCES research_freezes (account_id, version_id)
);

CREATE INDEX strategy_replica_attempts_by_version
  ON strategy_replica_attempts (account_id, version_id, started_at_utc);

-- La revisión técnica de una versión congelada, una sola vez: passed, que la pasa a reviewed, o
-- failed, con su código (REVIEW_FAILURE_CODES), que la retira. replica_jcs es, en JCS, su réplica:
-- la versión, su congelación y su registro previo, y de cada repetición que cita la congelación, su
-- identidad, cómo terminó, el SHA-256 del JCS de su BacktestResult y su hash lógico en la réplica y
-- en la repetición del VPS, con los filtros de ADR-0025 §4 calculados con la réplica; replica_id es
-- su identidad, la de su objeto strategy_replica en la auditoría, que comprueba la base. Solo una
-- revisión que falla antes de correr la réplica (definition_mismatch o
-- pre_registration_incomplete) va sin ella. audit_event_id es su entrada strategy_reviewed, de la
-- misma cuenta, que cita también el evento del ciclo de vida.
CREATE TABLE strategy_reviews (
  account_id uuid NOT NULL,
  version_id text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('passed', 'failed')),
  code text CHECK (code IN (
    'dataset_not_verified', 'interrupted', 'log_not_derivable', 'out_of_memory',
    'part_integrity_failed', 'part_too_large', 'profile_not_supported', 'result_too_large',
    'schedule_missing', 'series_not_contiguous', 'timeout', 'version_unsupported',
    'warmup_too_short', 'window_outside_series', 'data_unavailable', 'definition_mismatch',
    'filters_mismatch', 'hash_mismatch', 'parity_not_matched', 'pre_registration_incomplete')),
  replica_id text CHECK (replica_id ~ '^sha256:[0-9a-f]{64}$'),
  replica_jcs text,
  reviewed_at_utc text NOT NULL
    CHECK (reviewed_at_utc ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$'),
  audit_event_id uuid NOT NULL,
  PRIMARY KEY (account_id, version_id),
  FOREIGN KEY (account_id, version_id) REFERENCES research_freezes (account_id, version_id),
  FOREIGN KEY (audit_event_id, account_id) REFERENCES audit_events (audit_event_id, account_id),
  CHECK ((outcome = 'failed') = (code IS NOT NULL)),
  CHECK ((replica_jcs IS NULL) = (replica_id IS NULL)),
  CHECK (
    (replica_jcs IS NULL) = (code IS NOT NULL AND code IN ('definition_mismatch', 'pre_registration_incomplete'))
  ),
  CHECK (
    replica_jcs IS NULL
    OR replica_id = 'sha256:' || encode(sha256(convert_to(replica_jcs, 'UTF8')), 'hex')
  ),
  CHECK (replica_jcs IS NULL OR (replica_jcs::jsonb ->> 'version_id') IS NOT DISTINCT FROM version_id)
);

-- El BacktestResult de cada backtest de la réplica que terminó, en JCS, de 1 MiB como mucho, por el
-- SHA-256 de su JCS, que comprueba la base (ADR-0025 §10). Sus partes no se guardan: la réplica
-- solo comprueba que su hash lógico es el de la repetición del VPS, cuyas partes ya están en
-- permanente/ de buoh-investigacion (precisión de ADR-0024 §9).
CREATE TABLE strategy_replica_results (
  account_id uuid NOT NULL,
  version_id text NOT NULL,
  result_sha256 text NOT NULL CHECK (result_sha256 ~ '^[0-9a-f]{64}$'),
  result_jcs text NOT NULL CHECK (octet_length(result_jcs) <= 1048576),
  PRIMARY KEY (account_id, version_id, result_sha256),
  FOREIGN KEY (account_id, version_id) REFERENCES strategy_reviews (account_id, version_id),
  CHECK (result_sha256 = encode(sha256(convert_to(result_jcs, 'UTF8')), 'hex'))
);

CREATE TRIGGER strategy_replica_attempts_append_only
  BEFORE UPDATE OR DELETE ON strategy_replica_attempts
  FOR EACH ROW EXECUTE FUNCTION buoh_reject_mutation();
CREATE TRIGGER strategy_replica_attempts_no_truncate
  BEFORE TRUNCATE ON strategy_replica_attempts
  FOR EACH STATEMENT EXECUTE FUNCTION buoh_reject_mutation();
CREATE TRIGGER strategy_reviews_append_only
  BEFORE UPDATE OR DELETE ON strategy_reviews
  FOR EACH ROW EXECUTE FUNCTION buoh_reject_mutation();
CREATE TRIGGER strategy_reviews_no_truncate
  BEFORE TRUNCATE ON strategy_reviews
  FOR EACH STATEMENT EXECUTE FUNCTION buoh_reject_mutation();
CREATE TRIGGER strategy_replica_results_append_only
  BEFORE UPDATE OR DELETE ON strategy_replica_results
  FOR EACH ROW EXECUTE FUNCTION buoh_reject_mutation();
CREATE TRIGGER strategy_replica_results_no_truncate
  BEFORE TRUNCATE ON strategy_replica_results
  FOR EACH STATEMENT EXECUTE FUNCTION buoh_reject_mutation();
