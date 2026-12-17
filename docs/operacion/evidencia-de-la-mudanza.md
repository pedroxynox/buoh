# Evidencia de la mudanza

La mudanza de producción de Render al VPS ([ADR-0028](../arquitectura/adr/0028-produccion-en-un-vps-de-ovhcloud.md) §12; PR 5 de su §15), el lunes 2026-12-14, con los pasos de «La mudanza» del [runbook de producción en el VPS](runbook-produccion-en-vps.md) y el `mudanza.sh` del commit `aa1e202`. Las horas son UTC. No tiene la IPv4 del VPS, ni el servidor de Render, ni ningún secreto, ni datos de mercado: solo nombres de esquemas, números de tablas, tiempos y memoria.

## Resultado

- Desde el 2026-12-14 a las 00:18:51, la captura, las operaciones y la API corren en el VPS, sobre una copia de la base de Render que coincidió, tabla por tabla, por filas y por hash. R2 no cambió.
- El hueco de la captura en el traspaso fue de unos 14 s en R_100 y en el oro, por debajo de los 60 s del objetivo (ADR-0028 §12). La vuelta de las cotizaciones de la ventana quedó entera.
- Las vigilancias «operaciones» y «salud» recibieron un fallo en cada ejecución, aunque las ejecuciones terminaron bien. El PR #244 arregló la unidad y el PR #246, la lectura del diario: desde que el propietario lo instaló, el 2026-12-15, las dos reciben su señal («Las vigilancias»).
- El segundo hueco del gráfico no está en los datos ni en la respuesta de la API. Lo que tarda Mercados y la salud del oro en `paused` tienen la misma causa: el gráfico y `data:health` leen de R2 uno por uno los eventos del segmento abierto, a unos 50 ms cada lectura desde el VPS («El gráfico, la web y la salud del oro»). Desde el PR de la lectura del segmento abierto, los leen 8 a la vez, y falta comprobarlo en producción («Lo que queda»).
- En la ventana, `buoh-api` de Render no quedó suspendido hasta hacia las 02:33, y lo que escribió en `buoh_api` después de la copia del paso 2 quedó solo en Render («Después de la ventana»).
- Los cierres con el código 1008 de las cotizaciones en el ensayo no venían del VPS: Deriv también los hace a Render desde el 2026-12-02, solo cuando no ofrece los contratos pedidos, y no cambian la mudanza («Los cierres 1008 de las cotizaciones»).

## Antes de la ventana

- **`mudanza.sh`.** El propietario corrió `sudo infra/vps-produccion/preparar.sh`, sin opciones, con `aa1e202`, el commit de `main` con CI en verde, el 2026-12-13 antes de las 20:38. A las 20:38, el `mudanza.sh` instalado era igual al del clon. El VPS no se había reiniciado desde el 2026-12-12 a las 02:29:21 ni tenía un reinicio pendiente.
- **El muestreo del actualizador.** `buoh-muestras` seguía en marcha, desde el 2026-12-12 a las 02:47:44. Hasta entonces no hubo ninguna compilación: el actualizador terminó cada vuelta `unchanged`, y el muestreo solo registró sus revisiones (`buoh-actualizar@revisar.service`), con unos 16,8 MB de memoria anónima.
- **La copia previa de los logs cerrados**, el 2026-12-13 de las 20:40:47 a las 20:50:41, antes del corte del lunes:

| Paso | Resultado |
|---|---|
| `copiar buoh` de los 12 logs cerrados | 70 765 ms |
| `comparar render buoh` de esos 12 | Render, 215 549 ms; `buoh`, 6 176 ms; 180 tablas iguales |
| `copias.sh copias activar` | 300 s; la primera copia completa, `20261213-204549F`, en `buoh-copias` |

## La ventana

El corte semanal llegó antes: el primer latido del log 8 de R_100 es de las 00:00:03 y el del log 4 del oro, de las 00:00:32. La ventana empezó al terminar la ejecución de las 00:05 de Render, a las 00:07:26, y el propietario comprobó en el Laboratorio que el motor no tenía una búsqueda en curso.

