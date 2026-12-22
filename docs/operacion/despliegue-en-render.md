# Despliegue en Render

## Alcance

`render.yaml` solo define el sitio oficial (`apps/site`), como sitio estático gratuito ([ADR-0013](../arquitectura/adr/0013-publicacion-del-sitio-en-render.md)). El sistema de datos y la API con la web estuvieron en un Blueprint aparte, `buoh-datos`, con el archivo `render-datos.yaml` ([ADR-0018](../arquitectura/adr/0018-sistema-de-datos-en-produccion.md) §2; [ADR-0019](../arquitectura/adr/0019-api-cuentas-y-auditoria.md) §10), hasta el día 8 de la mudanza: desde el 2026-12-14 corren en un VPS de OVHcloud, y en el día 8 el propietario desconectó ese Blueprint y borró sus servicios y su base, y el PR 6 de [ADR-0028](../arquitectura/adr/0028-produccion-en-un-vps-de-ovhcloud.md) §15 quitó el archivo y su prueba ([runbook de producción en el VPS](runbook-produccion-en-vps.md), «El día 8»). Lo que definía queda abajo, como registro. El almacenamiento de objetos sigue en Cloudflare R2, fuera de Render.

## Qué define `render.yaml`

Un servicio, `buoh-sitio`:

- **Compilación:** con Node 24.22.0 (de `.node-version`) y pnpm 12.14.0, instala el sitio, sus paquetes y las herramientas de la raíz (`--filter "@buoh/site..."`), con el Node 24.22.0 que pide `devEngines`, y ejecuta su `build`. Publica `apps/site/out`. La variable `SKIP_INSTALL_DEPS` impide que Render instale antes por su cuenta con npm o yarn.
- **Cuándo despliega:** después de cada commit en `main` cuyos checks de CI pasaron, y solo si el commit toca algo de lo que depende el sitio: `apps/site`, `packages/design-system`, la configuración de pnpm, Node o TypeScript, o `render.yaml`. Los cambios de pruebas y de Markdown no despliegan. Un cambio de `render.yaml` pasa por la sincronización de su Blueprint, que con `render-datos.yaml` desplegó sin esperar a CI («Qué definía `render-datos.yaml`, hasta el día 8», «Cuándo despliegan»); con el sitio no se ha comprobado.
- **Sin vistas previas** de los PR.
- **Cabeceras en todas las rutas:** `X-Robots-Tag: noindex, nofollow`, `Content-Security-Policy`, `Referrer-Policy`, `X-Content-Type-Options` y `Permissions-Policy` (ADR-0013 §3 y §6).

`scripts/render-blueprint.test.mjs` comprueba que `render.yaml` solo tiene ese servicio, sin claves de más, y que conserva esas cabeceras.

Render conserva las reglas de cabecera que se quitan de `render.yaml` y las que se añaden a mano en su panel: para quitar una, hay que borrarla también allí.

## Qué definía `render-datos.yaml`, hasta el día 8

El registro de lo que corrió en Render del 2026-11-01 al 2026-12-14. Desde el día 8, el archivo, su prueba y sus servicios ya no existen, y lo que dice esta sección en presente vale para ese periodo: lo que corre hoy, con las mismas órdenes y variables, son las unidades de `infra/vps-produccion/systemd/` (ADR-0028 §4), que comprueba `scripts/vps-produccion.test.mjs`. El sistema de datos de producción (ADR-0018 §1 a §3), todo en la región `virginia`:

