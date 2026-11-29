-- F2.6 · El registro de estrategias de la API (ADR-0022 §9 y §10; PR 4 de su §13), en el esquema
-- buoh_api: cada versión de una estrategia (StrategyDefinition) y los eventos de su ciclo de vida.
-- Como las demás tablas, son append-only: el rol buoh_api solo inserta y lee, y los triggers rechazan
-- UPDATE, DELETE y TRUNCATE, también al dueño. Un cambio de estado es una fila nueva, y vale la
-- última de la versión por write_order. Las funciones buoh_reject_mutation() (migración 0001) y
-- buoh_assign_write_order() (0002) ya existen; estas tablas las reutilizan.
--
-- La base comprueba las reglas del registro que no dependen de quién escribe: la identidad de cada
-- versión, la versión semántica que sube, la promoción a shadow y los cambios de estado de §10, con
-- su autor. Escriben aquí la congelación del motor (F2.8, ADR-0023 §6), la revisión técnica (F2.8,
-- ADR-0025 §6), la promoción y el rechazo (F2.8, ADR-0025 §11), las pausas, las reanudaciones y las
-- retiradas (F2.9, ADR-0026 §4) y la pausa por deriva (F2.10, ADR-0025 §9), cada una con su entrada
-- de auditoría, que cita cada evento. Hasta entonces, las tablas están vacías.

