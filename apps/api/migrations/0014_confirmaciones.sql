-- La confirmación en ticks de una búsqueda del oro en velas y su resumen (ADR-0033 §3 y §4; PR 3b1
-- de su §9), en el esquema buoh_api. Como las demás tablas, son append-only: el rol buoh_api solo
-- inserta y lee, y los triggers rechazan UPDATE, DELETE y TRUNCATE, también al dueño. La función
-- buoh_reject_mutation() es de la migración 0001, y research_dataset_sets, de la 0005.

-- Una confirmación registrada por una cuenta (ResearchConfirmationSpec), antes de medir en ticks:
-- su especificación en JCS, cuya identidad es confirmation_id, que comprueba la base; su búsqueda en
-- velas, que tiene su resumen y es la de la especificación; la credencial de la cuenta que la
-- registró; el conjunto de datasets de su serie de ticks; y los manifiestos de esos datasets, en su
-- orden, en JCS, tal como los devolvió la API. Cada búsqueda en velas tiene como mucho una.
CREATE TABLE research_confirmations (
  account_id uuid NOT NULL,
  confirmation_id text NOT NULL CHECK (confirmation_id ~ '^sha256:[0-9a-f]{64}$'),
  search_id text NOT NULL,
  credential_id uuid NOT NULL,
  spec_jcs text NOT NULL,
  dataset_set_id text NOT NULL REFERENCES research_dataset_sets (dataset_set_id),
  manifests_jcs text NOT NULL,
  registered_at_utc text NOT NULL
    CHECK (registered_at_utc ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$'),
  PRIMARY KEY (account_id, confirmation_id),
  UNIQUE (account_id, search_id),
  FOREIGN KEY (account_id, search_id) REFERENCES research_search_summaries (account_id, search_id),
  FOREIGN KEY (credential_id, account_id) REFERENCES research_credentials (credential_id, account_id),
  CHECK (confirmation_id = 'sha256:' || encode(sha256(convert_to(spec_jcs, 'UTF8')), 'hex')),
  CHECK ((spec_jcs::jsonb ->> 'search_id') IS NOT DISTINCT FROM search_id)
);

-- Para el tope de 20 búsquedas por día UTC de cada cuenta, en el que cuenta cada confirmación.
CREATE INDEX research_confirmations_by_day ON research_confirmations (account_id, registered_at_utc);

-- El resumen de una confirmación (ResearchConfirmationSummary), uno solo y para siempre: su JCS,
-- cuya identidad es summary_id, que comprueba la base; la credencial de la cuenta que lo registró;
-- cómo quedaron sus estadísticos, consistent si son los que la API recalculó desde sus filas o
-- inconsistent si no; y la hora en que lo registró la API.
CREATE TABLE research_confirmation_summaries (
  account_id uuid NOT NULL,
  confirmation_id text NOT NULL,
  credential_id uuid NOT NULL,
  summary_id text NOT NULL CHECK (summary_id ~ '^sha256:[0-9a-f]{64}$'),
  summary_jcs text NOT NULL,
  statistics text NOT NULL CHECK (statistics IN ('consistent', 'inconsistent')),
  summarized_at_utc text NOT NULL
    CHECK (summarized_at_utc ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$'),
  PRIMARY KEY (account_id, confirmation_id),
  FOREIGN KEY (account_id, confirmation_id)
    REFERENCES research_confirmations (account_id, confirmation_id),
  FOREIGN KEY (credential_id, account_id) REFERENCES research_credentials (credential_id, account_id),
  CHECK (summary_id = 'sha256:' || encode(sha256(convert_to(summary_jcs, 'UTF8')), 'hex')),
  CHECK ((summary_jcs::jsonb ->> 'confirmation_id') IS NOT DISTINCT FROM confirmation_id)
);

CREATE TRIGGER research_confirmations_append_only
  BEFORE UPDATE OR DELETE ON research_confirmations
  FOR EACH ROW EXECUTE FUNCTION buoh_reject_mutation();
CREATE TRIGGER research_confirmations_no_truncate
  BEFORE TRUNCATE ON research_confirmations
  FOR EACH STATEMENT EXECUTE FUNCTION buoh_reject_mutation();
CREATE TRIGGER research_confirmation_summaries_append_only
  BEFORE UPDATE OR DELETE ON research_confirmation_summaries
  FOR EACH ROW EXECUTE FUNCTION buoh_reject_mutation();
CREATE TRIGGER research_confirmation_summaries_no_truncate
  BEFORE TRUNCATE ON research_confirmation_summaries
  FOR EACH STATEMENT EXECUTE FUNCTION buoh_reject_mutation();
