-- F2.8 · La prueba fuera de muestra de cada versión congelada y su informe de evidencia (ADR-0025
-- §7, §10 y §11; PR 5b de su §15), en el esquema buoh_api. Como las demás tablas, son append-only:
-- el rol buoh_api solo inserta y lee, y los triggers rechazan UPDATE, DELETE y TRUNCATE, también al
-- dueño. La función buoh_reject_mutation() es de la migración 0001.

-- Cada vez que la cola de la API empieza la prueba fuera de muestra de una versión (ADR-0019 §12):
-- un intento sin su fila en strategy_oos_tests no terminó, como en las réplicas (0011).
CREATE TABLE strategy_oos_attempts (
  attempt_id uuid PRIMARY KEY,
  account_id uuid NOT NULL,
  version_id text NOT NULL,
  started_at_utc text NOT NULL
    CHECK (started_at_utc ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$'),
  FOREIGN KEY (account_id, version_id) REFERENCES strategy_reviews (account_id, version_id)
);

CREATE INDEX strategy_oos_attempts_by_version
  ON strategy_oos_attempts (account_id, version_id, started_at_utc);

-- La prueba fuera de muestra de una versión que pasó su revisión técnica, una sola vez
-- (F2-EVAL-001), con su informe: cómo terminó su evaluación (outcome, el motivo de
-- oos_test_completed), su código solo si quedó «no validada» (NOT_VALIDATED_CODES), y, salvo con un
-- código sin resultado (NO_RESULT_CODES), el BacktestResult de su ventana en JCS, de 1 MiB como
-- mucho, por el SHA-256 que comprueba la base, que es su objeto strategy_oos_result en la
-- auditoría. report_jcs es su EvidenceReport en JCS, de 1 MiB como mucho, con su identidad
-- (report_id, deriveEvidenceReportId), que comprueba la base, como su versión, su resultado, su
-- código y el backtest de su ventana. audit_event_id es su entrada oos_test_completed.
CREATE TABLE strategy_oos_tests (
  account_id uuid NOT NULL,
  version_id text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('passed', 'failed', 'not_validated', 'demonstration')),
  code text CHECK (code IN (
    'dataset_not_verified', 'interrupted', 'log_not_derivable', 'out_of_memory',
    'part_integrity_failed', 'part_too_large', 'profile_not_supported', 'result_too_large',
    'schedule_missing', 'series_not_contiguous', 'timeout', 'version_unsupported',
    'warmup_too_short', 'window_outside_series', 'data_unavailable', 'definition_mismatch',
    'filters_mismatch', 'hash_mismatch', 'parity_not_matched', 'pre_registration_incomplete',
    'baseline_unavailable', 'betting_invalid', 'insufficient_sample')),
  result_sha256 text CHECK (result_sha256 ~ '^[0-9a-f]{64}$'),
  result_jcs text CHECK (octet_length(result_jcs) <= 1048576),
  report_id text NOT NULL CHECK (report_id ~ '^sha256:[0-9a-f]{64}$'),
  report_jcs text NOT NULL CHECK (octet_length(report_jcs) <= 1048576),
  completed_at_utc text NOT NULL
    CHECK (completed_at_utc ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$'),
  audit_event_id uuid NOT NULL,
  PRIMARY KEY (account_id, version_id),
  FOREIGN KEY (account_id, version_id) REFERENCES strategy_reviews (account_id, version_id),
  FOREIGN KEY (audit_event_id, account_id) REFERENCES audit_events (audit_event_id, account_id),
  CHECK ((outcome = 'not_validated') = (code IS NOT NULL)),
  CHECK ((result_jcs IS NULL) = (result_sha256 IS NULL)),
  CHECK (
    (result_jcs IS NULL)
      = (code IS NOT NULL AND code NOT IN ('baseline_unavailable', 'betting_invalid', 'insufficient_sample'))
  ),
  CHECK (result_jcs IS NULL OR result_sha256 = encode(sha256(convert_to(result_jcs, 'UTF8')), 'hex')),
  CHECK (report_id = 'sha256:' || encode(sha256(convert_to(report_jcs, 'UTF8')), 'hex')),
  CHECK ((report_jcs::jsonb ->> 'version_id') IS NOT DISTINCT FROM version_id),
  CHECK ((report_jcs::jsonb ->> 'outcome') IS NOT DISTINCT FROM outcome),
  CHECK ((report_jcs::jsonb ->> 'code') IS NOT DISTINCT FROM code),
  CHECK (
    (report_jcs::jsonb #>> '{out_of_sample,backtest_id}')
      IS NOT DISTINCT FROM (result_jcs::jsonb ->> 'backtest_id')
  )
);

-- Las partes de la prueba fuera de muestra, que el VPS no tiene: cada objeto en gzip, por el
-- SHA-256 que comprueba la base, como lo cita su BacktestResult (ADR-0024 §10). Entre todas, 8 MiB
-- como mucho por prueba, que comprueba la cola: si pasan, la prueba termina con result_too_large.
CREATE TABLE strategy_oos_parts (
  account_id uuid NOT NULL,
  version_id text NOT NULL,
  object_sha256 text NOT NULL CHECK (object_sha256 ~ '^[0-9a-f]{64}$'),
  object_bytes bytea NOT NULL CHECK (octet_length(object_bytes) BETWEEN 1 AND 8388608),
  PRIMARY KEY (account_id, version_id, object_sha256),
  FOREIGN KEY (account_id, version_id) REFERENCES strategy_oos_tests (account_id, version_id),
  CHECK (object_sha256 = encode(sha256(object_bytes), 'hex'))
);

CREATE TRIGGER strategy_oos_attempts_append_only
  BEFORE UPDATE OR DELETE ON strategy_oos_attempts
  FOR EACH ROW EXECUTE FUNCTION buoh_reject_mutation();
CREATE TRIGGER strategy_oos_attempts_no_truncate
  BEFORE TRUNCATE ON strategy_oos_attempts
  FOR EACH STATEMENT EXECUTE FUNCTION buoh_reject_mutation();
CREATE TRIGGER strategy_oos_tests_append_only
  BEFORE UPDATE OR DELETE ON strategy_oos_tests
  FOR EACH ROW EXECUTE FUNCTION buoh_reject_mutation();
CREATE TRIGGER strategy_oos_tests_no_truncate
  BEFORE TRUNCATE ON strategy_oos_tests
  FOR EACH STATEMENT EXECUTE FUNCTION buoh_reject_mutation();
CREATE TRIGGER strategy_oos_parts_append_only
  BEFORE UPDATE OR DELETE ON strategy_oos_parts
  FOR EACH ROW EXECUTE FUNCTION buoh_reject_mutation();
CREATE TRIGGER strategy_oos_parts_no_truncate
  BEFORE TRUNCATE ON strategy_oos_parts
  FOR EACH STATEMENT EXECUTE FUNCTION buoh_reject_mutation();
