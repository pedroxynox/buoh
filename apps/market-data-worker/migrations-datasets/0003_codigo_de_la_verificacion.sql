-- El código que dio cada verificación (precisión de ADR-0020 §8, paso 7): el commit del despliegue
-- de `buoh-operaciones` (`RENDER_GIT_COMMIT`), o NULL sin él. Con un despliegue de otro commit, el
-- paso 7 vuelve a verificar, una vez, el modo cuya última verificación terminó `failed` o
-- `incomplete` con otro código, también con NULL. Las filas que ya están quedan en NULL: PostgreSQL
-- añade una columna sin valor por defecto sin reescribirlas ni disparar los triggers append-only. El
-- paso 7 del código de antes inserta sin la columna y no la lee, así que sigue verificando si se
-- vuelve atrás un despliegue; su paso 1, como con cualquier migración nueva, falla con
-- `migration_unknown` (ADR-0019 §7, «Volver atrás»).
ALTER TABLE dataset_verifications
  ADD COLUMN code_version text CHECK (code_version ~ '^[0-9a-f]{7,64}$');
