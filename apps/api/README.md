# @buoh/api

La API de buoh (Fastify), que se construye en F2.3 con la secuencia de [ADR-0019](../../docs/arquitectura/adr/0019-api-cuentas-y-auditoria.md) §14. Desde el PR 2 tiene su esqueleto: valida cada entrada y cada salida con los contratos de [`packages/contracts`](../../packages/contracts/), responde los errores con `ApiError`, pone las cabeceras de seguridad en todas las respuestas, escribe una línea JSON por petición y tiene la ruta de salud `GET /api/salud`. Desde el PR 3 tiene su esquema de PostgreSQL, `buoh_api`, con la tabla de la auditoría (`AuditEvent`), y su `db:migrate`. Desde el PR 4a tiene las cuentas, las credenciales y los enlaces de alta y de restablecimiento, con la orden `cuenta`. Desde el PR 4b tiene el inicio y el cierre de sesión, las sesiones de servidor con su cookie y su token CSRF, los límites de intentos, `cuenta cerrar-sesiones`, el cierre de las sesiones al restablecer y la sección de auditoría (`GET /api/v1/auditoria`). Desde el PR 5b sirve la web exportada (`apps/web/out-api`) en el mismo origen que `/api/`, con las cabeceras de seguridad y la política de contenido de cada archivo, y calcula el hash de los scripts en línea de cada HTML (§9). Corre en producción, en `buoh-api`, desde el 2026-11-03. Desde F2.4 lee el sistema de datos con `buoh_api_lectura` y el código del worker, por la ruta `@buoh/market-data-worker/lectura` (§8): primero, la salud de los datos (`GET /api/v1/datos/salud`), y después, con el token `api` de R2, el gráfico de R_100 de las últimas horas y el catálogo de Deriv (`GET /api/v1/datos/grafico` y, desde la precisión del 2026-11-25 de ADR-0019 §6, `GET /api/v2/datos/catalogo`). También da los eventos de datos de los logs para la Auditoría (`GET /api/v1/datos/eventos` hasta el PR 5e de ADR-0021, y desde él `GET /api/v2/datos/eventos`, por secuencia), sin R2, y guarda el tema de la web de cada cuenta (`GET` y `POST /api/v1/preferencias`), con la migración `0004`. Desde el PR 3b de [ADR-0023](../../docs/arquitectura/adr/0023-motor-de-investigacion.md) §14 tiene la credencial del motor de investigación, con `cuenta motor`, y sus rutas, `/api/v1/investigacion/`, con la migración `0005`. Desde el PR 3c, el resumen de una búsqueda, con la migración `0006`, que comprueba sus listas en `buoh-investigacion` con el token `api-investigacion`. Desde el PR 4 de [ADR-0022](../../docs/arquitectura/adr/0022-modelo-de-estrategia.md) §13, el registro de estrategias, con la migración `0007`, y sus rutas de lectura, `GET /api/v1/estrategias` (desde el PR de la marca de demostración, `GET /api/v2/estrategias`, ADR-0019 §6) y `GET /api/v1/estrategias/{id}`. Desde el PR 5a de [ADR-0024](../../docs/arquitectura/adr/0024-semantica-del-backtest.md) §12, el registro de la repetición de una finalista, con la migración `0008`, que comprueba su `BacktestSpec` y su resultado en `permanente/` de `buoh-investigacion`. Desde el PR 6a de ADR-0023 §14, las rutas de sesión de la sección Laboratorio sobre el motor, bajo `/api/v1/laboratorio/`, y desde el PR 6a de ADR-0024 §12, las de las repeticiones, que leen de `permanente/` su `BacktestSpec` y su resultado. Desde el PR 4a de [ADR-0025](../../docs/arquitectura/adr/0025-protocolo-estadistico.md) §15, la cola del proceso hijo (ADR-0019 §12), que recalcula en `dist/cli/estadisticos.js` los estadísticos de cada búsqueda con resumen desde sus listas, con la migración `0009`, y la familia de una búsqueda, `GET /api/v1/investigacion/familias/{busqueda}`. Desde el PR 4b, la congelación de una finalista, `POST /api/v1/investigacion/congelaciones`, con la migración `0010`, que registra su versión en `draft` con su registro previo.