| Paso | Hora | Resultado |
|---|---|---|
| 1. El propietario suspende `buoh-operaciones` en Render | después de las 00:07:26 | ningún informe de operaciones en Render después de las 00:08; `buoh-api` no quedó suspendido («Después de la ventana») |
| 1. `sesiones` | 00:09:38 | solo `buoh_ingesta`, 4 sesiones |
| 1. `buoh-cerrojo@render` | 00:09:44 | `retiene 6 de 8` |
| 2. `copiar` de los 14 esquemas fijos y de lotes | | 15 510 ms |
| 2. `comparar` de esos 14 | | Render, 26 911 ms; `buoh`, 1 101 ms; 208 tablas iguales |
| 2. `copiar` de los 5 logs cerrados desde la copia previa, que no estaban en el VPS | | 25 056 ms; ninguno de los 12 de la copia previa se fue de Render |
| 2. `comparar` de los 17 cerrados | hasta 00:15:36 | Render, 271 308 ms; `buoh`, 8 715 ms; 255 tablas iguales |
| 3. El propietario suspende `buoh-ingesta` en Render | | último latido en Render a las 00:18:38 |
| 3. El cerrojo | 00:18:40 | `retiene 8 de 8` |
| 3. `copiar` de los 4 esquemas en vivo, el activo y el preparado de cada uno | | 3 981 ms |
| 3. `comparar` de esos 4 | | Render, 1 877 ms; `buoh`, 113 ms; 60 tablas iguales |
| 3. `buoh-ingesta@1` | 00:18:49 | en marcha |
| 4. `buoh-operaciones.timer`, `buoh-api` y `buoh-vigilar-web.timer` | 00:19:12 | en marcha; la primera ejecución, la de las 00:20 |
| 4. El propietario cambia el origen de la API del motor (`preparar.sh --origen`) | antes de las 00:23:55 | el motor ya pide `/api/v1/investigacion/busquedas` y `/api/v1/investigacion/datasets` a la API del VPS |

En el paso 3, el agente dejó en marcha en el VPS, antes de que el propietario suspendiera `buoh-ingesta`, una unidad transitoria que esperaba `retiene 8 de 8` y entonces copiaba, comparaba y arrancaba la captura, con las mismas órdenes del runbook: así el hueco no dependió de cuándo llegara el mensaje del propietario. El origen va sin ruta («Cambiar el origen de la API» del runbook del motor): el primer intento, con una `/` final, salió con `el origen es https://<host>[:<puerto>], sin ruta`, y el segundo, sin ella, terminó bien.

**El traspaso.** La última conexión de Render se cerró a las 00:18:38.154 y la primera del VPS se abrió a las 00:18:51.546. En el índice de cada log activo, el único espacio de más de 3 s entre frames de 00:05 a 00:40 es el del traspaso: de las 00:18:37.886 a las 00:18:51.937 en R_100 (14,1 s) y de las 00:18:37.885 a las 00:18:51.579 en el oro (13,7 s). Con logs de unos 18 minutos, copiar y comparar los en vivo tardó unos 6 s, frente a los 79 s del ensayo con logs de 5 días, como estimó su evidencia.

**La vuelta de la ventana.** La de las 00:00 pidió en Render, en las ejecuciones de las 00:00 y las 00:05, sus 42 primeras peticiones: el cursor copiado al VPS seguía en la 42. En el VPS, la de las 00:20 pidió de la 42 a la 87 y paró por su plazo (`deadline`), y la de las 00:25 pidió de la 88 a la 125: las 126, ninguna abandonada, mejor que las 42 que preveía la evidencia del ensayo.

## Después de la ventana

