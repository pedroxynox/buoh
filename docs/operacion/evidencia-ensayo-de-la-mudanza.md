# Evidencia del ensayo de la mudanza

El ensayo de la mudanza de producción de Render al VPS ([ADR-0028](../arquitectura/adr/0028-produccion-en-un-vps-de-ovhcloud.md) §12; PR 4 de su §15), el 2026-12-12, con los pasos de «El ensayo» del [runbook de producción en el VPS](runbook-produccion-en-vps.md). Las horas son UTC. No tiene la IPv4 del VPS, ni el servidor de Render, ni ningún secreto, ni datos de mercado: solo nombres de tablas, números de filas, tiempos y memoria.

## Resultado

- La copia, la comparación, el ensayo en marcha y la restauración completa salieron bien. Producción no cambió: Render siguió con la captura, las operaciones y la API, y ningún proceso del ensayo tuvo un token que escriba en `buoh-captura`.
- La copia entera de la base falló con una extensión de Render, y el mismo PR arregla `mudanza.sh` («Lo que falló»). La mudanza no usa esa copia.
- La ventana cabe entre dos vueltas de las cotizaciones, pero en el ensayo Deriv cortó las cotizaciones de cada vuelta, algo que en Render no pasó el fin de semana del 2026-11-28 («El minuto de la ventana»). El traspaso con los logs de la ventana no se pudo medir un sábado («La ventana»).
- La memoria anónima de una compilación del actualizador no se midió: no entró ningún commit en `main` («La memoria»).

## Antes del ensayo

- **La credencial dueña de Render.** El propietario corrió `sudo infra/vps-produccion/preparar.sh --render` con el commit `24b2ac9`, el de `main` con CI en verde, antes de las 02:20.
- **El reinicio.** A las 02:20 el VPS tenía un reinicio pendiente desde el 2026-12-11 a las 03:24:45, por las actualizaciones que instaló `unattended-upgrades` a las 03:14:29: entre ellas, un núcleo nuevo, `libc6` y `dbus`. El de los sábados a las 04:00 (ADR-0028 §11) habría quitado las unidades del ensayo, que viven en `/run`. El agente se lo explicó al propietario, que respondió el 2026-12-12: «ok, reinicia ahora y sigue». El agente arrancó `buoh-reiniciar.service` a las 02:29:17; el VPS volvió a las 02:29:21 con el núcleo `7.0.0-48-generic`, en lugar del `7.0.0-28-generic`. En el VPS no corría nada de producción, así que no cortó nada.
- **El estado.** Ninguna unidad de producción en marcha, las credenciales `render-dueno` y `ensayo` guardadas, `mudanza.sh` instalado igual que el del clon y el disco al 6 %. `mudanza.sh esquemas` dio 30 esquemas en Render: 2 fijos, y en cada una de las 8 secuencias un log activo y uno preparado, más 6 cerrados en vivo y 6 en lotes.

## La copia y la comparación

| Paso | Hora | Resultado |
|---|---|---|
| `copiar buoh_ensayo`, la base entera | 02:31:22 | falló: `pg_restore` no pudo crear `pg_stat_statements` («Lo que falló») |
| `copiar buoh_ensayo` de los 30 esquemas de `esquemas` | 02:32:07 | 81 680 ms, sin privilegios, porque faltaban los roles |
| `comparar render buoh_ensayo` | 02:33:31 | Render leída en 293 036 ms y `buoh_ensayo` en 8 993 ms |

La comparación encontró 9 tablas distintas, todas de las que Render siguió escribiendo durante la copia: `buoh_datasets.dataset_verifications`, que escriben las operaciones; 5 tablas del log activo de R_100 (`buoh_log_000007`) y 1 del oro (`buoh_frxxauusd_log_000003`), de la captura; y 2 del log activo de `lotes_cotizaciones`. En todas, Render tenía más filas que la copia.

Las conexiones a Render, con `verify-full` y las autoridades del sistema (ADR-0028 §12, precisión del PR 3), funcionaron en cada paso. Copiar los 30 esquemas por su nombre equivale a la copia entera, que excluye `public` y toma todos los esquemas de buoh: en Render no hay otros.

## El ensayo en marcha

A las 02:38, `mudanza.sh latidos` dio un latido al log preparado de cada una de las 8 secuencias, y `mudanza.sh ensayo arrancar` arrancó las unidades del ensayo. Siguieron en marcha, salvo en las copias de la ventana (abajo), hasta las 16:02, cuando `mudanza.sh ensayo borrar` las paró y borró `buoh_ensayo`.

