-- Las repeticiones de la versión en ticks de las finalistas de una búsqueda del oro en velas, que
-- citan su confirmación (ADR-0033 §4; PR 3b2 de su §9), en research_backtests (migración 0008). Una
-- repetición de una finalista de una búsqueda, como hasta ahora, no lleva confirmación. La de una
-- confirmación lleva su búsqueda en velas, que tiene su resumen, y su confirmación, que es la de esa
-- búsqueda y tiene también el suyo, con las versiones en ticks de sus finalistas. Añadir una columna
-- sin valor no reescribe ninguna fila ni dispara los triggers de append-only, y el rol buoh_api
-- sigue solo insertando y leyendo.

-- La confirmación de una búsqueda, por su identidad y la de su búsqueda, para que una repetición no
-- cite la confirmación de otra búsqueda. La clave primaria ya la hace única.
ALTER TABLE research_confirmations
  ADD CONSTRAINT research_confirmations_search_key UNIQUE (account_id, confirmation_id, search_id);

ALTER TABLE research_backtests
  ADD COLUMN confirmation_id text,
  ADD CONSTRAINT research_backtests_confirmation_fkey
    FOREIGN KEY (account_id, confirmation_id, search_id)
    REFERENCES research_confirmations (account_id, confirmation_id, search_id),
  ADD CONSTRAINT research_backtests_confirmation_summary_fkey
    FOREIGN KEY (account_id, confirmation_id)
    REFERENCES research_confirmation_summaries (account_id, confirmation_id);