- **Las operaciones.** Las ejecuciones de las 00:20, las 00:25 y las 00:30 terminaron cada paso `completed`. La salud de R_100 y del oro dio `healthy` y `connected`, sin condiciones abiertas, en las tres.
- **La web.** El propietario entró en `https://<IPv4>` con su contraseña y su código, y Mercados mostró el gráfico de cada mercado. Vio dos huecos hacia las 21:20 de su hora (00:20 UTC) en cada uno, y tardó en abrir cada mercado. Los datos tienen un solo hueco, el del traspaso («El gráfico, la web y la salud del oro»).
- **`buoh-api` de Render.** El agente le pidió al propietario, en el paso 1, suspender `buoh-api` junto con `buoh-operaciones`, y no comprobó que quedara suspendido. No lo quedó: `https://buoh-api.onrender.com` siguió respondiendo (200 a las 02:30), y sus tablas de `buoh_api` en Render se leyeron por índice por última vez a las 00:34:26 (`pg_stat_user_tables`). El propietario lo suspendió hacia las 02:33, y desde entonces responde 503. Lo que escribió en `buoh_api` de Render después de la copia del paso 2 quedó solo en Render, y una vuelta atrás que devuelva `buoh_api` lo reemplaza (runbook, «Volver atrás», paso 3). Desde el PR que lo registra, el runbook pide comprobar el 503 antes de seguir («La mudanza», paso 1).
- **`buoh-postgres` de Render.** El 2026-12-14 el propietario preguntó si podía suspenderla. El agente le explicó que no hasta el día 8, porque la necesitan la vuelta atrás y el cerrojo (runbook, «Volver atrás» y «El día 8»).
- **Las vigilancias.** `web`, `copias`, `sistema` y `actualizador`, en verde. `operaciones` y `salud`, en rojo (abajo).
- **Las copias.** A las 00:35, 50 WAL guardados y ningún fallo (`pg_stat_archiver`). El cerrojo seguía en `retiene 8 de 8`.
- **La memoria**, a las 00:35, `memory.peak` y `anon` del cgroup de cada unidad: `buoh-ingesta@1`, 82 767 872 y 78 913 536 bytes; `buoh-api`, 121 663 488 y 71 618 560; `buoh-cerrojo@render`, 8 343 552 y 4 456 448. Según systemd, las tres ejecuciones de las operaciones llegaron a 119,1M, 125,6M y 121,8M. Todas quedan lejos de su `MemoryMax`: 512 MB la captura, la API y las operaciones (ADR-0028 §4), y 64M el cerrojo.

## Las vigilancias

Cada ejecución de `buoh-operaciones` terminó bien, y aun así «operaciones» y «salud» recibieron su señal de fallo, con el motivo `sin el resultado de la ejecución`. `buoh-operaciones.service` nombraba la misma unidad, `buoh-vigilar-operaciones.service`, en `OnSuccess=` y en `OnFailure=`, y systemd 259 la ve entonces con dos orígenes y no le pasa `MONITOR_SERVICE_RESULT`: el diario lo dice en cada ejecución, `multiple trigger source candidates for exit status propagation (buoh-operaciones.service, buoh-operaciones.service), skipping`. Sin ese resultado, `vigilar-operaciones.mjs` manda un fallo a las dos. El ensayo no lo mostró, porque sus unidades no llevan las vigilancias (`mudanza.sh unidad-ensayo`), y `systemd-analyze verify` no avisa.

El agente lo comprobó en el VPS a las 00:32, con unidades transitorias en `/run/systemd/system`, que borró después: la unidad nombrada en los dos sitios dio el mismo aviso y ningún resultado, y una plantilla con una instancia en cada sitio recibió `success` y `0` en la de `OnSuccess=` y `exit-code` y `1` en la de `OnFailure=`, con su `MONITOR_INVOCATION_ID`. El PR #244 hizo eso: `buoh-vigilar-operaciones@.service`, con `@exito` en `OnSuccess=` y `@fallo` en `OnFailure=`, y `preparar.sh` borra la unidad anterior. El propietario lo instaló con `preparar.sh`, sin opciones, desde `b8a1f80`, el 2026-12-14 hacia las 14:00: `buoh-vigilar-operaciones@exito` arrancó a las 14:01:30, ya sin `multiple trigger source candidates`.

Desde entonces, `buoh-vigilar-operaciones@exito` sale con 1 en cada ejecución: `vigilar-operaciones: Command failed: journalctl --no-pager -o json -u buoh-ingesta@*.service --grep=market_closed --since=@…`. Con `--grep`, journalctl sale con 1, sin nada en stderr, cuando ninguna entrada coincide. Se comprobó en el VPS a las 14:07: con `--grep=market_closed`, salida 1 y stderr vacío; con `--grep=ingest`, salida 0. El diario de la captura empieza el 2026-12-14 a las 00:18:48 y no tiene ningún `market_closed`. `diario()` usaba `execFileSync`, que lanza con cualquier salida distinta de 0, así que «operaciones», que va antes, recibía su señal, y «salud», ninguna. El PR #246 toma esa salida como un diario vacío solo con `--grep` y sin nada en stderr. Sin permisos, journalctl también sale con 1, pero con un mensaje en stderr (`No journal files were opened due to insufficient permissions`), y sigue siendo un fallo (`scripts/vps-produccion.test.mjs`).

