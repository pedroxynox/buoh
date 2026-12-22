-- F2.8 · Las congelaciones de las candidatas del motor de investigación y sus registros previos
-- (ADR-0025 §5, §7 y §10; PR 4b de su §15), en el esquema buoh_api. Como las demás tablas, es
-- append-only: el rol buoh_api solo inserta y lee, y los triggers rechazan UPDATE, DELETE y
-- TRUNCATE, también al dueño. La función buoh_reject_mutation() es de la migración 0001.

-- Una congelación de una cuenta, una sola vez por su identidad (freeze_id, el SHA-256 de su JCS,
-- deriveResearchFreezeId), con la credencial que la envió, su búsqueda, que tiene su resumen, y su
-- versión de la estrategia, que registra como draft en strategy_versions en la misma transacción;
-- y su registro previo (StrategyPreRegistration) en JCS, con su identidad (pre_registration_id,
-- deriveStrategyPreRegistrationId) y su evaluación (evaluation_id, la que citará en promoted_from
-- la versión de shadow, ADR-0022 §10). La base comprueba las identidades y que las columnas que se
-- consultan son las de sus documentos: la huella de sus reglas (already_frozen), el símbolo y el
-- final de la ventana fuera de muestra (too_many_open), si es de demostración
-- (demonstration_pending) y la hora de la congelación, que abre esa ventana (§7). Cada versión se
-- congela una vez, y cada evaluación es de una congelación.
CREATE TABLE research_freezes (
  account_id uuid NOT NULL,
  freeze_id text NOT NULL CHECK (freeze_id ~ '^sha256:[0-9a-f]{64}$'),
  credential_id uuid NOT NULL,
  search_id text NOT NULL,
  candidate_number bigint NOT NULL CHECK (candidate_number >= 0),
  version_id text NOT NULL,
  rules_id text NOT NULL CHECK (rules_id ~ '^sha256:[0-9a-f]{64}$'),
  symbol text NOT NULL CHECK (symbol IN ('R_100', 'frxXAUUSD')),
  demonstration boolean NOT NULL,
  freeze_jcs text NOT NULL,
  evaluation_id uuid NOT NULL UNIQUE,
  pre_registration_id text NOT NULL CHECK (pre_registration_id ~ '^sha256:[0-9a-f]{64}$'),
  pre_registration_jcs text NOT NULL,
  frozen_at_utc text NOT NULL
    CHECK (frozen_at_utc ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$'),
  out_of_sample_to_utc text NOT NULL
    CHECK (out_of_sample_to_utc ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$'),
  PRIMARY KEY (account_id, freeze_id),
  UNIQUE (account_id, version_id),
  UNIQUE (account_id, evaluation_id),
  FOREIGN KEY (account_id, search_id) REFERENCES research_search_summaries (account_id, search_id),
  FOREIGN KEY (credential_id, account_id) REFERENCES research_credentials (credential_id, account_id),
  FOREIGN KEY (account_id, version_id) REFERENCES strategy_versions (account_id, version_id),
  CHECK (freeze_id = 'sha256:' || encode(sha256(convert_to(freeze_jcs, 'UTF8')), 'hex')),
  CHECK (
    pre_registration_id
      = 'sha256:' || encode(sha256(convert_to(pre_registration_jcs, 'UTF8')), 'hex')
  ),
  CHECK ((freeze_jcs::jsonb ->> 'search_id') IS NOT DISTINCT FROM search_id),
  CHECK ((freeze_jcs::jsonb -> 'candidate_number') IS NOT DISTINCT FROM to_jsonb(candidate_number)),
  CHECK ((freeze_jcs::jsonb ->> 'strategy_version_id') IS NOT DISTINCT FROM version_id),
  CHECK ((freeze_jcs::jsonb ->> 'rules_id') IS NOT DISTINCT FROM rules_id),
  CHECK ((freeze_jcs::jsonb #>> '{definition,market,symbol}') IS NOT DISTINCT FROM symbol),
  CHECK ((freeze_jcs::jsonb -> 'demonstration') IS NOT DISTINCT FROM to_jsonb(demonstration)),
  CHECK ((pre_registration_jcs::jsonb ->> 'evaluation_id') IS NOT DISTINCT FROM evaluation_id::text),
  CHECK ((pre_registration_jcs::jsonb ->> 'registered_at_utc') IS NOT DISTINCT FROM frozen_at_utc),
  CHECK (
    (pre_registration_jcs::jsonb #>> '{windows,out_of_sample,from_utc}')
      IS NOT DISTINCT FROM frozen_at_utc
  ),
  CHECK (
    (pre_registration_jcs::jsonb #>> '{windows,out_of_sample,to_utc}')
      IS NOT DISTINCT FROM out_of_sample_to_utc
  ),
  CHECK ((pre_registration_jcs::jsonb #>> '{origin,freeze_id}') IS NOT DISTINCT FROM freeze_id),
  CHECK ((pre_registration_jcs::jsonb #>> '{origin,search_id}') IS NOT DISTINCT FROM search_id),
  CHECK (
    (pre_registration_jcs::jsonb #> '{origin,candidate_number}')
      IS NOT DISTINCT FROM to_jsonb(candidate_number)
  ),
  CHECK ((pre_registration_jcs::jsonb #>> '{strategy,version_id}') IS NOT DISTINCT FROM version_id),
  CHECK ((pre_registration_jcs::jsonb #>> '{strategy,rules_id}') IS NOT DISTINCT FROM rules_id),
  CHECK (
    (pre_registration_jcs::jsonb #>> '{strategy,responsible}') IS NOT DISTINCT FROM account_id::text
  ),
  CHECK ((pre_registration_jcs::jsonb #>> '{universe,symbol}') IS NOT DISTINCT FROM symbol),
  CHECK (
    (pre_registration_jcs::jsonb -> 'demonstration') IS NOT DISTINCT FROM to_jsonb(demonstration)
  )
);

-- Las de una cuenta con las mismas reglas (already_frozen), las de un símbolo con la ventana fuera
-- de muestra abierta (too_many_open) y las de la semana UTC (20 como mucho, ADR-0023 §5).
CREATE INDEX research_freezes_by_rules ON research_freezes (account_id, rules_id);
CREATE INDEX research_freezes_by_symbol
  ON research_freezes (account_id, symbol, out_of_sample_to_utc);
CREATE INDEX research_freezes_by_time ON research_freezes (account_id, frozen_at_utc);

CREATE TRIGGER research_freezes_append_only
  BEFORE UPDATE OR DELETE ON research_freezes
  FOR EACH ROW EXECUTE FUNCTION buoh_reject_mutation();
CREATE TRIGGER research_freezes_no_truncate
  BEFORE TRUNCATE ON research_freezes
  FOR EACH STATEMENT EXECUTE FUNCTION buoh_reject_mutation();
