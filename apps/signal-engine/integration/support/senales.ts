import pg from 'pg';

/**
 * Las tablas de `buoh_senales` (ADR-0026 §6; precisión del PR 3b1 de su §13), como las crean las
 * pruebas hasta el PR 4, que las lleva a las migraciones que aplica `buoh-operaciones`. Son
 * append-only: el rol del motor solo inserta y lee, y los triggers rechazan `UPDATE`, `DELETE` y
 * `TRUNCATE`, también al dueño. La base comprueba la cadena de cada versión: cada fila cita por su
 * número y su hash la anterior, y la primera, ninguna.
 */
export function senalesSql(schema: string): string {
  const s = pg.escapeIdentifier(schema);
  const utc = (column: string) =>
    `${column} text COLLATE "C" NOT NULL CHECK (${column} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z$')`;
  return `
CREATE SCHEMA ${s};

CREATE FUNCTION ${s}.reject_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'buoh: % no permitido en la tabla append-only %', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'restrict_violation';
END;
$$;

-- Las entradas y las decisiones de cada versión (ShadowInput y ShadowDecision), en su JCS, con el
-- registro de los lotes de cada entrada batch_record, para volver a aplicarla tras un reinicio.
CREATE TABLE ${s}.chain_rows (
  strategy_version_id text NOT NULL CHECK (strategy_version_id ~ '^sha256:[0-9a-f]{64}$'),
  chain_number bigint NOT NULL CHECK (chain_number >= 0),
  previous_number bigint GENERATED ALWAYS AS (chain_number - 1) STORED,
  row_sha256 text NOT NULL CHECK (row_sha256 ~ '^[0-9a-f]{64}$'),
  previous_row_sha256 text CHECK (previous_row_sha256 ~ '^[0-9a-f]{64}$'),
  row_jcs text NOT NULL,
  record_jcs text,
  -- La posición del último evento que aplicó la secuencia al escribir la fila, fuera de su hash,
  -- hasta la que vuelve a aplicar el reinicio: una fila de omisiones se escribe después de su
  -- posición.
  applied_log_number integer CHECK (applied_log_number >= 1),
  applied_segment_index integer CHECK (applied_segment_index >= 0),
  applied_position integer CHECK (applied_position >= 0),
  -- En una entrada batch_record leída de un log de los lotes, la posición de su evento en ese log,
  -- también fuera de su hash: tras un reinicio, el motor no vuelve a leer los lotes antes de ella.
  record_segment_index integer CHECK (record_segment_index >= 0),
  record_position integer CHECK (record_position >= 0),
  ${utc('written_at_utc')},
  PRIMARY KEY (strategy_version_id, chain_number),
  CHECK (
    (applied_log_number IS NULL) = (applied_segment_index IS NULL)
    AND (applied_log_number IS NULL) = (applied_position IS NULL)
  ),
  UNIQUE (strategy_version_id, chain_number, row_sha256),
  FOREIGN KEY (strategy_version_id, previous_number, previous_row_sha256)
    REFERENCES ${s}.chain_rows (strategy_version_id, chain_number, row_sha256),
  CHECK ((chain_number = 0) = (previous_row_sha256 IS NULL)),
  CHECK ((row_jcs::jsonb ->> 'strategy_version_id') IS NOT DISTINCT FROM strategy_version_id),
  CHECK ((row_jcs::jsonb ->> 'chain_number')::bigint IS NOT DISTINCT FROM chain_number),
  CHECK ((row_jcs::jsonb ->> 'row_sha256') IS NOT DISTINCT FROM row_sha256),
  CHECK ((row_jcs::jsonb ->> 'previous_row_sha256') IS NOT DISTINCT FROM previous_row_sha256),
  CHECK ((record_jcs IS NOT NULL) = ((row_jcs::jsonb ->> 'input') IS NOT DISTINCT FROM 'batch_record')),
  CHECK ((record_segment_index IS NULL) = (record_position IS NULL)),
  CHECK (record_segment_index IS NULL OR record_jcs IS NOT NULL),
  CHECK (
    record_jcs IS NULL
    OR encode(sha256(convert_to(record_jcs, 'UTF8')), 'hex')
      = (row_jcs::jsonb #>> '{record,record_sha256}')
  )
);

-- Las señales (SignalEvent), cada una de su entrar o de su fila de omisiones, que cita por su número
-- y su hash.
CREATE TABLE ${s}.signal_events (
  signal_id text PRIMARY KEY CHECK (signal_id ~ '^sha256:[0-9a-f]{64}$'),
  strategy_version_id text NOT NULL,
  chain_number bigint NOT NULL,
  row_sha256 text NOT NULL,
  signal_jcs text NOT NULL,
  ${utc('written_at_utc')},
  FOREIGN KEY (strategy_version_id, chain_number, row_sha256)
    REFERENCES ${s}.chain_rows (strategy_version_id, chain_number, row_sha256),
  CHECK ((signal_jcs::jsonb #>> '{decision,row_sha256}') IS NOT DISTINCT FROM row_sha256),
  CHECK ((signal_jcs::jsonb ->> 'signal_id') IS NOT DISTINCT FROM signal_id),
  CHECK ((signal_jcs::jsonb #>> '{strategy,version_id}') IS NOT DISTINCT FROM strategy_version_id),
  CHECK ((signal_jcs::jsonb #>> '{decision,chain_number}')::bigint IS NOT DISTINCT FROM chain_number)
);

-- El estado del servicio de cada minuto que terminó (ShadowEngineStatus), por su orden de escritura:
-- el minuto no es la clave, porque el reloj del motor puede volver atrás.
CREATE TABLE ${s}.engine_status (
  write_order bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ${utc('minute_utc')},
  status_jcs text NOT NULL,
  ${utc('written_at_utc')},
  CHECK ((status_jcs::jsonb ->> 'minute_utc') IS NOT DISTINCT FROM minute_utc)
);

-- El estado del motor, en JCS y con su hash; vale el último.
CREATE TABLE ${s}.engine_states (
  write_order bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  state_sha256 text NOT NULL CHECK (state_sha256 ~ '^[0-9a-f]{64}$'),
  state_jcs text NOT NULL,
  ${utc('saved_at_utc')},
  CHECK (state_sha256 = encode(sha256(convert_to(state_jcs, 'UTF8')), 'hex'))
);

${['chain_rows', 'signal_events', 'engine_status', 'engine_states']
  .map(
    (table) => `
CREATE TRIGGER ${table}_append_only BEFORE UPDATE OR DELETE ON ${s}.${table}
  FOR EACH ROW EXECUTE FUNCTION ${s}.reject_mutation();
CREATE TRIGGER ${table}_no_truncate BEFORE TRUNCATE ON ${s}.${table}
  FOR EACH STATEMENT EXECUTE FUNCTION ${s}.reject_mutation();`,
  )
  .join('\n')}
`;
}

/** Lo que el rol del motor tiene en su esquema: leer e insertar, nada más. */
export function senalesGrantsSql(schema: string, role: string): string {
  const s = pg.escapeIdentifier(schema);
  const r = pg.escapeIdentifier(role);
  return `
GRANT USAGE ON SCHEMA ${s} TO ${r};
GRANT SELECT, INSERT ON ALL TABLES IN SCHEMA ${s} TO ${r};
`;
}