- **`buoh-postgres`:** Render Postgres `0.1c-256mb`, con 5 GB de disco desde el PR 3 de [ADR-0021](../arquitectura/adr/0021-mercados-reales-y-fuentes-de-investigacion.md) §9 (antes, 1 GB; Render no lo reduce), sin almacenamiento autoescalado y PostgreSQL 18, con la base y el usuario `buoh`. Acepta conexiones de cualquier IP (`ipAllowList` con `0.0.0.0/0`), como decidió el propietario (ADR-0018 §9).
- **`buoh-ingesta`:** background worker `0.5c-512mb`, con una sola instancia, que corre `ingest --live --symbol R_100 --symbol frxXAUUSD` en `production`, con 60 s para parar antes de `SIGKILL`. El oro llegó con el PR 3 de ADR-0021 §9: cada símbolo tiene su secuencia de logs, en el mismo proceso (ADR-0021 §1).
- **`buoh-operaciones`:** cron job `0.5c-512mb`, cada 5 minutos en UTC (`*/5 * * * *`), que corre `operations` (ADR-0018 §11). Desde F2.3 compila también la API y, en su paso 1, crea el rol `buoh_api` y migra su esquema cuando tiene su contraseña (ADR-0019 §7). Desde el PR 4 de ADR-0020 §13, con `BUOH_PUBLICACION_POSTGRES_PASSWORD`, que Render genera en el propio servicio (`generateValue`), prepara `buoh_datasets` y publica y verifica los datasets vivos (pasos 6 y 7; [runbook](runbook-ingesta-de-datos.md), «Datasets vivos (PR 4 de ADR-0020)»). Desde el PR 2b de [ADR-0021](../arquitectura/adr/0021-mercados-reales-y-fuentes-de-investigacion.md) §9, `BUOH_OPERACIONES_SIMBOLOS` dice los símbolos capturados en vivo, con una secuencia de logs cada uno: desde el PR 3, `R_100,frxXAUUSD`, los mismos del `--symbol` de `buoh-ingesta` ([runbook](runbook-ingesta-de-datos.md), «Operaciones (`buoh-operaciones`)», «Configuración»). Desde el PR 5f de ADR-0021 §9, con `BUOH_LOTES_POSTGRES_PASSWORD`, que Render genera en el propio servicio, y el token `lotes`, pide los lotes a Deriv y publica sus datasets ([runbook](runbook-ingesta-de-datos.md), «Los lotes (PR 5f de ADR-0021)»).
- **`buoh-historia`**, el background worker temporal del PR 6e de ADR-0021 §9, ya no está en el archivo: se quitó cuando la historia quedó pedida y publicada, y el propietario lo borró en Render el 2026-11-29 ([runbook](runbook-ingesta-de-datos.md), «La historia en producción (PR 6e de ADR-0021)», «Quitar `buoh-historia`»).
- **`buoh-api`:** servicio web `0.5c-512mb`, con una sola instancia, que sirve la API y la web (`out-api`) en el mismo origen, en `production`, con su ruta de salud `/api/salud` (ADR-0019 §9 y §10). Es el único que acepta tráfico de internet; los demás no exponen ningún puerto.
- **Planes:** son los nombres que Render da desde el 2026-08-26, con el mismo precio: `0.1c-256mb` es el Basic-256mb, y `0.5c-512mb`, el Starter.
- **Compilación y arranque:** cada servicio instala y compila solo lo suyo, con pnpm 12.14.0 y el Node de `.node-version`: `buoh-ingesta`, el worker; `buoh-operaciones`, el worker y la API (para migrar su esquema); `buoh-api`, la API, la web (`out-api`) y, desde F2.4, el worker, del que la API lee por la ruta `@buoh/market-data-worker/lectura` (ADR-0019 §8). Arrancan con Node directamente y sus tamaños de V8 delante del script, sin pnpm, para que el `SIGTERM` de Render llegue al proceso: `WORKER_NODE_FLAGS` el worker y `API_NODE_FLAGS` la API (los mismos valores, fijados con una medición; [evidencia](evidencia-memoria-f2-3.md)).
- **Cuándo despliegan:** después de cada commit en `main` cuyos checks de CI pasaron, y solo si toca algo de lo que depende el servicio: el worker y sus paquetes (`contracts`, `domain`) para `buoh-ingesta` y `buoh-operaciones`, más `apps/api` para `buoh-operaciones`; y `apps/api`, `apps/web`, desde F2.4 también el worker, y sus paquetes (`contracts`, `design-system`, `domain`, `prototype-data`) para `buoh-api`. Así, un cambio en el worker despliega todos los servicios; o la configuración de pnpm, Node o TypeScript, o `render-datos.yaml`. Los cambios de pruebas y de Markdown no despliegan. Con el Blueprint creado, un push a `main` que cambia `render-datos.yaml` aplica el cambio (*Auto Sync*). Una variable nueva en un servicio que ya existe puede quedar pendiente de aprobar: el 2026-11-03, la sincronización creó `buoh-api` pero dejó así la variable `BUOH_API_POSTGRES_PASSWORD` de `buoh-operaciones`, hasta que el propietario la aprobó (**Manual Sync** y después **Approve**, en la página del Blueprint). Después de fusionar un cambio del Blueprint, hay que mirar si quedó algo pendiente ([runbook de la API](runbook-api.md), «Desplegar»; [evidencia](evidencia-api-f2-3.md)). Dos cosas más, del 2026-11-04 ([evidencia de F2.4](evidencia-datos-f2-4.md)):
  - **Una sincronización puede desplegar sin esperar a CI.** Render documenta que un push que cambia el archivo del Blueprint despliega los recursos que cambia ([Render: Blueprints](https://render.com/docs/infrastructure-as-code)), sin decir si espera a los checks de CI. El 2026-11-04 no esperó: `buoh-api`, cuya sección cambió el PR #91, sirvió su código antes de que terminara `desktop:windows`, y `buoh-ingesta`, cuya sección no cambió, la esperó. Lo que se despliega es el último commit de `main`, así que un PR que cambia `render-datos.yaml` se fusiona con su rama al día con `main`, para que sea el árbol que CI probó en el PR, como pasó con el #91. Antes de dejarlo listo, el agente lo comprueba (`git fetch origin main` y después `git merge-base --is-ancestor origin/main HEAD`, que sale con 0) y dice en el comentario de listo que el PR cambia `render-datos.yaml` y que su rama tiene el último `main`. Esta guía añade que, si después se fusiona otro PR, ese PR deja de estar listo hasta que se actualice; actualizarlo es un commit nuevo, que pide CI en verde y un comentario nuevo (AGENTS.md, «Fusión»). Se mantiene el *Auto Sync* con esta regla: apagarlo pediría una **Manual Sync** del propietario en cada cambio del Blueprint.
  - **Una variable que copia (`fromService`) una variable nueva de otro servicio no se creó en la sincronización automática las dos veces que pasó.** El 2026-11-03, `BUOH_API_POSTGRES_PASSWORD` de `buoh-operaciones` quedó pendiente de aprobar. El 2026-11-04, la sincronización creó `BUOH_API_LECTURA_POSTGRES_PASSWORD` en `buoh-api`, no la creó en `buoh-operaciones` y falló sin decir por qué («Blueprint sync failed»). Las dos veces la creó una **Manual Sync** con **Approve**. Un PR que haga lo mismo lo avisa. Si llega ese email, el propietario le pasa al agente el error de la página del Blueprint, y el agente le dice cuándo sincronizar y qué aprobar ([runbook de la API](runbook-api.md), «Desplegar», paso 2). El agente pide ese error antes de dar los pasos. Si no lo puede ver, como el 2026-11-04, la **Manual Sync** se hace mirando la lista de cambios antes de aprobar: solo se aprueba lo que el PR espera.
- **Variables:** el servidor, el puerto y la base salen de `buoh-postgres` (`fromDatabase`). Render genera las contraseñas de los roles y las tres claves del servidor de la API (`generateValue`); `buoh-operaciones` toma la de `buoh_ingesta` de `buoh-ingesta`, y la de `buoh_api` y, desde F2.4, la de `buoh_api_lectura` (`BUOH_API_LECTURA_POSTGRES_PASSWORD`, ADR-0019 §8) de `buoh-api` (`fromService`). La credencial dueña sale de la base y solo la tiene `buoh-operaciones`. `buoh-api` usa el usuario `buoh_api`, con `BUOH_API_ORIGIN` fijo y `BUOH_POSTGRES_SSLMODE=require`. El endpoint y los tokens de R2 los pega el propietario al crear el Blueprint (`sync: false`). Desde F2.4, `buoh-api` lleva también el token `api`, de solo lectura, para el gráfico y el catálogo: `BUOH_API_S3_ENDPOINT`, `BUOH_API_S3_ACCESS_KEY_ID` y `BUOH_API_S3_SECRET_ACCESS_KEY` (`sync: false`), con `BUOH_API_S3_BUCKET=buoh-captura` y `BUOH_API_S3_REGION=auto` en el archivo. Render ignora las variables `sync: false` al sincronizar un Blueprint que ya existe, así que esas tres las pega el propietario en el servicio ([runbook de la API](runbook-api.md), «El token `api` de R2»). Lo mismo con el token `lotes` de `buoh-operaciones`, desde el PR 5f de ADR-0021 §9: `BUOH_LOTES_S3_ENDPOINT`, `BUOH_LOTES_S3_ACCESS_KEY_ID` y `BUOH_LOTES_S3_SECRET_ACCESS_KEY`, con `BUOH_LOTES_S3_BUCKET=buoh-captura` y `BUOH_LOTES_S3_REGION=auto` en el archivo ([runbook](runbook-ingesta-de-datos.md), «Los lotes (PR 5f de ADR-0021)»). Y con el token `api-investigacion` y las direcciones del VPS del motor de `buoh-api`, desde el PR 5d2 de ADR-0023 §14: `BUOH_API_INVESTIGACION_S3_ACCESS_KEY_ID`, `BUOH_API_INVESTIGACION_S3_SECRET_ACCESS_KEY` y `BUOH_API_MOTOR_IPS` ([runbook del motor](runbook-motor-de-investigacion.md), paso 6). Ninguna credencial lleva su valor en el archivo, y `buoh-operaciones` no tiene ninguna variable `BUOH_POSTGRES_*` ni `BUOH_S3_*`: se las da, con sus valores, a sus procesos.

`scripts/render-datos-blueprint.test.mjs`, que se quitó con el archivo, comprobaba los recursos y sus claves, la región, los planes, el disco, la versión, `ipAllowList`, la ruta de salud de `buoh-api`, los comandos, el plazo de parada, la única instancia, cuándo despliegan y de dónde sale cada variable. Desde el PR 3 de ADR-0021 §9 comprueba también que `buoh-ingesta` captura los mismos símbolos que `BUOH_OPERACIONES_SIMBOLOS`, cada uno con su secuencia. Cuándo despliegan lo saca de los `package.json`: los paquetes de los que depende cada servicio y, desde F2.4, las apps que importan sus apps, como el worker en la API. Las variables del worker las lee de sus esquemas (`src/config.ts` y `src/operations/config.ts`), las de `buoh-api` las compara con las de ADR-0019 §10 y, las del motor, con los nombres de `apps/api/src/config.ts`, y los tamaños de V8, de los `node-flags.ts` del worker y de la API: una variable que falta en el Blueprint, o una de más, lo hace fallar. También falla si el archivo, incluidos sus comentarios, lleva algo con forma de clave de R2, de valor generado por Render o de URL de PostgreSQL con credenciales.

Crear el Blueprint, pararlo, recuperarlo, rotar sus credenciales y borrarlo: [runbook de ingesta](runbook-ingesta-de-datos.md), «Producción (F2.2)», también como registro.

## Primera conexión (una vez, la hace el propietario)

El agente no tiene acceso a Render. El propietario:

1. Activa la verificación en dos pasos en GitHub, si no la tiene: quien entre en su cuenta de Render puede cambiar lo que publica el sitio.
2. Entra en [render.com](https://render.com) y crea una cuenta con su GitHub. El plan Hobby es gratuito.
3. En el panel, pulsa **New** y después **Blueprint**.
4. Conecta GitHub. Cuando GitHub pregunte a qué repositorios puede entrar Render, elige **Only select repositories** y solo `pedroxynox/buoh`. Render podrá leer todo el código y su historia, y escribir comentarios, estados y avisos en los PR, en los issues y en GitHub Actions, pero no cambiar el código (lista completa en ADR-0013, «Consecuencias»).
5. Pulsa **Connect** junto a `pedroxynox/buoh`. Deja la rama `main` y el archivo `render.yaml` que propone.
6. Revisa que la lista muestre un solo servicio, `buoh-sitio`, y pulsa **Deploy Blueprint**.
7. Espera a que termine el primer despliegue, unos minutos. La dirección aparece en la página del servicio, con la forma `https://buoh-sitio….onrender.com`. Se la pasa al agente.

El 2026-10-27, el servicio `buoh-sitio` respondía en `https://buoh-sitio.onrender.com` y pasó la comprobación de abajo (detalle en P-V1-07 de la [especificación de pendientes](../plan/especificacion-de-pendientes.md)).

## Comprobar un despliegue

Con la dirección del servicio en lugar de `<dirección>`:

```sh
curl -sI https://<dirección>/ | grep -i -E 'x-robots-tag|content-security-policy|set-cookie'
curl -s -o /dev/null -w '%{http_code}\n' https://<dirección>/no-existe/
```

Debe salir `x-robots-tag: noindex, nofollow` y la `content-security-policy`, ningún `set-cookie`, y `404` para la ruta que no existe. Las seis páginas del menú tienen que abrir.

La comprobación completa, como la del primer despliegue, repite con GET (`curl -s -D - -o /dev/null`) en las seis páginas, con barra final y sin ella, y en una ruta que no existe:

- las cinco cabeceras de `render.yaml` en todas las respuestas, y la `strict-transport-security` que añade Render;
- ningún `set-cookie`;
- la ruta que no existe responde `404` con la página propia del sitio;
- `http://` redirige a `https://`;
- lo que cargan las páginas (scripts, hoja de estilos, icono y fuentes) es del propio sitio y responde `200`.

Con HEAD (`curl -sI`), una ruta que no existe recibe el `404` de texto de Render, que no lleva esas cabeceras: compruébalas siempre con GET. Buscadores y navegadores piden las páginas con GET.

## Volver atrás

- **Despliegue anterior:** en la página de `buoh-sitio`, en la lista de despliegues, elegir uno bueno y pulsar **Rollback**. Render apaga entonces los despliegues automáticos. Cuando el problema esté corregido, se vuelven a encender en **Settings → Auto-Deploy → After CI Checks Pass**.
- **Apagar el sitio:** en la configuración de `buoh-sitio`, **Suspend**. Mientras está suspendido, la dirección responde con un error 503.
- **Quitarlo del todo:** primero borrar el servicio de `render.yaml` y fusionar, y después borrarlo del panel. Si solo se borra del panel, Render lo vuelve a crear en la siguiente sincronización del Blueprint.

Un despliegue que falla no cambia lo publicado: Render sigue sirviendo el último bueno.

## Costo

El sitio es gratis en el plan Hobby. Desde el día 8, Render no cobra nada más; lo que cuesta producción en el VPS está en ADR-0028 §14. Hasta entonces, el sistema de datos costaba unos 26 USD al mes desde que el propietario creó su Blueprint y desplegó la API: unos 19 USD de la base y los dos servicios de datos (ADR-0018 §14) más 7 USD de `buoh-api` (ADR-0019 §10). El oro, desde el PR 3 de ADR-0021 §9, suma el disco de 5 GB, unos 1,20 USD más al mes, y lo que escribe y lee en R2 y envía fuera de Render ([ADR-0021](../arquitectura/adr/0021-mercados-reales-y-fuentes-de-investigacion.md) §6 y [runbook](runbook-ingesta-de-datos.md), «Producción (F2.2)», «El oro (PR 3 de ADR-0021)»). `buoh-historia` costó unos 0,01 USD por hora hasta que el propietario lo borró en Render, el 2026-11-29 (ADR-0021 §9, precisión del PR 6e). Cada push a `main` que toca el Blueprint compila los servicios afectados. Todos cuentan contra lo incluido: 5 GB de tráfico de salida y 500 minutos de compilación al mes. Si se agota el tráfico y no hay tarjeta, Render suspende los servicios gratuitos el resto del mes. Si se agotan los minutos de compilación, deja de compilar y el sitio sigue con lo último publicado. Con tarjeta registrada, Render cobra el exceso: 0,15 USD por GB y 5 USD por cada 1000 minutos.

## Pendiente

- Dominio propio y revisión legal antes de quitar el `noindex` o anunciar el sitio (ADR-0013 §4). El PR que lo quite borra el `noindex` de la página y la regla `X-Robots-Tag` de `render.yaml`. Después, alguien con acceso a Render borra esa regla en el panel, que conserva las reglas de cabecera que ya no están en el Blueprint, y comprueba con `curl -sI` que ya no sale.
- El motor de señales `shadow` (F2.9) corre en el VPS de producción, con su unidad (ADR-0028 §3 y §15, PR 2), no en Render.