- **La captura.** A las 04:33, el log de R_100 del ensayo tenía 3356 eventos y 21 segmentos cerrados, con su último latido unos 8 segundos antes. El oro esperaba la apertura del 2026-12-14 a las 00:00 (`market_closed`).
- **La salud.** En la última ejecución, R_100 dio `healthy` en su log nuevo, sin condiciones abiertas, y el oro `paused`, con el mercado cerrado. En la primera ejecución, con los logs nuevos todavía sin segmentos en `buoh-ensayo`, los dos dieron `data_health_storage_unavailable`.
- **Las operaciones.** Corrieron 161 ejecuciones. Todas terminaron `failed`, y siempre por el mismo paso, `publication`, con `publication_not_derivable`: el log 7 de R_100, copiado, tiene sus segmentos en `buoh-captura`. Los demás pasos terminaron `completed`, con los fallos que prevé el runbook («El ensayo», «Cada paso de las operaciones en el ensayo»): `final_health` con `log_not_derivable` en los logs copiados, `verification` con `object_missing` en sus segmentos y `dataset_verification` con `OBJECT_LOCATION_UNSUPPORTED`. `roles_and_logs` creó los roles en la primera ejecución.
- **La web.** El propietario entró en `https://<IPv4>` con su contraseña y su código. Datos y Laboratorio se vieron bien. Mercados no mostró el gráfico (`ObjectReadError` en la API) ni el catálogo (`LogIntegrityError`): la API del ensayo lee `buoh-captura`, con sus tokens de solo lectura, y los objetos de los logs nuevos están en `buoh-ensayo`. En la mudanza, la captura y la API usan el mismo bucket.

## La ventana

El agente hizo la copia de la ventana (paso 5 del ensayo) con las unidades del ensayo paradas desde las 02:41:15 hasta que `ensayo arrancar` las volvió a arrancar, a las 02:43:22, y ya con los roles, así que con los privilegios de Render. El agente midió también los pasos 1 y 2 de la ventana de la mudanza:

| Paso | Tiempo |
|---|---|
| `esquemas` | 1317 ms |
| `sesiones` | 437 ms |
| `copiar` de los 14 esquemas fijos y de lotes (paso 2 de la ventana) | 15 612 ms |
| `comparar` de esos 14 | Render, 24 102 ms; `buoh_ensayo`, 1256 ms |
| `copiar` de los 2 logs activos en vivo (paso 3, el traspaso) | 18 786 ms |
| `comparar` de esos 2 | Render, 58 437 ms; `buoh_ensayo`, 1832 ms |
| `comparar` de 2 logs preparados, casi vacíos (02:46) | Render, 939 ms; `buoh_ensayo`, 85 ms |

- **El traspaso.** Con logs activos de 5 días, desde el corte del lunes 2026-12-07, copiar y comparar los dos en vivo suma unos 79 s, más que el objetivo de 60 s (ADR-0028 §12). En la ventana, un lunes poco después del corte, esos logs tienen una o dos horas, y el agente estima unos segundos: la lectura de Render crece con sus filas, y la de dos logs casi vacíos tardó menos de un segundo (estimación). Por eso no hace el PR que copiaría solo las filas nuevas (ADR-0028 §12, precisión del PR 4). La mudanza mide el traspaso real.
- **Las diferencias.** La comparación de los fijos encontró `dataset_verifications`, con 2 filas más en Render; la de los dos logs en vivo, 4 tablas de sus logs, con más filas en Render, que seguía capturando. Las dos copias se compararon con Render en marcha: en la ventana, con las operaciones y la captura suspendidas, no cambian.
- **Fuera del runbook.** Copiar los esquemas de lotes, también los preparados, les quitó en `buoh_ensayo` los latidos del ensayo. En la ejecución de las operaciones de las 02:43:22, al volver a arrancar, los lotes de las cotizaciones escribieron en el log copiado de `lotes_cotizaciones`, en `buoh_ensayo` y `buoh-ensayo`. De las 02:45:23 a las 02:47:00, con las unidades paradas otra vez, el agente volvió a copiar los 12 esquemas de lotes (11 806 ms; 180 tablas iguales a Render) y volvió a dar los latidos, esta vez al log siguiente de cada secuencia, porque los preparados ya tenían escrituras. Solo cambiaron `buoh_ensayo` y `buoh-ensayo`. En la mudanza no pasa: la base `buoh` no tiene latidos del ensayo.