Del 2026-12-14 a las 14:01 a las 21:56 hubo 96 de esos fallos, uno por ejecución. Pararon antes de instalar el arreglo, porque el oro dejó un `market_closed` en su cierre de hacia las 22:00 y desde entonces `--grep` encontraba coincidencias. El propietario corrió `preparar.sh`, sin opciones, con `4ffc10f`, el PR #246, y `vigilar-operaciones.mjs` quedó instalado a las 02:07:51 del 2026-12-15, igual al del clon. `buoh-vigilar-operaciones@exito` corrió a las 02:11:37 y a las 02:16:37 y salió con 0. «Operaciones» recibió su señal de éxito, y «salud», una de fallo, con el motivo `frxXAUUSD: paused`: el agente lo reprodujo con `decidirSalud` sobre la ejecución de las 02:11:37. Es la salud del oro, que sale `paused` por su plazo («La salud del oro»). Desde las 02:20 hasta las 04:44 del 2026-12-15, cada ejecución de `buoh-vigilar-operaciones@` terminó bien, sin ninguna línea `vigilar-operaciones:` en el diario.

## El gráfico, la web y la salud del oro

La investigación del 2026-12-15, con las lecturas del agente en el VPS («Las lecturas del agente») y los objetos de `buoh-captura`, leídos desde el sandbox con el token `agente`, de solo lectura.

### El segundo hueco

Los datos tienen un solo hueco en cada mercado, el del traspaso. Entre los objetos de los logs 8 de R_100 y 4 del oro escritos de las 00:10 a las 00:40, el único espacio de más de 3 s entre ticks va de las 00:18:36 a las 00:18:52 en R_100 y de las 00:18:37 a las 00:18:51 en el oro. Hay un solo `connection_closed` en cada log, el `requested` de Render, de las 00:18:38, y un solo `connection_opened`, el del VPS, de las 00:18:51. Ninguno de los dos logs tiene un `history_recovery_result`.

La API tampoco da otro hueco. El agente pasó esos eventos, desde el principio de cada log hasta las 00:32:07, por las funciones del gráfico del worker (`chartItemsOf` y `assembleChartWindow` de `apps/market-data-worker/src/source-log/chart-window.ts`, con el perfil del esquema de fuente guardado en el log), como `wholeLogChart` en sus pruebas, para la ventana de 1 hora. Usó el perfil de medición (`row: null` en `createDerivLogProfile`), y la API, el de publicación del log: no cambia los huecos, porque un cierre `requested` no abre ninguno de conexión. Cada mercado da un solo hueco, `capture_stopped` con `not_requested`: de las 00:18:36.001 a las 00:18:51.999 en R_100 y de las 00:18:37.001 a las 00:18:50.999 en el oro. El gráfico solo lee el log activo, no el 7 de R_100 ni el 3 del oro ni los datasets publicados (`readChart` en `apps/api/src/data/market.ts`), y nunca saca un hueco de la distancia entre dos ticks (`chart-window.ts`).

Así que el segundo hueco sale del dibujo, y no de los datos. La web dibuja cada hueco como una banda de bordes discontinuos (`GapBands` en `apps/web/src/components/mercados/MarketCharts.tsx`). Con velas, que son de 1 minuto en la ventana de 1 hora, la vela de las 00:18, que toca el hueco, lleva además su propio borde discontinuo (`candlesOf` en `grafico.ts`). Antes del primer evento del log, a las 00:00, la ventana no tiene datos y no lleva banda, solo una nota (`MercadosReal.tsx`). Cuál de esos dibujos vio el propietario como un segundo hueco no consta: la lista de huecos debajo del gráfico da uno.

### Lo que tarda Mercados

El 2026-12-14, la API respondió 12 veces al gráfico (`GET /api/v1/datos/grafico`): 3 con 401 y 9 con 200. Las de 200 tardaron de 2 013 a 24 536 ms, con una mediana de 6 858 ms. Las de las 00:25 a las 00:33 tardaron 6 858, 14 535, 22 269, 24 536, 2 181 y 14 533 ms, y las de las 14:19, 2 013, 6 829 y 2 067 ms. Las 2 963 respuestas de las demás rutas, desde la mudanza, tienen una mediana de 2 ms y un máximo de 875 ms.