## Comandos

Desde la raíz del repositorio, con `pnpm`:

| Comando | Qué hace |
|---|---|
| `pnpm --filter @buoh/api run build` | compila `src/` en `dist/` |
| `pnpm --filter @buoh/api run test` | las pruebas, sin red ni puertos: `inject` de Fastify y, para los mensajes HTTP que `inject` no puede enviar, una conexión en memoria |
| `pnpm --filter @buoh/api run test:integration` | las pruebas contra el PostgreSQL local (`infra/compose.yaml`); `pnpm run test:integration`, desde la raíz, compila antes y corre también las del worker |
| `pnpm --filter @buoh/api run db:migrate` | aplica las migraciones de `migrations/` al esquema `buoh_api` (ver abajo); usa `dist/`, así que va después de `build` |
| `pnpm --filter @buoh/api run cuenta -- alta <usuario>` | crea el enlace de alta de una cuenta (ver «La orden `cuenta`»); `… restablecer <usuario>`, el de restablecimiento; `… cerrar-sesiones <usuario>`, cierra sus sesiones; `… motor crear <usuario>` y `… motor revocar <usuario>`, la credencial del motor; usa `dist/` |
| `pnpm run openapi:generate` | escribe `generated/openapi.json` desde `src/routes.ts` y los contratos |
| `pnpm run openapi:check` | comprueba que `generated/openapi.json` está al día; corre en `verify:core` |
| `pnpm --filter @buoh/api run start` | arranca la API, con la configuración de abajo; fuera de `production`, en `127.0.0.1`, en el puerto de `PORT` o en el 10000 |

## Configuración

La API y la orden `cuenta` leen las mismas variables, las del servicio (ADR-0019 §7 y §10):

| Variable | Contenido |
|---|---|
| `BUOH_DEPLOYMENT_ENVIRONMENT` | `production`, `development` o `test`; nunca `staging` |
| `BUOH_API_ORIGIN` | el origen público exacto, como `https://buoh-api.onrender.com`: el de los enlaces y el único que puede cambiar algo (CSRF). En `production`, con `https` |
| `BUOH_API_PASSWORD_PEPPER`, `BUOH_API_TOTP_KEY` y `BUOH_API_TOKEN_KEY` | las tres claves del servidor, cada una de 32 bytes en base64, como las genera Render, y distintas entre sí (`openssl rand -base64 32` en local) |
| `BUOH_POSTGRES_HOST`, `_PORT`, `_DB`, `_USER`, `_PASSWORD` y `_SSLMODE` | la conexión, con los valores de los servicios locales si faltan, salvo la contraseña. En `production`, el usuario es `buoh_api` y `BUOH_POSTGRES_SSLMODE` es `require` o `verify-full` |
| `BUOH_API_LECTURA_POSTGRES_PASSWORD` | opcional: la contraseña de `buoh_api_lectura`, con la misma base, el mismo servidor y el mismo cifrado que la conexión de arriba (§8). Sin ella, las rutas de datos responden 503 `not_ready`; vacía, la API no arranca. El usuario no se elige |
| `BUOH_API_S3_ENDPOINT`, `BUOH_API_S3_ACCESS_KEY_ID` y `BUOH_API_S3_SECRET_ACCESS_KEY` | opcionales: el endpoint y las claves del token `api` de R2, de solo lectura (§8). Van las tres o ninguna, sin vacías, y el endpoint es un origen exacto, sin ruta ni barra final, con `https` en `production`. Sin ninguna, el gráfico y el catálogo responden 503 `not_ready` |
| `BUOH_API_S3_BUCKET` y `BUOH_API_S3_REGION` | el bucket y la región, obligatorios con el token: en producción, `buoh-captura` y `auto`, del Blueprint |
| `BUOH_API_MOTOR_IPS` | opcional: las direcciones del VPS del motor de investigación, su IPv4 y su IPv6, separadas por comas, de 1 a 8 y sin repetir (ADR-0023 §5). Sin ella, en `production` ninguna credencial del motor vale, y fuera de `production` vale desde cualquier dirección; vacía o con algo que no es una dirección, la API no arranca |
| `BUOH_API_INVESTIGACION_S3_ACCESS_KEY_ID` y `BUOH_API_INVESTIGACION_S3_SECRET_ACCESS_KEY` | opcionales: las claves del token `api-investigacion` de R2, de solo lectura sobre `buoh-investigacion` (ADR-0023 §7), con el endpoint y la región del token `api`. Van las dos o ninguna, sin vacías, y con el token `api`, o la API no arranca; sin ellas, el resumen de una búsqueda responde 503 `not_ready` |
| `PORT` | el puerto, el 10000 si falta |

