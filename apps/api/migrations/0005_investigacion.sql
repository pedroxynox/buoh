-- F2.6b · El motor de investigación en la API (ADR-0023 §5 y §6; PR 3b de su §14), en el esquema
-- buoh_api: la credencial del motor y sus revocaciones, los conjuntos de datasets y las búsquedas
-- registradas. Como las demás tablas, cada una es append-only: el rol buoh_api solo inserta y lee, y
-- los triggers rechazan UPDATE, DELETE y TRUNCATE, también al dueño. Anular una credencial es una
-- fila nueva. Las funciones buoh_reject_mutation() (migración 0001) y buoh_assign_write_order()
-- (0002) ya existen; estas tablas las reutilizan. El resumen de una búsqueda llega con el PR 3c.

-- La credencial del motor de una cuenta (ADR-0023 §5). Del token, 32 bytes aleatorios, solo se
-- guarda su HMAC-SHA-256 con BUOH_API_TOKEN_KEY, que no está en la base, y la etiqueta del motor:
-- quien inserte una fila no fabrica una credencial válida. Una cuenta tiene como mucho una sin
-- anular: la orden cuenta anula la anterior en la misma transacción. write_order la ordena por
-- antigüedad y lo asigna siempre la base.
CREATE TABLE research_credentials (
  credential_id uuid PRIMARY KEY,
  write_order bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  account_id uuid NOT NULL REFERENCES accounts (account_id),
  token_hmac bytea NOT NULL UNIQUE CHECK (octet_length(token_hmac) = 32),
  created_at_utc text NOT NULL
    CHECK (created_at_utc ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$'),
  -- Para que una búsqueda cite una credencial de su propia cuenta.
  UNIQUE (credential_id, account_id)
);

CREATE INDEX research_credentials_by_account ON research_credentials (account_id, write_order);

-- La anulación de una credencial, una sola vez (clave primaria por credencial): cuenta motor
-- revocar (revoked) o una credencial nueva de la misma cuenta (replaced).
CREATE TABLE research_credential_revocations (
  credential_id uuid PRIMARY KEY REFERENCES research_credentials (credential_id),
  reason text NOT NULL CHECK (reason IN ('revoked', 'replaced')),
  revoked_at_utc text NOT NULL
    CHECK (revoked_at_utc ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$')
);

-- Un conjunto de datasets (ResearchDatasetSet), una sola vez, por su identidad: sha256: y el
-- SHA-256 de su JCS, que comprueba la base. Dos búsquedas con los mismos datasets lo comparten.
CREATE TABLE research_dataset_sets (
  dataset_set_id text PRIMARY KEY CHECK (dataset_set_id ~ '^sha256:[0-9a-f]{64}$'),
  set_jcs text NOT NULL,
  CHECK (dataset_set_id = 'sha256:' || encode(sha256(convert_to(set_jcs, 'UTF8')), 'hex'))
);

-- Una búsqueda registrada por una cuenta (ADR-0023 §6): su especificación en JCS, cuya identidad es
-- search_id, que comprueba la base; la credencial de la cuenta que la registró; su conjunto de datasets; y los
-- manifiestos de esos datasets, en su orden, en JCS, tal como los devolvió la API, para devolver lo
-- mismo después de un reinicio del motor. Cada cuenta registra una búsqueda una sola vez.
CREATE TABLE research_searches (
  account_id uuid NOT NULL REFERENCES accounts (account_id),
  search_id text NOT NULL CHECK (search_id ~ '^sha256:[0-9a-f]{64}$'),
  credential_id uuid NOT NULL,
  spec_jcs text NOT NULL,
  dataset_set_id text NOT NULL REFERENCES research_dataset_sets (dataset_set_id),
  manifests_jcs text NOT NULL,
  registered_at_utc text NOT NULL
    CHECK (registered_at_utc ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$'),
  PRIMARY KEY (account_id, search_id),
  FOREIGN KEY (credential_id, account_id) REFERENCES research_credentials (credential_id, account_id),
  CHECK (search_id = 'sha256:' || encode(sha256(convert_to(spec_jcs, 'UTF8')), 'hex'))
);

-- Para el tope de 20 búsquedas por día UTC de cada cuenta.
CREATE INDEX research_searches_by_day ON research_searches (account_id, registered_at_utc);

CREATE TRIGGER research_credentials_write_order
  BEFORE INSERT ON research_credentials
  FOR EACH ROW EXECUTE FUNCTION buoh_assign_write_order();

CREATE TRIGGER research_credentials_append_only
  BEFORE UPDATE OR DELETE ON research_credentials
  FOR EACH ROW EXECUTE FUNCTION buoh_reject_mutation();
CREATE TRIGGER research_credentials_no_truncate
  BEFORE TRUNCATE ON research_credentials
  FOR EACH STATEMENT EXECUTE FUNCTION buoh_reject_mutation();
CREATE TRIGGER research_credential_revocations_append_only
  BEFORE UPDATE OR DELETE ON research_credential_revocations
  FOR EACH ROW EXECUTE FUNCTION buoh_reject_mutation();
CREATE TRIGGER research_credential_revocations_no_truncate
  BEFORE TRUNCATE ON research_credential_revocations
  FOR EACH STATEMENT EXECUTE FUNCTION buoh_reject_mutation();
CREATE TRIGGER research_dataset_sets_append_only
  BEFORE UPDATE OR DELETE ON research_dataset_sets
  FOR EACH ROW EXECUTE FUNCTION buoh_reject_mutation();
CREATE TRIGGER research_dataset_sets_no_truncate
  BEFORE TRUNCATE ON research_dataset_sets
  FOR EACH STATEMENT EXECUTE FUNCTION buoh_reject_mutation();
CREATE TRIGGER research_searches_append_only
  BEFORE UPDATE OR DELETE ON research_searches
  FOR EACH ROW EXECUTE FUNCTION buoh_reject_mutation();
CREATE TRIGGER research_searches_no_truncate
  BEFORE TRUNCATE ON research_searches
  FOR EACH STATEMENT EXECUTE FUNCTION buoh_reject_mutation();
