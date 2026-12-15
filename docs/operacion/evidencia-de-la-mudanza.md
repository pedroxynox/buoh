# Evidencia de la mudanza

La mudanza de producción de Render al VPS ([ADR-0028](../arquitectura/adr/0028-produccion-en-un-vps-de-ovhcloud.md) §12; PR 5 de su §15), el lunes 2026-12-14, con los pasos de «La mudanza» del [runbook de producción en el VPS](runbook-produccion-en-vps.md) y el `mudanza.sh` del commit `aa1e202`. Las horas son UTC. No tiene la IPv4 del VPS, ni el servidor de Render, ni ningún secreto, ni datos de mercado: solo nombres de esquemas, números de tablas, tiempos y memoria.

## Resultado

- Desde el 2026-12-14 a las 00:18:51, la captura, las operaciones y la API corren en el VPS, sobre una copia de la base de Render que coincidió, tabla por tabla, por filas y por hash. R2 no cambió.
- El hueco de la captura en el traspaso fue de unos 14 s en R_100 y en el oro, por debajo de los 60 s del objetivo (ADR-0028 §12). La vuelta de las cotizaciones de la ventana quedó entera.
- Las vigilancias «operaciones» y «salud» recibieron un fallo en cada ejecución, aunque las ejecuciones terminaron bien. El PR #244 arregló la unidad. Desde que está instalado, «operaciones» recibe su señal y «salud» ninguna, por cómo se leía el diario, y el PR que lo arregla espera a que el propietario lo instale («Las vigilancias»).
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
- **La web.** El propietario entró en `https://<IPv4>` con su contraseña y su código, y Mercados mostró el gráfico de cada mercado. Vio dos huecos hacia las 21:20 de su hora (00:20 UTC) en cada uno, y tardó en abrir cada mercado. Los datos tienen un solo hueco, el del traspaso; el segundo hueco y el tiempo de carga quedan sin explicar («Lo que queda»).
- **`buoh-api` de Render.** El agente le pidió al propietario, en el paso 1, suspender `buoh-api` junto con `buoh-operaciones`, y no comprobó que quedara suspendido. No lo quedó: `https://buoh-api.onrender.com` siguió respondiendo (200 a las 02:30), y sus tablas de `buoh_api` en Render se leyeron por índice por última vez a las 00:34:26 (`pg_stat_user_tables`). El propietario lo suspendió hacia las 02:33, y desde entonces responde 503. Lo que escribió en `buoh_api` de Render después de la copia del paso 2 quedó solo en Render, y una vuelta atrás que devuelva `buoh_api` lo reemplaza (runbook, «Volver atrás», paso 3). Desde el PR que lo registra, el runbook pide comprobar el 503 antes de seguir («La mudanza», paso 1).
- **`buoh-postgres` de Render.** El 2026-12-14 el propietario preguntó si podía suspenderla. El agente le explicó que no hasta el día 8, porque la necesitan la vuelta atrás y el cerrojo (runbook, «Volver atrás» y «El día 8»).
- **Las vigilancias.** `web`, `copias`, `sistema` y `actualizador`, en verde. `operaciones` y `salud`, en rojo (abajo).
- **Las copias.** A las 00:35, 50 WAL guardados y ningún fallo (`pg_stat_archiver`). El cerrojo seguía en `retiene 8 de 8`.
- **La memoria**, a las 00:35, `memory.peak` y `anon` del cgroup de cada unidad: `buoh-ingesta@1`, 82 767 872 y 78 913 536 bytes; `buoh-api`, 121 663 488 y 71 618 560; `buoh-cerrojo@render`, 8 343 552 y 4 456 448. Según systemd, las tres ejecuciones de las operaciones llegaron a 119,1M, 125,6M y 121,8M. Todas quedan lejos de su `MemoryMax`: 512 MB la captura, la API y las operaciones (ADR-0028 §4), y 64M el cerrojo.

## Las vigilancias

Cada ejecución de `buoh-operaciones` terminó bien, y aun así «operaciones» y «salud» recibieron su señal de fallo, con el motivo `sin el resultado de la ejecución`. `buoh-operaciones.service` nombraba la misma unidad, `buoh-vigilar-operaciones.service`, en `OnSuccess=` y en `OnFailure=`, y systemd 259 la ve entonces con dos orígenes y no le pasa `MONITOR_SERVICE_RESULT`: el diario lo dice en cada ejecución, `multiple trigger source candidates for exit status propagation (buoh-operaciones.service, buoh-operaciones.service), skipping`. Sin ese resultado, `vigilar-operaciones.mjs` manda un fallo a las dos. El ensayo no lo mostró, porque sus unidades no llevan las vigilancias (`mudanza.sh unidad-ensayo`), y `systemd-analyze verify` no avisa.

El agente lo comprobó en el VPS a las 00:32, con unidades transitorias en `/run/systemd/system`, que borró después: la unidad nombrada en los dos sitios dio el mismo aviso y ningún resultado, y una plantilla con una instancia en cada sitio recibió `success` y `0` en la de `OnSuccess=` y `exit-code` y `1` en la de `OnFailure=`, con su `MONITOR_INVOCATION_ID`. El PR #244 hizo eso: `buoh-vigilar-operaciones@.service`, con `@exito` en `OnSuccess=` y `@fallo` en `OnFailure=`, y `preparar.sh` borra la unidad anterior. El propietario lo instaló con `preparar.sh`, sin opciones, desde `b8a1f80`, el 2026-12-14 hacia las 14:00: `buoh-vigilar-operaciones@exito` arrancó a las 14:01:30, ya sin `multiple trigger source candidates`.

Desde entonces, `buoh-vigilar-operaciones@exito` sale con 1 en cada ejecución: `vigilar-operaciones: Command failed: journalctl --no-pager -o json -u buoh-ingesta@*.service --grep=market_closed --since=@…`. Con `--grep`, journalctl sale con 1, sin nada en stderr, cuando ninguna entrada coincide. Se comprobó en el VPS a las 14:07: con `--grep=market_closed`, salida 1 y stderr vacío; con `--grep=ingest`, salida 0. El diario de la captura empieza el 2026-12-14 a las 00:18:48 y no tiene ningún `market_closed`. `diario()` usaba `execFileSync`, que lanza con cualquier salida distinta de 0, así que «operaciones», que va antes, recibía su señal, y «salud», ninguna. Este arreglo toma esa salida como un diario vacío solo con `--grep` y sin nada en stderr. Sin permisos, journalctl también sale con 1, pero con un mensaje en stderr (`No journal files were opened due to insufficient permissions`), y sigue siendo un fallo (`scripts/vps-produccion.test.mjs`). Lo instala `preparar.sh`, sin opciones, desde el clon del propietario, con el commit de `main` que le dé el agente. Hasta entonces, «salud» no avisa de un fallo de verdad, y el agente mira las operaciones en cada entrada.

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

- Instalar el arreglo de la lectura del diario con `preparar.sh` y ver que «operaciones» y «salud» reciben su señal («Las vigilancias»).
- El día 8, con 7 días buenos y la restauración desde `buoh-copias` (runbook, «El día 8»; PR 6 de ADR-0028 §15).
- El segundo hueco que vio el propietario en el gráfico de cada mercado, hacia las 00:20, y lo que tarda en abrirse un mercado en la web del VPS.
- La memoria anónima de una compilación del actualizador, con `buoh-muestras` (evidencia del ensayo, «La memoria»).