## El minuto de la ventana

`buoh-operaciones` corre a los minutos 0, 5, 10… de cada hora (`buoh-operaciones.timer`), y cada media hora empieza una vuelta de las cotizaciones, de 126 peticiones repartidas entre sus seis ejecuciones (`apps/market-data-worker/src/deriv/batch-rounds.ts`). Lo que falta de una vuelta cuando empieza la siguiente no se pide nunca (`abandoned`).

En el ensayo, de las 02:40 a las 16:00, las ejecuciones de los minutos 0 y 5 de cada media hora pidieron casi siempre las 21 peticiones de su parte; en 24 de ellas, 8 respuestas fueron `ContractBuyValidationError`, las de Ethereum. En cada una de las otras cuatro, Deriv cerró la conexión con el código 1008 después de 15 respuestas `ContractBuyValidationError` (`stopped`, `disconnected`, `close_code_1008`), así que cada vuelta dejó 24 de sus 126 sin pedir. Pasó en las 110 ejecuciones que pararon, de las 161, y 25 vueltas dejaron 24 sin pedir y 2, 27.

Así, la ventana empieza cuando termina la ejecución del minuto 5, la segunda de su vuelta, y termina antes del minuto 30 siguiente: las vueltas de antes y de después no pierden ninguna ejecución por la ventana, y la de la ventana tiene pedidas 42 de sus 126, o 39 si Deriv corta también la del minuto 5, como en 2 de las 27 vueltas del ensayo (runbook, «La mudanza»). Por ejemplo, un lunes después de la copia previa, si empieza al terminar la ejecución de las 01:05, hacia las 01:07, tiene unos 23 minutos hasta las 01:30. Sus pasos más largos son las comparaciones del paso 2: la de los fijos, unos 25 s, y la de los cerrados, unos 3,5 minutos (estimación: la comparación entera de Render, 293 s, menos la de los fijos y la de los logs en vivo). Si la copia previa es de antes del corte del lunes, el paso 2 copia y compara además los dos logs en vivo que cierra ese corte, con unos 7 días: unos 2 minutos más (estimación con los 79 s de los de 5 días).

El agente no leyó las vueltas de Render del 2026-12-12. El 2026-11-28 y el 2026-11-29, un sábado y un domingo, Render guardó las 126 respuestas de cada vuelta ([evidencia de F2.5b](evidencia-mercados-f2-5b.md), «Lo capturado: los lotes»), también los errores de los mercados cerrados, sin que Deriv cortara. La causa no está explicada: puede ser del VPS, del ensayo, que pedía las mismas cotizaciones a la vez que Render, o un cambio de Deriv, que cortaría también a Render. Un sábado, lo que no se pide son respuestas de error de mercados cerrados; el riesgo está en que pase también con los mercados abiertos. Se investiga antes de la mudanza («Lo que queda»).

## La restauración completa

El agente borró a las 15:46:01 lo que guardó `comprobar-copias.sh` el 2026-12-11 (`copias.sh ensayo borrar`), ya sin la regla de un día. Después, en un clúster de PostgreSQL aparte (`restauracion`, puerto 5440), con el WAL continuo en `buoh-ensayo`, como en `comprobar-copias.sh`:

| Paso | Tiempo | Resultado |
|---|---|---|
| cargar `buoh_ensayo` con `pg_dump` y `pg_restore` | 45 245 ms | 892 MB |
| copia completa | 454 553 ms | |
| una tabla de 1000 filas después de la copia y `pg_switch_wal()` | | guardado su WAL |
| restaurar | 230 683 ms | |
| recuperar el WAL | 30 661 ms | |
| comparar, por filas y por el hash de `comparar` | | las 689 tablas coinciden, 3 144 201 filas |

La tabla de después de la copia comprueba que la restauración aplica también el WAL. Al terminar, el agente borró el clúster.

## La memoria

Un muestreo cada 60 s, de las 02:47:44 a las 15:58:49, después de las copias de Render, de `memory.peak` y de `anon` y `file` en `memory.stat` del cgroup de cada unidad. Cada cifra es el máximo de su columna:

| Unidad | `memory.peak` | `anon` |
|---|---|---|
| `buoh-ensayo-ingesta` | 94 187 520 bytes | 85 811 200 bytes |
| `buoh-ensayo-api` | 121 360 384 bytes | 95 051 776 bytes |
| `buoh-ensayo-operaciones` | 181 895 168 bytes | 116 359 168 bytes |
| `postgresql@18-main` | 2 722 361 344 bytes | 29 343 744 bytes |