Con una variable inválida, la API no arranca: escribe en stderr una línea `api_config_error` con los nombres de las variables, nunca sus valores, y sale con 2. Al arrancar comprueba sus migraciones, y cada 5 s mientras le falten: hasta entonces, `GET /api/salud` y las rutas de los enlaces responden 503 `not_ready`.

## Rutas

| Ruta | Qué hace |
|---|---|
| `GET /api/salud` | 200 si el proceso responde y tiene sus migraciones; si no, 503 `not_ready` |
| `POST /api/v1/enlace/secreto` | con el token de un enlace válido, un secreto TOTP nuevo, en base32 y en su URI `otpauth://`; el anterior del enlace deja de valer |
| `POST /api/v1/enlace` | con el token, la contraseña nueva y un código del último secreto, da de alta la cuenta o restablece su credencial, y gasta el enlace |
| `POST /api/v1/sesion` | inicia sesión con el nombre, la contraseña y un código de 6 cifras; pone la cookie de la sesión y devuelve su token CSRF |
| `GET /api/v1/sesion` | el token CSRF de la sesión actual, que la web recupera al abrir cada página; necesita la cookie |
| `DELETE /api/v1/sesion` | cierra la sesión actual y borra su cookie; necesita la cookie y el `X-CSRF-Token` |
| `DELETE /api/v1/sesiones` | cierra las demás sesiones de la cuenta, menos la actual |
| `GET /api/v1/auditoria` | las entradas de auditoría de la cuenta, de la más nueva a la más vieja; necesita la cookie |
| `GET /api/v1/preferencias` | el tema de la web de la cuenta de la sesión, `night` o `day`, o `night` si no eligió ninguno (`AccountPreferences`); necesita la cookie |
| `POST /api/v1/preferencias` | guarda el tema de la cuenta de la sesión (`PreferencesRequest`): necesita la cookie, el token CSRF y el origen propio, y renueva la inactividad |
| `GET /api/v1/datos/salud` | la salud de los datos: el log activo y la última observación que guardó `buoh-operaciones` en él, con su hora (`DataHealth`); necesita la cookie, y sin la credencial de lectura responde 503 `not_ready` |
| `GET /api/v2/datos/eventos` | los eventos de datos de los logs que no han vencido, agrupados por secuencia y del más nuevo al más viejo, 200 como mucho de cada una: versiones del catálogo, publicaciones, incidencias y condiciones (`DataEvents`); como la salud, solo con PostgreSQL. En `/api/v2/` desde el PR 5e de ADR-0021 |
| `GET /api/v3/datos/datasets` | el resumen de cada secuencia con datasets publicados en `buoh_datasets`, sin los datasets: cuántos tiene, cuándo se publicó el último, cuántos pasaron la verificación en los dos modos, cuántos fallaron alguno, cuántos quedan y cuántos tienen incidencias (`DataDatasetSummaries`); necesita la cookie (ADR-0032 §2) |
| `GET /api/v3/datos/datasets/{sequence}?page=<n>` | una página de 20 datasets publicados de una secuencia, del más nuevo al más viejo, con su verificación y, en los de los lotes, sus velas, horarios, ofertas y cotizaciones, y con su número, cuántas páginas hay y cuántos tiene la secuencia (`DataDatasetsPage`), o 404 si la secuencia no tiene datasets; necesita la cookie (ADR-0032 §2) |
| `GET /api/v1/datos/grafico?hours=<n>&symbol=<s>` | el gráfico de R_100 (`symbol` `R_100`, por defecto) o del oro (`frxXAUUSD`) de las últimas `n` horas, de 1 a 24 en R_100 y de 1 a 12 en el oro, en el log activo de su secuencia: sus ticks, en un formato compacto, y los huecos que marca el log, con su motivo (`DataChart`); necesita la cookie, y sin la credencial de lectura o sin el token `api` responde 503 `not_ready` |
| `GET /api/v2/estrategias` | las versiones de estrategia de la cuenta de la sesión, 100 como mucho y de la más nueva a la más vieja, cada una con su definición, su último estado y si es de demostración, o, en una de `shadow`, si lo es la congelada de la que viene (`StrategyVersions`); necesita la cookie. En `/api/v2/` desde el PR de la marca de demostración (ADR-0019 §6) |
| `GET /api/v1/estrategias/{id}` | una versión de la cuenta de la sesión con los eventos de su ciclo de vida, 200 como mucho (`StrategyVersion`), o 404; necesita la cookie |
| `GET /api/v1/laboratorio/motor` | lo más nuevo del motor en `buoh-investigacion`: la nota de cada minuto de `estado/notas/<hora>/` o, si no hay o tiene más de 5 minutos y es más nuevo, el estado de cada hora de `estado/estados/`, por la hora de R2, validado con su contrato y su nombre, o `null` si no vale, con la lectura guardada 20 s, y los datos que puede usar el motor, de `buoh_datasets` con `buoh_api_lectura`: de cada secuencia, lo publicado y sus tramos verificados, guardados 5 minutos, o `null` sin esa credencial o si su lectura falla, que deja la línea `api_laboratory_datasets_failed` en el registro (`LaboratoryEngine`; ADR-0027 §6); necesita la cookie y, sin el token `api-investigacion`, responde 503 `not_ready` |
| `GET /api/v1/laboratorio/busquedas` | las búsquedas de la credencial del motor de la cuenta de la sesión, 100 como mucho y de la más nueva a la más vieja, con su mercado, sus ventanas y lo esencial de su resumen (`LaboratorySearches`); necesita la cookie |
| `GET /api/v1/laboratorio/busquedas/{id}` | una búsqueda de la cuenta de la sesión con su especificación y su resumen, si lo tiene (`LaboratorySearch`), o 404; necesita la cookie |
| `GET /api/v1/laboratorio/busquedas/{id}/finalistas` | de una búsqueda de la cuenta de la sesión con resumen, cuántas finalistas entran y cuántas quedan fuera por cada motivo, y las 5 con menor caída con su repetición sobre validación, su `BacktestResult`, su `BacktestSpec` y su definición de `permanente/` (`LaboratorySearchFinalists`; ADR-0027 §6), o 404; necesita la cookie y el token `api-investigacion` |
| `GET /api/v1/laboratorio/informes` | los informes semanales en `permanente/informes/`, por su nombre y la hora de R2, 104 como mucho y del más nuevo al más viejo, sin leerlos (`LaboratoryReports`); necesita la cookie y el token `api-investigacion` |
| `GET /api/v1/laboratorio/informes/{id}` | un informe semanal por su nombre, validado con su contrato y su nombre, o `null` si no vale (`LaboratoryReport`), o 404; necesita la cookie y el token `api-investigacion` |
| `GET /api/v1/laboratorio/busquedas/{id}/repeticiones?page=<n>` | una página de 10 repeticiones de una búsqueda de la cuenta de la sesión, de la más nueva a la más vieja, con su número, cuántas páginas hay y cuántas tiene, sin leer R2 (`LaboratorySearchBacktests`), o 404 si la cuenta no tiene la búsqueda; necesita la cookie (ADR-0032 §5) |
| `GET /api/v1/laboratorio/backtests/{id}` | una repetición de la cuenta de la sesión con su `BacktestSpec` y su `BacktestResult` de `permanente/`, validados con su contrato y su nombre, o `null` si no valen (`LaboratoryBacktest`), o 404; necesita la cookie y el token `api-investigacion` |
| `GET /api/v1/investigacion/datasets` | los tramos de los datasets publicados y verificados de cada secuencia que puede usar el motor (`ResearchDatasets`); con la credencial del motor, y sin la credencial de lectura responde 503 `not_ready`. Sigue para el motor que no lee todavía la de `/api/v2/` |
| `GET /api/v2/investigacion/datasets` | los mismos tramos y, de cada secuencia, si su último dataset publicado está en un tramo y cuándo se publicó (`ResearchDatasetCoverage`); con la credencial del motor, y sin la credencial de lectura responde 503 `not_ready` |
| `POST /api/v1/investigacion/busquedas` | registra una búsqueda (`ResearchSearchSpec`, 64 KiB como mucho) con su conjunto de datasets y devuelve sus manifiestos (`ResearchSearchRegistration`): 201, o 200 si ya estaba; 422 `search_rejected` si los datasets no dan su serie, y 429 `limit_reached` tras 20 en el día UTC |
| `GET /api/v1/investigacion/busquedas/{id}` | una búsqueda registrada de la cuenta de la credencial, con su especificación (`ResearchSearch`), o 404 |
| `POST /api/v1/investigacion/busquedas/{id}/resumen` | registra el resumen de una búsqueda de la cuenta (`ResearchSearchSummary`, 64 KiB como mucho) después de comprobar sus listas en `buoh-investigacion` (`ResearchSearchSummaryRegistration`): 201, o 200 si ya lo tenía; 404 sin la búsqueda, 422 `summary_rejected` con su motivo, y sin el token `api-investigacion`, 503 `not_ready` |
| `POST /api/v1/investigacion/backtests` | registra la repetición de una finalista de una búsqueda de la cuenta (`ResearchBacktest`) después de comprobar su `BacktestSpec` y su resultado en `permanente/` de `buoh-investigacion` (`ResearchBacktestRegistration`): 201, o 200 si ya estaba igual; 404 sin la búsqueda, 422 `backtest_rejected` con su motivo, 429 `limit_reached` tras 500 en el día UTC, y sin el token `api-investigacion`, 503 `not_ready` |
| `GET /api/v1/investigacion/familias/{busqueda}` | la familia de una búsqueda de la cuenta de la credencial (`ResearchFamilyStats`): de cada serie, las búsquedas con una serie del mismo papel y del mismo símbolo, la misma clase de datos y la validación solapada, con su estado y sus estadísticos, y lo que suman; solo lee PostgreSQL; 404 sin la búsqueda |
| `POST /api/v1/investigacion/congelaciones` | registra la congelación de una finalista de una búsqueda de la cuenta (`ResearchCandidateFreeze`, 64 KiB como mucho) después de sus comprobaciones de ADR-0025 §5: su versión en `draft`, su registro previo y su ventana fuera de muestra, de `D` días desde ahora (`ResearchCandidateFreezeRegistration`): 201, o 200 si ya la tenía; 400 `invalid_request` si la definición no es de la cuenta o su `strategy_id` ya es de otra versión; 404 sin la búsqueda; 422 `freeze_rejected` con su motivo; 429 `limit_reached` tras 20 en la semana UTC; y sin el token `api-investigacion`, que lee la repetición de la validación, 503 `not_ready` |
| `GET /api/v2/datos/catalogo` | la última versión del catálogo de Deriv en el log activo, o `null` si todavía no tiene ninguna (`DataCatalog`), con las entradas sin `underlying_symbol_type`, en `/api/v2/` desde la precisión del 2026-11-25 de ADR-0019 §6; como el gráfico |

