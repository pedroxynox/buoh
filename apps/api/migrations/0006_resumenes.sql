-- F2.6b · El resumen de una búsqueda del motor de investigación (ADR-0023 §6; PR 3c de su §14), en
-- el esquema buoh_api. Como las demás tablas, es append-only: el rol buoh_api solo inserta y lee, y
-- los triggers rechazan UPDATE, DELETE y TRUNCATE, también al dueño. La función
-- buoh_reject_mutation() es de la migración 0001.

-- El resumen de una búsqueda registrada (ResearchSearchSummary), uno solo por búsqueda y para
-- siempre, también cuando sus listas vencen a los 30 días (ADR-0023 §6): su JCS, cuya identidad es
-- summary_id, que comprueba la base; la credencial de la cuenta que lo registró; y la hora en que lo
-- registró la API. La búsqueda es de la misma cuenta, como la credencial.
CREATE TABLE research_search_summaries (
  account_id uuid NOT NULL,
  search_id text NOT NULL,
  credential_id uuid NOT NULL,
  summary_id text NOT NULL CHECK (summary_id ~ '^sha256:[0-9a-f]{64}$'),
  summary_jcs text NOT NULL,
  summarized_at_utc text NOT NULL
    CHECK (summarized_at_utc ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$'),
  PRIMARY KEY (account_id, search_id),
  FOREIGN KEY (account_id, search_id) REFERENCES research_searches (account_id, search_id),
  FOREIGN KEY (credential_id, account_id) REFERENCES research_credentials (credential_id, account_id),
  CHECK (summary_id = 'sha256:' || encode(sha256(convert_to(summary_jcs, 'UTF8')), 'hex'))
);

CREATE TRIGGER research_search_summaries_append_only
  BEFORE UPDATE OR DELETE ON research_search_summaries
  FOR EACH ROW EXECUTE FUNCTION buoh_reject_mutation();
CREATE TRIGGER research_search_summaries_no_truncate
  BEFORE TRUNCATE ON research_search_summaries
  FOR EACH STATEMENT EXECUTE FUNCTION buoh_reject_mutation();