El gráfico lee de R2 cada evento del segmento abierto, uno por uno, con un `HeadObject` y un `GetObject`, y después los segmentos cerrados de la ventana, de 4 en 4 (`SourceEventLog.open` en `source-event-log.ts` y `S3ObjectStore.get` en `object-store.ts`). El segmento abierto cierra a los 300 s (`SEGMENT_POLICY`), así que tiene hasta unos 157 eventos en R_100 y unos 306 en el oro: unas 314 y 612 lecturas seguidas, a unos 50 ms cada una (abajo). Al cambiar de mercado, la API espera a que termine el gráfico que estaba leyendo, porque lee uno a la vez (`queue` en `market.ts`): las dos respuestas de las 00:32:04 y las 00:32:07, de 22 269 y 24 536 ms, llegaron una detrás de otra. La API guarda en memoria los eventos ya leídos (`ObjectBytesCache`), así que con la página abierta cada vuelta solo lee los nuevos. Pero al abrir Mercados después de un rato el segmento abierto es otro y se lee entero, y las cachés empiezan vacías en cada arranque de la API.

### La salud del oro

`data:health` tiene 30 s para todo su trabajo con cada secuencia (`HEALTH_DEADLINE_MS` en `apps/market-data-worker/src/health/command.ts`). Al vencer, da `paused` con `data_health_storage_unavailable` y `deadline_exceeded` si no estaba leyendo segmentos cerrados. Lee de R2 lo mismo que el gráfico en el segmento abierto, uno por uno, y además el esquema de fuente y los segmentos cerrados desde el último punto de control, que en los dos logs es el del último segmento cerrado.

El agente corrió `data:health` en el VPS el 2026-12-15, con las credenciales de `buoh_salud` y del token `salud`, en una unidad transitoria (`systemd-run`), y una sonda (`node --import`), en una carpeta temporal que borró al terminar, que contaba y medía cada petición a R2 y cada consulta a PostgreSQL, sin cambiar el código:

| Hora | Secuencia | Tiempo | Salud | Peticiones a R2 | Mediana y p90 de cada una | PostgreSQL |
|---|---|---|---|---|---|---|
| 04:54:23 | el oro, log 4 | 26 654 ms | `healthy` | 402 | 52,6 y 88,3 ms | 12 consultas, 29 ms |
| 04:54:43 | R_100, log 8 | 20 531 ms | `healthy` | 260 | 61,7 y 111,2 ms | 12 consultas, 25 ms |
| 04:55:12 | el oro, log 4 | 28 261 ms | `healthy` | 498 | 49,6 y 71,9 ms | 12 consultas, 35 ms |

Casi todo el tiempo son las lecturas de R2, una detrás de otra. El segmento abierto del oro tenía 200 eventos poco antes de la primera y crece con un evento por segundo: el oro tuvo unos 3 670 eventos por hora todo el 2026-12-14, salvo con el mercado cerrado, y R_100, unos 1 881. Con un segmento casi lleno, unos 306 eventos, el oro pasa de 30 s. R_100 lee la mitad, y su margen es de unos 5 s.

Por eso el oro sale `paused` solo a ratos, con el mercado abierto. Depende de cuántos eventos tiene el segmento abierto cuando empieza su salud, que va después de la de R_100, en la lectura del agente unos 20 a 30 s después del principio de cada ejecución. Cada segmento dura 300 s o algo más, porque cierra con el primer evento que llega a los 300 s (`evaluateSegmentRotation`), así que su corte cae unos segundos más tarde en cada hora frente al temporizador, unos 5 s por hora en los objetos de R2 del 2026-12-14. Durante horas cae justo después del principio de la salud del oro, que entonces lee un segmento casi lleno. Con el cierre del mercado de las 22:00, el corte vuelve a empezar en la reapertura. Eso explica los tramos: `healthy` hasta las 16:10 del 2026-12-14 y de las 23:00 a las 01:45, y `paused` de las 16:10 a las 22:00 y desde las 01:45 del 2026-12-15, salvo de las 04:35 a las 04:45: con un segmento casi lleno, la salud del oro queda cerca de los 30 s, y decide también la latencia de cada petición a R2. En esos tramos, la mediana por hora de cada ejecución de `buoh-operaciones` pasó de entre 67 y 89 s a entre 93 y 108 s. Desde Render, en Virginia, con el mismo código, el oro salía `paused` de 3 a 19 veces en cada día leído («Las lecturas del agente», el 2026-12-15 a las 02:20); la latencia de R2 desde allí no se midió.