Las rutas que cambian algo (`POST` y `DELETE`) exigen el `Origin` de `BUOH_API_ORIGIN`, `Sec-Fetch-Site: same-origin` si llega y `Content-Type: application/json`, o responden 403 `csrf_rejected`; con una sesión abierta exigen además el `X-CSRF-Token` de esa sesión. Las del motor, `/api/v1/investigacion/` y `GET /api/v2/investigacion/datasets`, no: llevan la credencial del motor en `Authorization: Bearer`, nunca la cookie, rechazan cualquier petición con `Origin` (403 `csrf_rejected`) y solo valen desde `BUOH_API_MOTOR_IPS`, con 60 peticiones por minuto como mucho (ADR-0023 §5). Los errores y sus códigos están en el OpenAPI (`generated/openapi.json`) y en los [contratos de dominio](../../docs/arquitectura/contratos-de-dominio.md), «Mensajes de la API».

## La orden `cuenta`

`node dist/cli/cuenta.js alta <usuario>` crea el enlace para dar de alta la cuenta, que se crea sin credencial si no existe; `… restablecer <usuario>`, el enlace para ponerle una contraseña y un código nuevos; `… cerrar-sesiones <usuario>`, cierra todas las sesiones abiertas de la cuenta (ADR-0019 §2 y §3). `… motor crear <usuario>` crea la credencial del motor de investigación de una cuenta dada de alta y anula la anterior, y `… motor revocar <usuario>` la anula (ADR-0023 §5). En producción se ejecuta en la consola de `buoh-api`, en Render, con el entorno del servicio. El usuario tiene de 3 a 32 caracteres: minúsculas sin acentos, cifras, `-` y `_`.