-- Una versión de una estrategia de una cuenta: su definición en JCS, cuya identidad es version_id
-- (sha256: y el SHA-256 de su JCS), que comprueba la base, con las columnas que se consultan,
-- iguales a las del documento. responsible es la cuenta. Solo una versión en shadow lleva
-- promoted_from, la versión congelada de la misma cuenta de la que viene. Cada comprobación con el
-- documento usa IS NOT DISTINCT FROM, como la auditoría (0001): un campo que falta no la cumple.
CREATE TABLE strategy_versions (
  account_id uuid NOT NULL REFERENCES accounts (account_id),
  version_id text NOT NULL CHECK (version_id ~ '^sha256:[0-9a-f]{64}$'),
  write_order bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  strategy_id text NOT NULL,
  semantic_version text NOT NULL
    CHECK (semantic_version ~ '^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$'),
  execution_mode text NOT NULL CHECK (execution_mode IN ('disabled', 'shadow')),
  promoted_from_version_id text,
  definition_jcs text NOT NULL,
  registered_at_utc text NOT NULL
    CHECK (registered_at_utc ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$'),
  PRIMARY KEY (account_id, version_id),
  FOREIGN KEY (account_id, promoted_from_version_id)
    REFERENCES strategy_versions (account_id, version_id),
  CHECK (version_id = 'sha256:' || encode(sha256(convert_to(definition_jcs, 'UTF8')), 'hex')),
  CHECK ((definition_jcs::jsonb ->> 'responsible') IS NOT DISTINCT FROM account_id::text),
  CHECK ((definition_jcs::jsonb ->> 'strategy_id') IS NOT DISTINCT FROM strategy_id),
  CHECK ((definition_jcs::jsonb ->> 'semantic_version') IS NOT DISTINCT FROM semantic_version),
  CHECK ((definition_jcs::jsonb ->> 'execution_mode') IS NOT DISTINCT FROM execution_mode),
  CHECK (
    definition_jcs::jsonb ? 'promoted_from'
    AND (definition_jcs::jsonb #>> '{promoted_from,version_id}')
      IS NOT DISTINCT FROM promoted_from_version_id
  ),
  CHECK ((execution_mode = 'shadow') = (promoted_from_version_id IS NOT NULL))
);

-- Las versiones de una cuenta, de la más nueva a la más vieja: la sección Laboratorio.
CREATE INDEX strategy_versions_by_account ON strategy_versions (account_id, write_order);
-- Las versiones de una familia: la versión semántica que sube.
CREATE INDEX strategy_versions_by_family ON strategy_versions (account_id, strategy_id);

-- Para que un evento del ciclo de vida cite una entrada de auditoría de su propia cuenta.
ALTER TABLE audit_events ADD CONSTRAINT audit_events_event_account UNIQUE (audit_event_id, account_id);

-- Un cambio de estado de una versión (ADR-0022 §10): el estado al que pasa, su autor (la cuenta, el
-- sistema o el motor de investigación), su motivo, un código, su hora UTC y su entrada de auditoría,
-- de la misma cuenta, que lleva los objetos afectados y el texto del propietario (ADR-0019 §5).
CREATE TABLE strategy_lifecycle_events (
  event_id uuid PRIMARY KEY,
  write_order bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  account_id uuid NOT NULL,
  version_id text NOT NULL,
  state text NOT NULL CHECK (state IN ('draft', 'reviewed', 'active', 'paused', 'retired')),
  actor text NOT NULL CHECK (actor IN ('account', 'system', 'research_engine')),
  reason text NOT NULL CHECK (reason ~ '^[a-z][a-z0-9_]{0,63}$'),
  recorded_at_utc text NOT NULL
    CHECK (recorded_at_utc ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$'),
  audit_event_id uuid NOT NULL,
  FOREIGN KEY (account_id, version_id) REFERENCES strategy_versions (account_id, version_id),
  FOREIGN KEY (audit_event_id, account_id) REFERENCES audit_events (audit_event_id, account_id)
);

CREATE INDEX strategy_lifecycle_events_by_version
  ON strategy_lifecycle_events (account_id, version_id, write_order);

-- Las comprobaciones del registro se hacen una a una: las dos funciones de comprobación toman el mismo
-- bloqueo de transacción, (4100019, 2), distinto del de las cuentas, (4100019, 1), y del de las
-- migraciones, y solo admiten READ COMMITTED: con REPEATABLE READ o SERIALIZABLE, la instantánea de
-- la transacción es anterior al bloqueo y no vería la fila de otra que acaba de terminar. Su
-- search_path es fijo y sus tablas y funciones van calificadas, como buoh_assign_write_order().

-- Una versión nueva (ADR-0022 §9 y §10). Una en disabled sube la versión semántica respecto de la
-- mayor registrada de su familia en la cuenta. Una en shadow es una promoción: viene de una versión
-- en disabled de la misma familia, que está en reviewed, con la misma versión semántica, y es igual
-- a ella salvo execution_mode y promoted_from; y no se registra antes de su último evento. Si la
-- versión congelada no existe, la clave foránea la rechaza después.
CREATE FUNCTION buoh_check_strategy_version() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  highest bigint[];
  frozen record;
  frozen_event record;
BEGIN
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'buoh: el registro de estrategias solo se escribe con READ COMMITTED'
      USING ERRCODE = 'invalid_transaction_state';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(4100019, 2);
  IF NEW.execution_mode = 'disabled' THEN
    SELECT pg_catalog.max(pg_catalog.string_to_array(v.semantic_version, '.')::bigint[])
      INTO highest
      FROM buoh_api.strategy_versions v
     WHERE v.account_id = NEW.account_id AND v.strategy_id = NEW.strategy_id;
    IF highest IS NOT NULL
       AND pg_catalog.string_to_array(NEW.semantic_version, '.')::bigint[] <= highest THEN
      RAISE EXCEPTION 'buoh: la versión % no sube respecto de la mayor de su familia',
        NEW.semantic_version USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  SELECT v.strategy_id, v.semantic_version, v.execution_mode, v.definition_jcs
    INTO frozen
    FROM buoh_api.strategy_versions v
   WHERE v.account_id = NEW.account_id AND v.version_id = NEW.promoted_from_version_id;
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;
  SELECT e.state, e.recorded_at_utc INTO frozen_event
    FROM buoh_api.strategy_lifecycle_events e
   WHERE e.account_id = NEW.account_id AND e.version_id = NEW.promoted_from_version_id
   ORDER BY e.write_order DESC LIMIT 1;
  IF frozen.execution_mode <> 'disabled'
     OR frozen_event.state IS DISTINCT FROM 'reviewed'
     OR NEW.registered_at_utc COLLATE "C" < frozen_event.recorded_at_utc
     OR frozen.strategy_id <> NEW.strategy_id
     OR frozen.semantic_version <> NEW.semantic_version
     OR (frozen.definition_jcs::jsonb - 'execution_mode' - 'promoted_from')
        <> (NEW.definition_jcs::jsonb - 'execution_mode' - 'promoted_from') THEN
    RAISE EXCEPTION 'buoh: la promoción no es la de una versión en reviewed, igual salvo su modo'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

-- Un cambio de estado (ADR-0022 §10, con las precisiones de ADR-0025 §6, §9 y §11 y ADR-0026 §4),
-- respecto del último de su versión:
--   disabled: ninguno → draft (el motor, al congelarla); draft → reviewed (el sistema, con la
--     revisión técnica); draft → retired (el sistema, si no la pasa); reviewed → retired (la cuenta,
--     que la rechaza);
--   shadow: ninguno → active (la cuenta, que la promueve); active → paused (la cuenta, o el sistema
--     por una deriva); paused → active (la cuenta, que la reanuda); active → active (la cuenta, que
--     reanuda una versión que detuvo el motor: esas detenciones están en el registro del motor, no
--     aquí, ADR-0026 §4); active o paused → retired (la cuenta).
-- retired es el último estado, y la hora no va antes que la del evento anterior ni que el registro
-- de la versión (las horas del contrato, comparadas byte a byte).
-- Si la versión no existe, la clave foránea lo rechaza después.
CREATE FUNCTION buoh_check_strategy_lifecycle_event() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  mode text;
  registered text;
  previous record;
  allowed boolean;
BEGIN
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'buoh: el registro de estrategias solo se escribe con READ COMMITTED'
      USING ERRCODE = 'invalid_transaction_state';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(4100019, 2);
  SELECT v.execution_mode, v.registered_at_utc INTO mode, registered
    FROM buoh_api.strategy_versions v
   WHERE v.account_id = NEW.account_id AND v.version_id = NEW.version_id;
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;
  SELECT e.state, e.recorded_at_utc INTO previous
    FROM buoh_api.strategy_lifecycle_events e
   WHERE e.account_id = NEW.account_id AND e.version_id = NEW.version_id
   ORDER BY e.write_order DESC LIMIT 1;
  IF NOT FOUND THEN
    allowed := NEW.recorded_at_utc COLLATE "C" >= registered AND (
      (mode = 'disabled' AND NEW.state = 'draft' AND NEW.actor = 'research_engine')
      OR (mode = 'shadow' AND NEW.state = 'active' AND NEW.actor = 'account'));
  ELSE
    allowed := NEW.recorded_at_utc COLLATE "C" >= previous.recorded_at_utc AND (
      (mode = 'disabled' AND previous.state = 'draft'
        AND NEW.state = 'reviewed' AND NEW.actor = 'system')
      OR (mode = 'disabled' AND previous.state = 'draft'
        AND NEW.state = 'retired' AND NEW.actor = 'system')
      OR (mode = 'disabled' AND previous.state = 'reviewed'
        AND NEW.state = 'retired' AND NEW.actor = 'account')
      OR (mode = 'shadow' AND previous.state = 'active'
        AND NEW.state = 'paused' AND NEW.actor IN ('account', 'system'))
      OR (mode = 'shadow' AND previous.state IN ('active', 'paused')
        AND NEW.state = 'active' AND NEW.actor = 'account')
      OR (mode = 'shadow' AND previous.state IN ('active', 'paused')
        AND NEW.state = 'retired' AND NEW.actor = 'account'));
  END IF;
  IF NOT allowed THEN
    RAISE EXCEPTION 'buoh: la versión no puede pasar a % con el autor %', NEW.state, NEW.actor
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

-- Al terminar la transacción, cada versión nueva tiene su primer estado: no hay una versión sin
-- ciclo de vida.
CREATE FUNCTION buoh_require_strategy_lifecycle() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM buoh_api.strategy_lifecycle_events e
     WHERE e.account_id = NEW.account_id AND e.version_id = NEW.version_id
  ) THEN
    RAISE EXCEPTION 'buoh: la versión % no tiene su primer estado', NEW.version_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER strategy_versions_check
  BEFORE INSERT ON strategy_versions
  FOR EACH ROW EXECUTE FUNCTION buoh_check_strategy_version();
CREATE TRIGGER strategy_versions_write_order
  BEFORE INSERT ON strategy_versions
  FOR EACH ROW EXECUTE FUNCTION buoh_assign_write_order();
CREATE CONSTRAINT TRIGGER strategy_versions_lifecycle
  AFTER INSERT ON strategy_versions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION buoh_require_strategy_lifecycle();
CREATE TRIGGER strategy_lifecycle_events_check
  BEFORE INSERT ON strategy_lifecycle_events
  FOR EACH ROW EXECUTE FUNCTION buoh_check_strategy_lifecycle_event();
CREATE TRIGGER strategy_lifecycle_events_write_order
  BEFORE INSERT ON strategy_lifecycle_events
  FOR EACH ROW EXECUTE FUNCTION buoh_assign_write_order();

CREATE TRIGGER strategy_versions_append_only
  BEFORE UPDATE OR DELETE ON strategy_versions
  FOR EACH ROW EXECUTE FUNCTION buoh_reject_mutation();
CREATE TRIGGER strategy_versions_no_truncate
  BEFORE TRUNCATE ON strategy_versions
  FOR EACH STATEMENT EXECUTE FUNCTION buoh_reject_mutation();
CREATE TRIGGER strategy_lifecycle_events_append_only
  BEFORE UPDATE OR DELETE ON strategy_lifecycle_events
  FOR EACH ROW EXECUTE FUNCTION buoh_reject_mutation();
CREATE TRIGGER strategy_lifecycle_events_no_truncate
  BEFORE TRUNCATE ON strategy_lifecycle_events
  FOR EACH STATEMENT EXECUTE FUNCTION buoh_reject_mutation();