La captura no tiene nada que ver: siguió recibiendo y guardando ticks todo el tiempo, y la salud que leen la API y el motor es la de R_100 (`readLatestStoredHealth`; `run.ts`). La web tampoco falla: tarda. Así que no se cumple ninguna condición de la vuelta atrás (runbook, «Volver atrás»). Lo que falla es la vigilancia «salud», que recibe un fallo mientras el oro sale `paused`. Como junta los dos mercados en una sola señal (`decidirSalud` en `infra/vps-produccion/vigilar-operaciones.mjs`) y Healthchecks.io solo avisa cuando cambia de estado, mientras está en rojo no avisa de un fallo de verdad, ni del oro ni de R_100. Hasta el arreglo del párrafo siguiente, el agente mira la salud de los dos en cada entrada al VPS.

El arreglo es leer los eventos del segmento abierto con varias peticiones a la vez, o sin el `HeadObject`, cuyo tamaño ya está en el índice. Sirve para `data:health`, para el gráfico y para el arranque de la captura, que usan la misma lectura. Lo hace el PR de la lectura del segmento abierto, con 8 lecturas a la vez y sin quitar el `HeadObject` («Lo que queda»).

## Las lecturas del agente

Cada lectura, con los pasos de «El acceso del agente por SSH» del runbook. La de las 04:44 necesitó dos conexiones.

- **El 2026-12-15, de las 02:20:12 a las 02:20:14.** Desde la mudanza, 312 ejecuciones de `buoh-operaciones`: 311 `completed` y 1 `failed`, por la verificación de R_100 de la ejecución de las 00:40 del 2026-12-14, con `ETIMEDOUT`. La salud de R_100, `healthy` en las 312. La del oro, `healthy` en 223, `paused` en 78 y `recovering` en 11. Los 78 `paused` son `deadline_exceeded` con `data_health_storage_unavailable`, con el mercado abierto: 71 del 2026-12-14, de hacia las 16:10 a las 22:00, y los demás desde las 01:45 del 2026-12-15. Los 11 `recovering` son del cierre de las 22:00 a las 23:00. En Render, con el log 3 del oro, la salud salió `paused` con `deadline_exceeded` 3 veces el 2026-12-07, 15 el 2026-12-08, 7 el 2026-12-09 y 19 el 2026-12-11 (esa lectura no da el 2026-12-10), y con los logs 7 y 8 de R_100, ninguna. A las 02:15, el oro tenía 613 eventos en los últimos 10 minutos. El cerrojo retenía 8 de 8, y el VPS no se había reiniciado desde el 2026-12-12 a las 02:29:21 ni tenía un reinicio pendiente. `buoh-muestras` seguía en marcha, y el actualizador había terminado 101 vueltas `unchanged` desde el 2026-12-14, sin ninguna compilación. Quedaba en fallo `buoh-ensayo-operaciones.service` (`not-found`), restos del ensayo.
- **El 2026-12-15 a las 02:33:35.** En marcha `buoh-api`, `buoh-ingesta@1`, Caddy, PostgreSQL y el cerrojo. Las copias completa, diferencial y del WAL, con `Result=success`. `buoh-muestras`, en marcha desde el 2026-12-12 a las 02:47:44, solo con las revisiones del actualizador, de 16 850 944 a 16 912 384 bytes anónimos, y ninguna compilación. El actualizador, `unchanged`.
- **El 2026-12-15, de las 04:44:46 a las 04:44:48 y de las 04:53:56 a las 04:55:12.** Dos entradas: en la primera, el agente buscó las tablas de los logs con nombres que no existen (`buoh_log_8` en lugar de `buoh_log_000008`), y en la segunda corrió `data:health` («La salud del oro»). El cerrojo, `retiene 8 de 8`; ningún reinicio desde el 2026-12-12 a las 02:29:21 ni reinicio pendiente. Desde la mudanza, 341 ejecuciones de `buoh-operaciones`, 284 el 2026-12-14 y 57 el 2026-12-15, y la única `failed`, la de las 00:40 del 2026-12-14. De las 02:20 a las 04:40, R_100, `healthy` en las 29; el oro, `paused` en 27 y `healthy` en 2, las de las 04:35 y las 04:40. En la segunda entrada, la de las 04:45 también salió `healthy` en el oro, y la de las 04:50, `paused`. La memoria que guarda el paso `memory` desde las 02:20 llegó a 108 232 704 bytes en el proceso principal, a 126 791 680 en su hijo más grande y a 234 819 584 en la suma, por debajo de los 384 MB con los que el agente se la presenta al propietario (decisiones vigentes, «Memoria medida de `buoh-operaciones`»). La copia diferencial del 2026-12-14 a las 05:04:02 y la completa, con `Result=success`. `buoh-api`, 152 264 704 bytes de `memory.peak` y 105 144 320 anónimos; `buoh-ingesta@1`, 107 917 312 y 95 924 224. La captura hizo 7 reintentos de escritura en R2 (`raw_object_write_retry`) desde la mudanza. El agente limpió `buoh-ensayo-operaciones.service` con `systemctl reset-failed`. `buoh-muestras` se volvió a arrancar a las 03:13:40 del 2026-12-15, sin reinicio del VPS, otra vez con `/run/buoh-muestras.sh`; quién lo volvió a arrancar no consta. Desde entonces solo registró una revisión del actualizador, a las 04:18:14, con 1 839 104 bytes anónimos, y ninguna compilación. El actualizador terminó cada vuelta `unchanged` hasta las 04:34:04, en `24b2ac9`.