- Escribe en stdout una línea con lo que es el enlace y su vencimiento, y en la siguiente su dirección, `<BUOH_API_ORIGIN>/enlace/#<token>`. Nadie más ve ese token: la base solo guarda su HMAC.
- El enlace vale 15 minutos y un solo uso. Uno nuevo de la cuenta anula el anterior.
- En `production`, `alta` no crea ningún enlace si ya hay una cuenta dada de alta.
- `motor crear` escribe, con la descripción, el identificador de la cuenta, que `infra/vps-investigacion/preparar.sh` pide, y en la línea siguiente el token del motor, `buoh_motor_` y 43 caracteres, que no vence y solo sale esa vez: la base guarda su HMAC.

| Salida | Significado |
|---:|---|
| 0 | el enlace, cuántas sesiones cerró `cerrar-sesiones`, el token de `motor crear` o la anulación de `motor revocar`, en stdout |
| 1 | no se pudo: el motivo y su código en stderr, como `account_already_enrolled`, `account_not_found`, `no_research_credential`, `not_ready` o el SQLSTATE de PostgreSQL, nunca su mensaje |
| 2 | un uso o una configuración que no valen, sin abrir la base |

Son los códigos de `node dist/cli/cuenta.js`. Con `pnpm --filter @buoh/api run cuenta -- …`, pnpm devuelve 1 también en lugar del 2; el motivo sigue en stderr.

