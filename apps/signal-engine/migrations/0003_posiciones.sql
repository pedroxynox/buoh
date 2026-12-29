-- F2.10 · Las posiciones del motor de señales shadow en buoh_senales (ADR-0026 §7; precisión del PR
-- 7a de su §13). Una fila por cada posición hipotética de una versión, nunca una orden (ADR-0002):
-- su ShadowPosition en JCS, que el motor escribe con su liquidar, en la misma transacción. La base
-- comprueba que su liquidar es una fila de la cadena de su versión y que su señal es la de la fila
-- que cita como su entrar, por su número y su hash; que esa fila es un entrar y su señal la emitida lo
-- comprueba el motor. Es append-only, como las demás, y de buoh_dueno: el rol del motor
-- solo inserta y lee. Los nombres van sin esquema: la migración corre con el search_path en
-- buoh_senales.

-- La señal emitida de un entrar, por su identidad y su fila, para que una posición la cite así. Su
-- índice empieza por signal_id, para no competir con el de 0002 en las lecturas de la API por versión.
ALTER TABLE signal_events
  ADD CONSTRAINT signal_events_signal_decision
  UNIQUE (signal_id, strategy_version_id, chain_number, row_sha256);

CREATE TABLE positions (
  strategy_version_id text NOT NULL CHECK (strategy_version_id ~ '^sha256:[0-9a-f]{64}$'),
  position_number bigint NOT NULL CHECK (position_number >= 0),
  -- Su liquidar.
  chain_number bigint NOT NULL,
  row_sha256 text NOT NULL,
  -- Su entrar y la señal emitida de ese entrar.
  entry_chain_number bigint NOT NULL,
  entry_row_sha256 text NOT NULL,
  signal_id text NOT NULL,
  position_jcs text NOT NULL,
  written_at_utc text COLLATE "C" NOT NULL CHECK (written_at_utc ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$'),
  PRIMARY KEY (strategy_version_id, position_number),
  FOREIGN KEY (strategy_version_id, chain_number, row_sha256)
    REFERENCES chain_rows (strategy_version_id, chain_number, row_sha256),
  FOREIGN KEY (signal_id, strategy_version_id, entry_chain_number, entry_row_sha256)
    REFERENCES signal_events (signal_id, strategy_version_id, chain_number, row_sha256),
  CHECK (entry_chain_number < chain_number),
  CHECK ((position_jcs::jsonb ->> 'strategy_version_id') IS NOT DISTINCT FROM strategy_version_id),
  CHECK ((position_jcs::jsonb ->> 'position_number')::bigint IS NOT DISTINCT FROM position_number),
  CHECK ((position_jcs::jsonb ->> 'close_decision_number')::bigint IS NOT DISTINCT FROM chain_number),
  CHECK ((position_jcs::jsonb ->> 'close_row_sha256') IS NOT DISTINCT FROM row_sha256),
  CHECK (
    (position_jcs::jsonb ->> 'entry_decision_number')::bigint IS NOT DISTINCT FROM entry_chain_number
  ),
  CHECK ((position_jcs::jsonb ->> 'entry_row_sha256') IS NOT DISTINCT FROM entry_row_sha256),
  CHECK ((position_jcs::jsonb ->> 'signal_id') IS NOT DISTINCT FROM signal_id)
);

CREATE TRIGGER positions_append_only BEFORE UPDATE OR DELETE ON positions
  FOR EACH ROW EXECUTE FUNCTION reject_mutation();
CREATE TRIGGER positions_no_truncate BEFORE TRUNCATE ON positions
  FOR EACH STATEMENT EXECUTE FUNCTION reject_mutation();