- La primera ejecución de las operaciones, antes del muestreo, con las migraciones de cada log copiado, llegó a 225,6 MiB, según systemd. Todas quedan lejos de los 512 MB de su `MemoryMax` (ADR-0028 §4). La API no leyó objetos de los logs (arriba, «La web»), así que su cifra no es la del gráfico.
- **PostgreSQL.** Casi todo su `memory.peak` es `file`: la caché de páginas y la memoria compartida, que incluye los 512 MB de `shared_buffers`. En ese intervalo, su memoria anónima no pasó de unos 28 MiB, y la base del ensayo ocupaba 892 MB, por debajo de `effective_cache_size`, de 2 GB. La reserva del PR 1 (ADR-0028 §5) no cambia.
- **El actualizador.** Las 53 vueltas que registró su diario de las 01:56 a las 15:56 terminaron `unchanged`: `main` siguió en `24b2ac9`, que ya estaba armado, así que ninguna compiló, y la memoria anónima de una compilación (ADR-0028 §11) sigue sin medir. El agente deja en el VPS el muestreo de las compilaciones del actualizador, cada 2 s, en `/var/log/buoh-muestras-actualizador.log`, con la unidad transitoria `buoh-muestras`, hasta el próximo reinicio. El actualizador solo compila un commit que cambia lo que arma algún servicio (`SERVICES` en `infra/vps-produccion/actualizador.py`: el código de `apps/` y `packages/` que usan, sin sus pruebas, o `package.json`, `pnpm-lock.yaml` y los demás archivos de la raíz que lista), y este PR no cambia nada de eso: la primera compilación es la del primer commit así. Si un reinicio quita el muestreo antes, la sesión siguiente que entra en el VPS lo vuelve a poner: cada 2 s, el máximo de `anon` y `file` en `memory.stat` del cgroup de cada `buoh-actualizar@*.service`. Una compilación entre ese reinicio y esa sesión queda sin medir.

## Lo que falló

- **La copia entera.** Render tiene la extensión `pg_stat_statements`, en `public`, que `pg_dump` incluye en una copia de la base entera, y crearla exige un superusuario. Con privilegios, una copia entera trae también `ALTER DEFAULT PRIVILEGES FOR ROLE postgres`, que solo puede dar ese rol: lo mostró una copia de prueba de la estructura, a las 16:00, a una base aparte. Con `--exclude-extension='*'` y sin privilegios, la copia de prueba de la estructura entera de Render terminó bien, con sus 30 esquemas, y el agente borró esa base; con los datos no se probó. El VPS no tiene `pg_stat_statements`: buoh no lo usa, y solo lo leía el agente en Render (runbook de ingesta, «Acceso del agente»). Desde este PR, `mudanza.sh copiar` copia la base entera solo a `buoh_ensayo`, así, y la base `buoh`, solo por esquemas.

## Al terminar

- A las 16:02, `mudanza.sh ensayo borrar`: las unidades del ensayo, paradas y quitadas, y en el VPS solo quedan las bases `postgres` y `buoh`.
- El propietario borró en Cloudflare las reglas `ensayo-wal` y `ensayo-carpetas` de `buoh-ensayo`, lo vació, lo borró y borró el token `ensayo`. A las 16:15, el agente borró su credencial del VPS (`r2-ensayo-id.cred` y `r2-ensayo-secreto.cred`).
- La credencial dueña de Render (`render-dueno.cred`) sigue en el VPS para la mudanza y el cerrojo, hasta el día 8 (runbook, «El día 8»).

## Lo que queda

- Antes de la mudanza: por qué Deriv cerró con el código 1008 las vueltas de las cotizaciones del ensayo, leyendo también las de Render del 2026-12-12 («El minuto de la ventana»): lo explica la [evidencia de la mudanza](evidencia-de-la-mudanza.md), «Los cierres 1008 de las cotizaciones».
- La memoria anónima de una compilación del actualizador («La memoria»). (Precisión del PR del arreglo urgente de la publicación detenida: medida el 2026-12-28 con la primera compilación de uno en uno; [evidencia de la mudanza](evidencia-de-la-mudanza.md), «Las lecturas del agente».)
- El traspaso real, que mide la mudanza («La ventana»): unos 14 s ([evidencia de la mudanza](evidencia-de-la-mudanza.md), «La ventana»).