## `db:migrate`

Aplica las migraciones pendientes de `migrations/` en orden, todas en una transacción, con un bloqueo para que dos procesos no migren a la vez, y crea el esquema `buoh_api` si no existe (ADR-0019 §7). Lee `BUOH_DEPLOYMENT_ENVIRONMENT` y `BUOH_POSTGRES_HOST`, `_PORT`, `_DB`, `_USER`, `_PASSWORD` y `_SSLMODE`, con los valores de los servicios locales si faltan, salvo la contraseña. En `production`, `BUOH_POSTGRES_SSLMODE` es `require` o `verify-full`, y `BUOH_POSTGRES_OWNER_ROLE` nombra el rol del que son el esquema y las tablas (`buoh_dueno`). Allí no lo corre nadie a mano: lo corre `buoh-operaciones`, en un proceso con solo la credencial dueña (runbook de ingesta, «Operaciones (`buoh-operaciones`)»).

Escribe una sola línea JSON en stdout, con la forma de la del `db:migrate` del worker:

| Salida | Línea |
|---:|---|
| 0 | `{"applied":[…],"current":[…],"status":"migrated"}`: las aplicadas en esta ejecución y todas las de la API |
| 1 | `{"code":"MIGRATION_INVALID","migration":…,"reason":…,"status":"failed"}` si las migraciones no cuadran (`migration_changed`, `migration_unknown` o `migration_out_of_sequence`), o `{"code":"MIGRATION_FAILED",…,"reason":…,"status":"failed"}` si PostgreSQL no responde o rechaza el SQL, con el motivo saneado (el SQLSTATE, el código del error o el nombre de su clase, como `Error` con un servidor sin TLS) y, si rechazó una migración, `migration` |
| 2 | `{"code":"ConfigError","message":"Configuración inválida o ausente: …","status":"failed"}`, con los nombres de las variables rechazadas |