## Los cierres 1008 de las cotizaciones

En el ensayo, Deriv cerró con el código 1008 cuatro de las seis ejecuciones de cada vuelta de las cotizaciones del VPS (evidencia del ensayo, «El minuto de la ventana»). Los informes `batch` de Render, leídos con `buoh_agente`, muestran lo mismo desde el 2026-12-02:

| Días | Ejecuciones con `close_code_1008` en Render |
|---|---|
| del 2026-11-27 al 2026-12-01 | ninguna |
| 2026-12-02 y 2026-12-03 | 7 cada día, la primera a las 22:06:47 del 2026-12-02 |
| 2026-12-04, viernes | 25, desde las 20:57 |
| 2026-12-05 y 2026-12-06 | 193 y 192 de 288 |
| del 2026-12-07 al 2026-12-10 | 6 o 7 cada día, todas de las 22:07 a las 22:57 |
| 2026-12-11, viernes | 25 |
| 2026-12-12, sábado, hasta la lectura del agente, por la tarde | 141: casi todas las ejecuciones de los minutos 10 a 25 de cada media hora |

Cada cierre de lunes a jueves llega después de 15 respuestas `ContractBuyValidationError` en la conexión, o de 16 (en el ensayo, de 15). De lunes a jueves solo pasa de 22:00 a 23:00, y entonces dan error también las de Bitcoin y Ethereum: las ejecuciones de las 22:05, que piden de la 21 a la 41 (`batch-rounds.ts`), cerraron tras 3 respuestas de R_100 y 15 errores. Los viernes empieza con el cierre de forex y los metales, y en fin de semana pasa cuando llegan las peticiones 42 a 125 de la vuelta, las de forex y los metales (`quoteMarkets` en `apps/market-data-worker/src/deriv/batch-profile.ts`), con sus mercados cerrados. Así, en la lectura del agente, Deriv cierra desde el 2026-12-02 una conexión con 15 errores seguidos, y lo que queda sin pedir son cotizaciones de contratos que Deriv no ofrecía en ese momento, a las que antes respondía con un error. No viene del VPS ni de que el ensayo pidiera a la vez que Render, y no cambia la mudanza: un lunes después del corte, fuera de las 22:00 a las 23:00, los mercados están abiertos, como mostró la vuelta de la ventana. No pedir las cotizaciones de un contrato que Deriv no ofrece iría en otro PR.

## Lo que queda

- Comprobar en producción el arreglo de la lectura del segmento abierto, que lee sus eventos 8 a la vez desde el PR de esa lectura (`SourceEventLog.open`), con las mismas peticiones a R2: que la salud del oro termina en sus 30 s con el mercado abierto y que Mercados carga antes («La salud del oro»). Lo comprueba la primera entrada del agente al VPS después de que el actualizador lo instale. La cuenta de antes, unas 612 lecturas seguidas a unos 50 ms, quedaría en unas 39 tandas de 8 eventos, cada una con sus dos lecturas seguidas, unos 4 s: es una estimación, sin medir.
- El día 8, con 7 días buenos y la restauración desde `buoh-copias` (runbook, «El día 8»; PR 6 de ADR-0028 §15).
- Quién volvió a arrancar `buoh-muestras` a las 03:13:40 del 2026-12-15, sin reinicio del VPS («Las lecturas del agente»).
- La memoria anónima de una compilación del actualizador, con `buoh-muestras` (evidencia del ensayo, «La memoria»).
