-- F2.7 · El registro de las repeticiones de las finalistas del motor de investigación en
-- apps/backtest (ADR-0024 §10; PR 5a de su §12), en el esquema buoh_api. Como las demás tablas, es
-- append-only: el rol buoh_api solo inserta y lee, y los triggers rechazan UPDATE, DELETE y
-- TRUNCATE, también al dueño. La función buoh_reject_mutation() es de la migración 0001.

-- Un backtest de una finalista, uno solo por cuenta y por identidad (backtest_id, el de su
-- BacktestSpec), con su búsqueda, que tiene su resumen; la credencial de la cuenta que lo registró;
-- la versión de la estrategia; la ventana de la búsqueda en que está y su variante (ADR-0024 §6),
-- que solo tiene la validación; el SHA-256 de su BacktestResult, su nombre en permanente/ de
-- buoh-investigacion, y su hash lógico (deriveBacktestResultLogicalSha256), el que compara la
-- réplica de F2.8; su estado, con su código si falló; su paridad con Python, sin comparar en las
-- variantes y en los fallidos (§9); y la hora en que lo registró la API. El BacktestSpec y el
-- resultado no se guardan aquí: están en permanente/, que no se reescribe ni se borra (ADR-0023 §7).
CREATE TABLE research_backtests (
  account_id uuid NOT NULL,
  backtest_id text NOT NULL CHECK (backtest_id ~ '^sha256:[0-9a-f]{64}$'),
  search_id text NOT NULL,
  credential_id uuid NOT NULL,
  strategy_version_id text NOT NULL CHECK (strategy_version_id ~ '^sha256:[0-9a-f]{64}$'),
  window_role text NOT NULL CHECK (window_role IN ('train', 'validation')),
  variant text CHECK (variant IN ('cost_scale_1.5', 'cost_scale_2', 'latency_0', 'latency_2000')),
  result_sha256 text NOT NULL CHECK (result_sha256 ~ '^[0-9a-f]{64}$'),
  result_logical_sha256 text NOT NULL CHECK (result_logical_sha256 ~ '^[0-9a-f]{64}$'),
  status text NOT NULL CHECK (status IN ('completed', 'failed')),
  error_code text CHECK (error_code ~ '^[a-z][a-z_]{0,62}$'),
  parity text NOT NULL CHECK (parity IN ('match', 'mismatch', 'not_compared')),
  registered_at_utc text NOT NULL
    CHECK (registered_at_utc ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$'),
  PRIMARY KEY (account_id, backtest_id),
  FOREIGN KEY (account_id, search_id) REFERENCES research_search_summaries (account_id, search_id),
  FOREIGN KEY (credential_id, account_id) REFERENCES research_credentials (credential_id, account_id),
  CHECK ((status = 'failed') = (error_code IS NOT NULL)),
  CHECK (variant IS NULL OR window_role = 'validation'),
  CHECK ((parity = 'not_compared') = (status = 'failed' OR variant IS NOT NULL))
);

-- Las de una cuenta desde el principio del día UTC: el límite de 500 al día (ADR-0024 §10).
CREATE INDEX research_backtests_by_day ON research_backtests (account_id, registered_at_utc);

CREATE TRIGGER research_backtests_append_only
  BEFORE UPDATE OR DELETE ON research_backtests
  FOR EACH ROW EXECUTE FUNCTION buoh_reject_mutation();
CREATE TRIGGER research_backtests_no_truncate
  BEFORE TRUNCATE ON research_backtests
  FOR EACH STATEMENT EXECUTE FUNCTION buoh_reject_mutation();