Nunca escribe el mensaje de un error, que puede llevar el usuario, la base o el servidor.

## Dónde está cada cosa

- `src/routes.ts`: la tabla de rutas (`API_ROUTE_SPECS`), que registra Fastify y de la que sale el OpenAPI, y sus manejadores (`apiRoutes`). Una ruta no existe sin el esquema de su consulta, de su cuerpo si es `POST` y de cada respuesta.
- `src/app.ts`: la aplicación: compiladores de Zod, errores, CSRF (`src/csrf.ts`), cabeceras y registro, y la ruta comodín que sirve la web.
- `src/headers.ts` y `src/web.ts`: las cabeceras de seguridad por tipo de respuesta, y la lectura de `apps/web/out-api` con la política de contenido y los hashes de cada HTML (§9).
- `src/log.ts`: los campos del registro, una lista cerrada (ADR-0019 §11).
- `src/config.ts`: la configuración; `src/readiness.ts` y `src/postgres/readiness.ts`, la espera de las migraciones.
- `src/auth/`: la contraseña (`password-policy.ts`, `common-passwords.ts`, `password-hash.ts`), el TOTP (`totp.ts`, `base32.ts`), el secreto guardado (`seal.ts`), los tokens de los enlaces (`tokens.ts`) y las sesiones y su token CSRF (`session-token.ts`), todo con `node:crypto`.
- `src/accounts/`: las cuentas y los enlaces (`links.ts`, `store.ts`), las sesiones y el inicio de sesión (`sessions.ts`), los límites de intentos en memoria (`limits.ts`) y el agrupado de los fallos (`login-failures.ts`); `src/audit.ts` guarda cada entrada de auditoría; `src/account-command.ts` y `src/cli/cuenta.ts`, la orden `cuenta`.
- `src/cli/serve.ts`: el arranque y la parada con `SIGTERM`.
- `src/data/reader.ts`: las lecturas del sistema de datos, con el código del worker por la ruta `lectura` y el pool de `buoh_api_lectura` (`createReaderPool`, en `src/postgres/pool.ts`). ESLint no deja importar en `src/` el punto de entrada principal del worker.
- `src/data/market.ts`: las lecturas de R2, el gráfico y el catálogo (`createMarketDataReader`), con un almacén de objetos que rechaza toda escritura (`readOnlyObjects`), la caché de los segmentos (`LruCache`) y la de los objetos pequeños (`ObjectBytesCache`), y un gráfico a la vez.
- `src/queue/`: la cola del proceso hijo (ADR-0019 §12; ADR-0025 §10): `queue.ts` corre de uno en uno lo que no tiene resultado en PostgreSQL, con sus intentos y sus cortes; `child.ts`, el hijo con `fork`, su entorno explícito, su vigilante de memoria, su plazo y su `oom_score_adj`; y `store.ts`, sus consultas. `src/cli/estadisticos.ts` es el hijo de los estadísticos, que suma las listas con `src/research/statistics.ts`; `src/research/family.ts` compone la familia de una búsqueda. `review-store.ts` y `oos-store.ts` son las consultas de la revisión técnica y de la prueba fuera de muestra (ADR-0025 §6 y §7); `src/cli/replica.ts` y `src/cli/fuera-de-muestra.ts`, sus hijos, que corren el backtest con `src/research/replica-run.ts` y `oos-run.ts`; y `src/research/evidence.ts`, la prueba por apuestas, la línea base y el informe de evidencia (§11).
- `data/`: la lista de bloqueo de las contraseñas, con su origen y su licencia (`data/README.md`); `scripts/build-common-passwords.ts` la vuelve a construir.
- `migrations/`: las migraciones del esquema `buoh_api`, que solo añaden. `0001_auditoria.sql` crea `audit_events`; `0002_cuentas.sql`, las tablas de las cuentas; y `0003_sesiones.sql`, las de las sesiones, todas append-only.
- `src/postgres/`: la conexión (`config.ts`, `pool.ts`, `errors.ts`, `transaction.ts`) y las migraciones (`migrate.ts`); `src/migrate-command.ts` y `src/cli/migrate.ts`, el comando `db:migrate`.
