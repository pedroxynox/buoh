# ADR-0028: Producción en un VPS de OVHcloud

- **Estado:** Aceptada
- **Fecha:** 2026-12-09
- **Ámbito:** el alojamiento de producción desde la mudanza, que empieza el 2026-12-09 (§1): la captura (`buoh-ingesta`), `buoh-operaciones`, la API con la web (`buoh-api`), PostgreSQL (`buoh-postgres`) y, si ya existe, el motor `shadow` de F2.9 ([ADR-0026](0026-motor-de-senales-shadow.md)). Desde el día de la mudanza (§12), sustituye lo que depende de Render en [ADR-0006](0006-alojamiento-en-render.md), en [ADR-0016](0016-alojamiento-del-sistema-de-datos.md) §1 y §2, en [ADR-0018](0018-sistema-de-datos-en-produccion.md) §1 a §3, §5, §7 («Copias de Render» y «Si Deriv termina la relación»), §9 y §11 a §14, en [ADR-0019](0019-api-cuentas-y-auditoria.md) §3 (la orden `cuenta`) y §10, y en [ADR-0026](0026-motor-de-senales-shadow.md) (su servicio); lo demás de esas secciones sigue. Revisa [ADR-0013](0013-publicacion-del-sitio-en-render.md), cuyo sitio sigue en Render, y [ADR-0023](0023-motor-de-investigacion.md), cuyo VPS no cambia. Hasta la mudanza, todo sigue como dicen esas ADR.
- **Decisores:** Propietario de buoh (mudar producción de Render a un VPS de OVHcloud con acceso del agente, el momento, el VPS-2 pagado mes a mes, el agente como administrador completo, su llave permanente, las copias continuas, Healthchecks.io, la dirección sin dominio y los 7 días para volver atrás, decididos el 2026-12-08 y el 2026-12-09), a propuesta de la dirección técnica (lo demás).

## Resumen para el propietario

- **Qué decide.** Al terminar la Fase 2, la captura, las operaciones, la web con su API, la base de datos y, si ya existe, el bot *shadow* pasan de Render a un VPS-2 de OVHcloud, pagado mes a mes y separado del VPS del motor. R2 y el sitio oficial no se mueven. Antes de eso, solo si la medición de memoria de F2.8 lo obliga. (Desde el 2026-12-09, por tu decisión de ese día, la mudanza empieza ya: §1.)
- **Costo.** Unos 38 USD al mes en lugar de unos 60, y una sola vez unos 13 USD como mucho: el VPS durante el ensayo y Render 7 días más. (Desde el 2026-12-09, el VPS se paga desde que lo compras, unos 10,50 USD al mes con sus copias, además de Render hasta el día 8: §1.)
- **Sin perder datos.** Primero se hace un ensayo completo. El día de la mudanza, la captura solo para durante el traspaso, que debe durar menos de 60 segundos y queda registrado como en cada despliegue. No se pierde ninguna vuelta de los lotes, y un cerrojo impide que Render y el VPS escriban a la vez.
- **Sin perder llaves ni conexiones.** Tu contraseña y tu código siguen sirviendo, y el motor conserva su credencial. Guardas fuera del VPS una copia de las tres claves de la API y de la clave de las copias.
- **Copias y avisos.** La copia de la base es continua y cifrada, en un cajón de R2 que ni su llave ni el administrador del VPS pueden borrar antes de 7 días: como mucho se pierden unos minutos. Healthchecks.io te escribe si falla la web, la captura, las operaciones o las copias, y cada vez que el agente entra.
- **Riesgo.** Tú y el agente son administradores, cada uno con su llave, y la base deja de estar abierta a internet. Si la llave del agente se filtra, quien la tenga controla toda la producción: los datos, la web y las llaves de R2. No hay llaves de Deriv ni dinero. Si alguien ajeno entró, el VPS se reconstruye desde las copias.
- **Tu parte.** Comprar el VPS y crear la cuenta de Healthchecks.io, los dos cajones de R2 (el de las copias y el del ensayo), las llaves de R2 y la llave del agente. Copiar las claves de Render al VPS y pulsar «Suspend» en Render el día de la mudanza. Lo demás lo hace el agente contigo.
- **Qué apruebas al fusionarla.** Todo lo de arriba, las propuestas de la dirección técnica de cada sección y el orden de sus PR (§15), que empezaban al terminar la Fase 2 y, desde el 2026-12-09, empiezan ya (§1).

## Contexto

**Lo que corre en Render** (`render-datos.yaml`): `buoh-postgres` (PostgreSQL 18, 0,1 CPU, 256 MB y 5 GB de disco, abierta a internet por decisión del propietario del 2026-10-31, ADR-0018 §9), `buoh-ingesta` (R_100 y el oro, 512 MB), `buoh-operaciones` (cron cada 5 minutos) y `buoh-api` (512 MB). Le cuestan al proyecto unos 25 USD al mes: unos 7,50 la base con su disco y 7 la captura (ADR-0018 §14 y [ADR-0021](0021-mercados-reales-y-fuentes-de-investigacion.md) §6), 7 la API (ADR-0019 §10), 1,32 las operaciones en noviembre ([decisiones vigentes](../../gobierno/decisiones-vigentes.md), «Cómputo de `buoh-operaciones` por encima del mínimo») y unos 2,45 de tráfico de salida (ADR-0018 §7 y ADR-0021 §6). El motor `shadow` de F2.9 sumaría su worker de 7 USD ([ADR-0026](0026-motor-de-senales-shadow.md)). El total aprobado para la Fase 2 es de unos 59,60 USD al mes, con el worker de 7 USD del motor `shadow` ([plan de Fase 2](../../plan/fase-2-laboratorio-y-bot-shadow.md) §11). La memoria medida que importa aquí es la de la captura, 135,6 MiB con los dos símbolos ([evidencia de memoria de F2.5b](../../operacion/evidencia-memoria-f2-5b.md)), la de las operaciones, hasta unos 300 MB ([decisiones vigentes](../../gobierno/decisiones-vigentes.md), «Memoria medida de `buoh-operaciones`»), y la de la API, hasta 248,3 MiB más los 180 MiB del hijo de la réplica (`PROJECT_STATUS.md`, «Quedan abiertos de las entregas hechas»).

**Decisiones del propietario.** Sus palabras están en las [decisiones vigentes](../../gobierno/decisiones-vigentes.md), «Producción en un VPS de OVHcloud»:

- 2026-12-08: migrar si el agente tiene acceso al VPS de producción.
- 2026-12-09: el agente le preguntó, de una vez y con opciones y recomendación, todo lo que esta ADR necesitaba. Le recordó también el riesgo de una llave guardada como secreto de Kiro, por el incidente del 2026-11-01 (`.kiro/steering/entorno-sandbox-kiro.md`, «Secretos en el sandbox»). Sus respuestas:
  - **Cuándo.** Después de la Fase 2, y antes solo si la medición de F2.8 lo obliga. El agente recomendaba hacerlo entre F2.6b y F2.8.
  - **VPS.** El VPS-2, pagado mes a mes. El sistema operativo lo elige el agente.
  - **Acceso.** El agente es administrador completo, junto con el propietario, «si es necesario». El agente recomendaba un acceso con una lista cerrada de acciones.
  - **Lo demás.** La llave del agente es permanente, las copias son continuas, la vigilancia es Healthchecks.io, la dirección no lleva dominio por ahora y Render queda 7 días listo para volver atrás.
  - **Su condición.** Ningún dato, ninguna llave y ninguna conexión se pierden.

**Proveedores, comprobado el 2026-12-09:**

- **OVHcloud, gama VPS 2027.** Precios «desde», con compromiso de 12 meses:

  | Modelo | vCores | Memoria | Disco NVMe | Precio |
  |---|---|---|---|---|
  | VPS-2 | 4 | 8 GB | 75 GB | 8,50 USD |
  | VPS-3 | 6 | 12 GB | 100 GB | 12,32 USD |
  | VPS-4 | 8 | 24 GB | 200 GB | 23,37 USD |

  - Pagado mes a mes, el VPS-2 cuesta unos 10 USD (ADR-0023 §12).
  - Incluye una copia diaria del disco, en el mismo datacenter, de la que se restaura la del día anterior: volver hasta 7 días atrás es la opción Premium, desde 1,40 USD al mes. Incluye también la protección contra DDoS y tráfico ilimitado.
  - Se pasa a un modelo superior con un clic, en el mismo datacenter y si hay recursos. Para pasar a uno inferior hay que contratar otro VPS y mudarse.
- **Let's Encrypt.** Desde el 2026-01-15 emite certificados para una dirección IP, solo con su perfil `shortlived`, que vale 160 horas.
- **Render.** Su replicación lógica, que permitiría copiar la base mientras sigue escribiéndose, pide un workspace Pro, 10 GB de disco y que la active su soporte.
- **Healthchecks.io.** Es gratuito para uso personal, con 20 vigilancias, y avisa por correo cuando una vigilancia deja de recibir su señal a tiempo o recibe una de fallo.
- **Ubuntu 26.04 LTS.** Trae PostgreSQL 18 en su archivo, la misma versión mayor que `buoh-postgres`.

**En el código, el 2026-12-09:**

- **Dirección del cliente.** `clientAddress` (`apps/api/src/routes.ts`) toma la dirección del cliente de `CF-Connecting-IP`, la cabecera que pone Cloudflare delante de Render. Con esa dirección funcionan los límites del inicio de sesión y la lista `BUOH_API_MOTOR_IPS` de la credencial del motor.
- **El commit en ejecución.** `buoh-operaciones` lo lee de `RENDER_GIT_COMMIT`.
- **Dónde escucha la API.** En `production`, en `0.0.0.0` (ADR-0019 §10).
- **Orígenes.** El origen de la API (`BUOH_API_ORIGIN`) y el del cliente del motor (`check_origin`, `research/python/buoh_research/api_client.py`) aceptan una IPv4 literal.
- **Un solo escritor.** En cada log, `buoh_ingesta` solo puede leer e insertar (ADR-0018 §8). El bloqueo de la fuente es un *advisory lock* de PostgreSQL, que solo vale dentro de una base. Un dataset es un rango contiguo de segmentos de un solo log ([ADR-0020](0020-datasets-vivos.md)), así que dos logs que capturan a la vez los mismos ticks no están previstos.
- **Los lotes.** Las cotizaciones se piden en vueltas de media hora, y lo que queda pendiente al cambiar de vuelta no se pide nunca. Los horarios y las velas se piden una vez al día ([runbook de ingesta](../../operacion/runbook-ingesta-de-datos.md), «Los lotes»).

## Decisión

### 1. Cuándo

- **Al terminar la Fase 2.** Los PR de §15 empiezan cuando F2.11 está hecho, como primer incremento del plan que sigue a la Fase 2. Ese plan los autoriza, con su directorio `infra/vps-produccion/` ([AGENTS.md](../../../AGENTS.md), «Desarrollo por fases»). Hasta entonces, la Fase 2 sigue en Render con su presupuesto (plan §11). Si llega F2.9, su worker se compra en Render y se muda con lo demás.
- **Antes, solo si la medición lo obliga.** Antes de que la réplica corra en `buoh-api` (F2.8), se vuelve a medir la memoria de la API (`PROJECT_STATUS.md`, «Quedan abiertos de las entregas hechas»). Si con la réplica no cabe en el Starter, el agente le presenta al propietario dos opciones con sus números: mudarse antes, como prefirió el 2026-12-09, o el plan Standard de Render, que tenía previsto el 2026-11-05 (decisiones vigentes, «Ventana máxima del gráfico»). Si elige mudarse, los PR de §15 se adelantan, y el primero cambia el plan de Fase 2 (§6 y §9) para autorizarlos.

(Precisión del PR que adelanta la mudanza.) El 2026-12-09, el propietario adelantó la mudanza: los PR de §15 empiezan ya, en su orden, antes de los del panel del motor ([ADR-0027](0027-panel-del-motor.md)), sin esperar a F2.11 ni a la medición de antes de F2.8 ([decisiones vigentes](../../gobierno/decisiones-vigentes.md), «Mudanza adelantada»). El 2026-12-10 adelantó también el panel: sus PR van antes de los PR 4 a 6 de §15 (decisiones vigentes, «Panel antes del final de la mudanza»), salvo, en la lectura del agente, el 4b de ADR-0027, la medición del costo, que va cuando la página lleva una semana en uso («El PR 4 del panel en dos»), y, como aceptó el propietario el 2026-12-11, sus PR 5a y 5b, la vista de las 5 finalistas («Las 5 finalistas en el Laboratorio»). Los autoriza el plan de Fase 2 (§6 y §9), no el plan que sigue, y el directorio `infra/vps-produccion/` se crea con el PR 1. Lo demás de esta ADR sigue igual. El VPS se cobra desde que el propietario lo compra, con los pasos del runbook del PR 1, y Render, hasta el día 8 (§13). Los unos 13 USD de §14 contaban solo dos semanas de VPS: desde la compra hasta el día 8 se pagan a la vez Render y los unos 10,50 USD al mes del VPS y sus copias, unos 70 USD al mes en lugar de unos 59,60, y el propietario aprobó ese día pagar el VPS y lo que quede de Render (plan de Fase 2, §11). Si F2.9 llega después de la mudanza, el motor `shadow` corre en el VPS desde el principio, con su unidad (§3), y su worker no se compra en Render. Con la mudanza, la medición de memoria de antes de F2.8 sigue: la unidad de `buoh-api` tiene `MemoryMax` de 512 MB, como el Starter, y el techo de `F2-API-001` sigue en 435 MB (§4).

### 2. El VPS

- **Plan.** El VPS-2 de OVHcloud, pagado mes a mes, con 4 vCores, 8 GB de memoria y 75 GB de disco. buoh usa como mucho la mitad: unos 4 GB, con la reserva de PostgreSQL y el motor `shadow` (estimación sobre lo medido, «Contexto»). Si una medición pide más, se pasa al VPS-3 en el panel, con el visto bueno del propietario por los 4,50 USD más al mes. Al compromiso de 12 meses se pasa con otra decisión suya, después de un mes estable.
- **Lugar.** El VPS va en Beauharnois (Canadá): de los datacenters que vende el sitio de OVHcloud para Latinoamérica, es el más cercano a R2 en el este de Norteamérica (ADR-0023 §8). Si no hay existencias, va en Gravelines (Francia). Va en un datacenter, no en una *Local Zone*.
- **Separado del motor.** Es otro VPS que el de ADR-0023, que sigue siendo solo del propietario. Así se cumple la separación de planos del plan de Fase 2 (§4, punto 5): la investigación no puede tocar la captura ni la API, y un fallo de un VPS no para el otro.
- **Sistema.** Ubuntu 26.04 LTS, con soporte hasta abril de 2031, el mismo que el VPS del motor. Su archivo trae PostgreSQL 18. La hora la sincroniza el servicio de hora de Ubuntu, y la vigilancia avisa si deja de estar sincronizada, porque cada evento guarda su hora de recepción en UTC.
- **Cuenta de OVHcloud.** Es la del VPS del motor, con su verificación en dos pasos. Puede reinstalar el VPS y abrir su consola, así que es también la última llave de producción. (Precisión del PR que registra el paso 8 del runbook: el VPS de producción quedó en la cuenta de OVHcloud de Canadá del propietario, y el del motor sigue en su cuenta de Europa, porque OVHcloud no deja mover servicios entre esas cuentas. Las dos llevan la verificación en dos pasos; decisiones vigentes, «Dos cuentas de OVHcloud».)

### 3. Qué se muda y qué no

| Pieza | Hoy | Después |
|---|---|---|
| `buoh-postgres` | Render Postgres | PostgreSQL 18 en el VPS (§5) |
| `buoh-ingesta` | worker de Render | unidad de systemd `buoh-ingesta@` (§4) |
| `buoh-operaciones` | cron job de Render | `buoh-operaciones.timer`, cada 5 minutos |
| `buoh-api` y la web | servicio web de Render | `buoh-api` detrás de Caddy (§6) |
| motor `shadow` (F2.9), si existe: `buoh-senales`, con su esquema `buoh_senales` y su bloqueo `buoh:senales` (ADR-0026) | worker de Render | su propia unidad, con dos instancias que se turnan como `ingest` |
| objetos de R2 y sus buckets | Cloudflare | sin cambios, con tokens nuevos (§8) |
| sitio oficial | sitio estático gratuito de Render | sin cambios (ADR-0013) |
| VPS del motor de investigación | OVHcloud | sin cambios, salvo el origen de la API (§12) |

La cuenta de Render se queda solo con el sitio y con `render.yaml`. `render-datos.yaml` y su prueba salen del repositorio con el PR del día 8 (§13).

### 4. Los servicios

- **Unidades.** Cada proceso tiene su usuario sin inicio de sesión y su unidad de systemd, con las protecciones del VPS del motor (ADR-0023 §8): `NoNewPrivileges`, `ProtectSystem=strict`, `PrivateTmp` y las demás que no rompan el proceso, cada una con su prueba en `comprobar-unidades`.
- **Memoria.** Cada unidad tiene un `MemoryMax` igual a la memoria de su plan de Render, 512 MB, así que los techos de `F2-DEPLOY-001`, `F2-API-001` y ADR-0019 §12 no cambian. Subirlos es un PR con su medición. La memoria máxima de cada unidad la lee el agente en su cgroup (`memory.peak`), en lugar de pedirle al propietario las capturas de Render (plan §4, punto 10; ADR-0018 §13).
- **Arranque.** Node 24.22.0 lo instala pnpm 12.14.0 con su hash, como en el VPS del motor. Los comandos son los de `render-datos.yaml`, con `WORKER_NODE_FLAGS` (ADR-0018 §3) y `API_NODE_FLAGS` (ADR-0019 §10). `TimeoutStopSec=60` da a la parada el mismo minuto que `maxShutdownDelaySeconds` en Render.
- **Despliegue de `ingest` sin corte.** `buoh-ingesta@` es una plantilla con dos instancias que se turnan. Para desplegar, la instancia nueva arranca y espera el bloqueo de la fuente, y después la vieja recibe `SIGTERM`, como hace Render (ADR-0018 §5). (Precisión del PR 2.) Las instancias son `1` y `2`, y para el arranque del VPS solo se activa la `1`, así que tras un reinicio corre esa, sea cual sea la última. La vieja recibe `SIGTERM` cuando la nueva lleva 30 segundos en marcha sin reiniciarse; si no lo consigue, el actualizador para la nueva, y la vieja sigue con su versión. Render, en cambio, esperaba 60 segundos.
- **Despliegue de la API.** La API se reinicia: unos segundos sin web, en los que Caddy responde 502. Un trabajo de la réplica que se corta se repite (ADR-0019 §12).
- **Las operaciones.** `buoh-operaciones.timer` corre una ejecución a la vez. A diferencia del cron de Render, que hace esperar la siguiente, si una ejecución se alarga, systemd no arranca la que tocaba y corre la del turno siguiente. Los pasos ya toleran una ejecución que falta, como en una ejecución que Render retrasa o salta (ADR-0018 §11). El commit en ejecución llega en `BUOH_GIT_COMMIT`, que lee el código además de `RENDER_GIT_COMMIT`.
- **Registros.** Los guarda journald, con al menos los 7 días que guardaba Render. Siguen saneados como hoy.

### 5. PostgreSQL

- **Versión.** PostgreSQL 18 del archivo de Ubuntu, la misma versión mayor que `buoh-postgres`, para copiar con `pg_dump` y `pg_restore` sin conversiones.
- **Cerrado a internet.** Escucha solo en `localhost`, y el cortafuegos no deja entrar a su puerto. El propietario la abrió el 2026-10-31 «para que trabaje libremente» el agente (ADR-0018 §9). Con SSH (§7), el agente trabaja igual sin que la base esté en internet, así que deja de estarlo. Así desaparece también el riesgo de una contraseña filtrada, como la de `buoh_agente` el 2026-11-01.
- **Cifrado.** Las conexiones locales usan TLS con el certificado que genera el paquete de Ubuntu y `sslmode=require`. El código no cambia: en `production`, `require` sigue siendo obligatorio (ADR-0018 §9).
- **Roles.** Son los mismos que hoy (ADR-0018 §8 y ADR-0019 §7), con contraseñas nuevas (§8). `buoh` es la credencial dueña, como la de Render, sin ser superusuario. El superusuario `postgres` solo entra por el socket local, como `root`.
- **Límites.** Lo que el código ya fija sigue igual. Se suman un `temp_file_limit`, que en Render no tiene límite (runbook de ingesta, «Acceso del agente»), y una reserva de memoria (`shared_buffers` y las demás) que fija el PR 1 con su medición, dentro de unos 2 GB. (Precisión del PR 1.) El PR 1 la fija sin medición, porque todavía no hay VPS ni base copiada: `shared_buffers` de 512 MB, `effective_cache_size` de 2 GB, `work_mem` de 8 MB, `maintenance_work_mem` de 128 MB, 50 conexiones y `temp_file_limit` de 4 GB (`infra/vps-produccion/sistema/postgresql.conf`). El ensayo la mide con la base copiada, y su PR la ajusta si hace falta. (Precisión del PR 4.) El ensayo la midió con la base copiada, y no cambia ([evidencia del ensayo](../../operacion/evidencia-ensayo-de-la-mudanza.md), «La memoria»).

### 6. HTTPS y la dirección

- **Caddy.** Delante de la API está Caddy, que pide a Let's Encrypt un certificado de la IP del VPS, con el perfil `shortlived`, y lo renueva solo, sin dominio, como decidió el propietario. El PR 1 fija su versión, de su repositorio de paquetes firmado, y la comprueba en el ensayo.
- **Puertos.** El cortafuegos (`ufw`) solo deja entrar el 22 (SSH), el 80 (la validación y la redirección a HTTPS) y el 443. Hoy la API escucha en `0.0.0.0` en `production` (ADR-0019 §10), así que el PR 1 suma una variable que la pone en `127.0.0.1`, con su prueba. Así su puerto no se alcanza desde fuera aunque falle el cortafuegos. (Precisión del PR 1.) La variable es `BUOH_API_HOST`, que solo admite `127.0.0.1`.
- **Dirección.** `BUOH_API_ORIGIN` pasa a ser `https://<IPv4 del VPS>`. Un VPS nuevo tendría otra IP, y cambiarla es el mismo cambio que el de un dominio. Cambiar el origen cierra las sesiones abiertas una vez, pero la contraseña y el código siguen valiendo (ADR-0019 §10).
- **Dominio.** Cuando el propietario compre uno, el cambio es un PR con el nuevo `BUOH_API_ORIGIN`, la configuración de Caddy y el origen del motor (§12).
- **La dirección del cliente.** Caddy sustituye en cada petición la cabecera `CF-Connecting-IP` por la dirección de la conexión. Así `clientAddress` sigue sin cambios y nadie puede elegir su dirección con esa cabecera: sin esto, cualquiera podría hacerse pasar por la IP del motor o saltarse los límites del inicio de sesión. El PR 1 lo prueba con una petición que trae la cabecera falsificada.
- **Cabeceras de seguridad.** Siguen las de la API (ADR-0019 §9). La protección contra DDoS es la que incluye OVHcloud.

### 7. El acceso: el propietario y el agente

- **SSH.** Solo con llaves Ed25519, sin contraseñas ni `root` por SSH, y solo para dos usuarios: el del propietario y `agente`. El puerto 22 queda abierto a internet, porque la IP de salida del sandbox de Kiro no es fija (ADR-0018, «Contexto»). Lo protegen las llaves y las penalizaciones por origen de OpenSSH (`PerSourcePenalties`), que frenan los intentos repetidos y que el PR 1 comprueba.
- **Los dos son administradores.** El propietario entra con la llave con frase de paso que ya usa en el VPS del motor. `agente` está en `sudo` sin contraseña, porque el agente no puede escribirla, así que su llave equivale a `root`. Es lo que decidió el propietario el 2026-12-09. El agente lee su «si es necesario» con la regla del 2026-10-31, el mínimo que cada tarea necesita (decisiones vigentes, «Acceso del agente a producción»): mira sin `sudo` (los registros, la memoria, el disco y la salud) y usa `sudo` solo cuando la tarea lo pide, por ejemplo la mudanza, un incidente o una actualización.
- **La orden `cuenta`.** El propietario la ejecuta por SSH en el VPS, con su usuario y el entorno de `buoh-api`, en lugar de en la consola de Render (ADR-0019 §3). El agente no la ejecuta ni lee su salida, y sigue sin recibir ningún enlace. (Precisión del PR 3.) La ejecuta con `sudo /usr/local/lib/buoh-produccion/cuenta.sh`, que la corre como `buoh-api`, con las variables y las credenciales de su unidad y con su terminal: el enlace no queda en el diario. La raíz de la recuperación pasa de la cuenta de Render a la cuenta de OVHcloud y a las llaves SSH del propietario y del agente, que equivale a `root`, junto con la cuenta de GitHub, que decide qué se despliega (§11).
- **La llave del agente.** La crea el propietario en su PC, sin frase de paso, y pone la parte pública en el VPS con el script de preparación. La privada la guarda en Kiro (*Settings → Sandbox → Secrets*) y después borra el archivo de su PC.
  - **Los secretos.** Son `BUOH_AGENTE_VPS_LLAVE`, la llave privada; `BUOH_AGENTE_VPS_HOST`, la IP; y `BUOH_AGENTE_VPS_HUELLA`, la línea de la llave del servidor, para que SSH verifique que habla con el VPS de verdad.
  - **Cómo la usa el agente.** La carga en `ssh-agent` desde la variable, por la entrada estándar (`ssh-add -t <plazo> -`) y sin pasarla como argumento ni escribirla en un archivo, porque Kiro muestra al propietario lo que hay en `/projects/sandbox/`. Abre una sola conexión por tarea. Sigue las reglas de «Secretos en el sandbox» del steering.
- **Cada entrada del agente avisa.** Al abrir una sesión de `agente`, PAM manda la señal de fallo a la vigilancia «entrada del agente» (§10), y el propietario recibe un correo. Cuando ya no queda ninguna sesión, un temporizador la vuelve a poner bien, y llega otro correo. Alguien con la llave podría desactivar el aviso después de entrar, pero el primer correo ya habrá salido. (Precisión del PR 1.) PAM la manda con `pam_exec` como `required`: si la señal no sale, por ejemplo porque Healthchecks.io no responde, la sesión del agente no se abre, y la del propietario no cambia. Healthchecks.io solo escribe cuando una vigilancia cambia de estado, así que cada entrada manda antes una señal de bien: si la vigilancia ya estaba en fallo, por otra sesión del agente abierta o por una salida de hace menos de 5 minutos, llegan un correo de *up* y enseguida el de *down*; si estaba bien, solo el de *down*.
- **Cambio de la llave.** Se cambia al cambiar de cuenta de Kiro, si aparece en un registro y cada 90 días, con los pasos del runbook: crear otra llave, ponerla, comprobar que entra y quitar la anterior.
- **Revocar la llave.** El propietario borra su línea de `authorized_keys` del usuario `agente`, con su llave o con la consola de OVHcloud, y borra los tres secretos en Kiro. Son unos 5 minutos.
- **Si alguien ajeno entró.** Lo muestran un correo de entrada que no corresponde a una tarea, o el registro de entradas. Como la llave es de `root`, quitarla no basta. El VPS se da por comprometido y se reconstruye, en unas horas y con el agente: se reinstala, se vuelve a preparar con el script, se restaura la base desde las copias a un momento anterior a la entrada ajena (§9) y se cambian todas las credenciales. Si se cambian `BUOH_API_PASSWORD_PEPPER` y `BUOH_API_TOTP_KEY`, el propietario vuelve a dar de alta su credencial con `restablecer`, y si se cambia `BUOH_API_TOKEN_KEY`, se crea otra credencial del motor (ADR-0019 §10).
- **Lo que alcanza la llave.** Toda la producción: los datos, la web y su cuenta, y las llaves de R2. No hay llaves de Deriv, de brókers ni de dinero, porque nada ejecuta órdenes (ADR-0002). El VPS del motor no se alcanza desde aquí. El bloqueo de `buoh-captura` (ADR-0018 §10) y el de `buoh-copias` (§9) impiden borrar lo capturado y las copias, también con `root`.
- **El agente no cambia código a mano.** El código llega solo por PR fusionados por el propietario (§11). Un arreglo a mano en un incidente se registra en un PR el mismo día.

### 8. Las llaves y las credenciales

| Credencial | En el VPS |
|---|---|
| `BUOH_API_PASSWORD_PEPPER`, `BUOH_API_TOTP_KEY` y `BUOH_API_TOKEN_KEY` | se copian de Render: sin ellas, la credencial del propietario y la del motor dejan de servir |
| `BUOH_API_MOTOR_IPS` | se copia de Render |
| contraseñas de los roles de PostgreSQL | nuevas, que genera el script |
| tokens de R2: `ingesta`, `operaciones`, `salud`, `lotes`, `api`, `api-investigacion` y, si existe, `senales` | nuevos, con los mismos permisos y buckets (ADR-0018 §10, ADR-0021, ADR-0023 §7 y ADR-0026) |
| token `copias` | nuevo, Object Read & Write, solo para `buoh-copias` (§9) |
| clave de cifrado de las copias | nueva, que genera el script |
| las señales de Healthchecks.io | nuevas (§10) |
| la credencial dueña de Render | temporal, solo para copiar la base (§12); se borra el día 8 |
| token `ensayo` | temporal, Object Read & Write solo sobre `buoh-ensayo`; se borra con el bucket al terminar el ensayo (§12) |

- **Cómo llegan.** El script de preparación (PR 1) pide cada secreto en la terminal del propietario, sin mostrarlo ni pasarlo como argumento, y lo guarda cifrado con `systemd-creds`, como en el VPS del motor (ADR-0023 §8). Los valores de Render los copia el propietario de la página **Environment** de cada servicio. Nunca pasan por el chat ni por Git.
- **Copia fuera del VPS.** Las tres claves de la API y la clave de las copias no se pueden volver a generar sin perder algo: la credencial del propietario, la del motor o las copias. Por eso el propietario guarda una copia fuera del VPS, en el mismo lugar que la frase de paso de su llave SSH.
- **El día 8** (§13), el propietario borra en Cloudflare los tokens de Render y el token `agente`, y en Kiro los secretos `BUOH_AGENTE_POSTGRES_*` y `BUOH_AGENTE_S3_*`, que ya no sirven con la base cerrada y el agente en el VPS. `BUOH_AGENTE_INVESTIGACION_*` no cambia. Con la base de Render borrada, ninguna de sus contraseñas vale, tampoco la de `buoh_agente` (`PROJECT_STATUS.md`, «Decisiones pendientes»).

### 9. Las copias de PostgreSQL

- **Herramienta.** pgBackRest, del archivo de Ubuntu, guarda las copias en un bucket nuevo de R2, `buoh-copias`, con la indicación `enam`, cifradas con AES-256 y su clave (§8).
- **Copia continua.** Guarda el WAL de forma continua, con `archive_timeout` de 60 s. Si se pierde el VPS, se pierde como mucho unos minutos de la base, lo que decidió el propietario. Lo capturado en R2 no se pierde.
- **Calendario.** Una copia completa cada semana y una diferencial cada día. Se conservan dos completas, así que se puede volver a cualquier momento de los últimos 7 días, los que aprobó el propietario. Por cómo se borran las completas, a veces se guardan hasta 14, sin otro costo: es una precisión de la dirección técnica, que el propietario aprueba al fusionar.
- **Lo de Deriv en las copias.** Un log borrado por la retención sigue en las copias hasta 14 días más. Así, producción guarda datos de Deriv como mucho unos 52 días, en lugar de los unos 41 de ADR-0018 §7, con las copias de Render. La sección «Borrar» del runbook suma quitar la regla de `buoh-copias`, vaciarlo y borrar el VPS con su copia de OVHcloud (PR 3).
- **Nadie las borra antes de tiempo.** `buoh-copias` lleva una regla de bloqueo de 7 días sobre los prefijos que pgBackRest escribe una sola vez: el WAL y los archivos de cada copia, no sus índices, que reescribe. Así ni el token `copias` ni `root` pueden borrar una copia más nueva. Solo el propietario puede quitar la regla, en el panel de Cloudflare. pgBackRest solo borra lo que tiene más de 7 días: al terminar la tercera copia completa, la primera y lo que va hasta la segunda. Los prefijos los fija el PR 1 con la comprobación de abajo. Si pgBackRest no funciona con la regla, el agente se lo presenta al propietario antes de seguir, porque sin ella un `root` comprometido podría borrar las copias. (Precisión del PR 1.) Con `repo1-path=/pgbackrest`, los prefijos son `pgbackrest/archive/buoh/1`, el WAL de cada versión de PostgreSQL, y `pgbackrest/backup/buoh/2`, la carpeta de cada copia, cuyo nombre empieza por el año; quedan fuera `archive.info`, `backup.info` y `backup.history/`, que pgBackRest reescribe. Dentro de la carpeta de una copia, pgBackRest solo escribe una vez cada archivo con `resume=n`: con la reanudación, reescribe la copia del manifiesto mientras copia (código de pgBackRest 2.58, la versión de Ubuntu 26.04). Lo comprueba `comprobar-copias.sh` contra `buoh-ensayo`. Un límite: si una copia se corta, la siguiente intenta borrar su carpeta a medias, que la regla protege, y falla hasta que vence a los 7 días; el WAL se sigue guardando, así que se puede volver a cualquier momento desde la copia anterior. Lo avisa la vigilancia «copias», y el agente le presenta al propietario esperar o quitar la regla un momento. El WAL continuo y las copias diarias los enciende `copias.sh copias activar` en la mudanza, después de crear la stanza. La copia completa del domingo que no llega a correr, por ejemplo con el VPS apagado, no se recupera: la siguiente llegaría antes de 7 días, y su limpieza querría borrar WAL que la regla todavía protege.
- **Prueba.** Las restauraciones completas se hacen en una base aparte del mismo VPS, comparada tabla por tabla, y el agente registra su resultado. La primera es la del ensayo, desde `buoh-ensayo` (§12). La segunda se hace desde `buoh-copias` entre la mudanza y el día 8 (§13). Después, una cada mes.
- **La copia de OVHcloud.** Sigue la copia diaria del disco que incluye el VPS, la del día anterior, como segunda línea. Una copia del disco con la base en marcha no basta para restaurarla.
- **Costo.** Con la base de hoy, unos pocos GB en R2 y unas decenas de miles de escrituras al mes, que caben en los millones de clase A que ya se pagan: menos de 0,50 USD al mes (estimación).
- **El bucket y el token** los crea el propietario con los pasos del runbook. Antes de usarlos, un script comprueba contra `buoh-ensayo` que pgBackRest funciona con R2 y con su regla de bloqueo, como se hizo para la captura con `buoh-prueba` (ADR-0016 §4 y ADR-0018 §10).

### 10. La vigilancia

Healthchecks.io, con una cuenta del propietario con verificación en dos pasos, le manda un correo cuando una vigilancia no recibe su señal a tiempo o recibe una de fallo. Solo recibe esas señales, sin datos ni llaves de buoh. Sus direcciones se guardan como las demás credenciales (§8):

| Vigilancia | La manda | Falla si |
|---|---|---|
| operaciones | el final de cada ejecución de `buoh-operaciones` | una ejecución falla o no llega en 15 minutos |
| salud | el paso de la salud, con el resultado de `data:health` de R_100 y del oro | un símbolo con el mercado abierto no da `healthy` |
| web | un temporizador que pide `/api/salud` a la dirección pública cada 5 minutos | no responde, o el certificado no vale |
| copias | pgBackRest, después de cada copia y de cada WAL guardado | una copia o el WAL fallan, o no llegan en 30 minutos |
| sistema | un temporizador cada hora | el disco pasa del 70 %, la hora no está sincronizada, hay un reinicio pendiente o, hasta el día 8, el cerrojo no retiene sus bloqueos (§12) |
| actualizador | cada vuelta del actualizador (§11) | un commit no pasa sus comprobaciones, o no hay vuelta en una hora |
| entrada del agente | PAM, al entrar `agente` (§7) | cada entrada |

Si el VPS se apaga, dejan de llegar todas las señales, y llegan los correos. (Precisión del PR 1.) Un símbolo tiene el mercado cerrado si el último aviso `market_closed` de su captura, de los últimos 7 días, espera todavía: hasta su `opens_at_utc` o el final de su `wait_ms`, lo que llegue después, y 10 minutos más para volver a conectar (`infra/vps-produccion/vigilar-operaciones.mjs`). La captura deja un solo aviso por espera, y la del fin de semana del oro dura unas 49 horas. Un reinicio pendiente avisa cuando lleva 7 días: antes lo hace el reinicio de los sábados (§11). «web», «operaciones», «salud» y «copias» empiezan a recibir señales en la mudanza, y «actualizador» llega con el PR 2. (Precisión del PR 2.) «actualizador» recibe la señal de fallo, con su código, en cada vuelta en que un commit no pasa sus comprobaciones o su versión no se arma o no se despliega. También la recibe si su estado no es el suyo. Si GitHub no responde, la vuelta no manda señal, y la vigilancia avisa si eso dura una hora. Los umbrales de espacio que piden revisar la retención siguen igual (ADR-0018 §7 y ADR-0021 §6). Lo que cambia de la retención son las copias (§9). (Precisión del PR 5.) Las señales de «operaciones» y «salud» las manda `buoh-vigilar-operaciones@.service`, con la instancia `exito` en `OnSuccess=` de `buoh-operaciones.service` y la `fallo` en `OnFailure=`: una sola unidad nombrada en los dos no recibe de systemd el resultado de la ejecución, y en la mudanza mandó un fallo en cada una ([evidencia de la mudanza](../../operacion/evidencia-de-la-mudanza.md), «Las vigilancias»).

### 11. Las actualizaciones

- **Del sistema.** `unattended-upgrades` instala cada noche las actualizaciones de seguridad de Ubuntu, salvo las de PostgreSQL y Caddy, que el agente aplica en una ventana. Cada reinicio para la captura un minuto o menos, igual que una parada programada, así que el reinicio automático se hace solo si hace falta, los sábados a las 04:00 UTC, con el oro cerrado. (Precisión del PR 1.) Lo hace `buoh-reiniciar.timer`, y no `unattended-upgrades`, que solo sabe de una hora y no de un día. El agente puede adelantar un reinicio urgente, y lo dice en un PR.
- **De buoh.** Lo hace un actualizador como el del motor (ADR-0023 §9). Cada 15 minutos mira `main` y solo sigue si cada commit nuevo es la fusión de un PR que fusionó el propietario y si CI terminó con éxito. Después instala con `--frozen-lockfile`, compila y despliega lo que cambió, como hacían `buildFilter` y `autoDeployTrigger: checksPass` en Render. Las migraciones las sigue aplicando `buoh-operaciones` en su primera ejecución (ADR-0018 §5).
- **Si un commit no pasa,** el VPS sigue con su versión, y lo avisa la vigilancia «actualizador» (§10).
- (Precisión del PR 2.) **Cómo lo hace.** Es `infra/vps-produccion/actualizador.py`, con la biblioteca estándar de Python, que es la única que tiene el VPS. Hace las comprobaciones del actualizador del motor (`research/python/buoh_research/updater.py`), copiadas, y exige además que entre las de CI estén `verify:pr` y `test:integration`. La primera vez, sin estado, solo comprueba el último commit. Corre como `buoh-actualizador`, sin credenciales de buoh, y solo puede arrancar y parar las dos instancias de `buoh-ingesta@` y reiniciar `buoh-api` (`polkit/50-buoh-produccion.rules`). Arma cada versión en `/var/lib/buoh-produccion/versiones/<commit>/` con el filtro de pnpm de los tres servicios de Render, y después cambia de una vez el enlace `actual`, del que arrancan las unidades. Solo despliega lo que está en marcha y cambió según su `buildFilter`. La API se reinicia y, si no sigue en marcha a los 30 segundos, vuelve a la versión anterior. Las operaciones no se reinician: su ejecución siguiente arranca desde `actual`. Guarda la versión actual, las dos anteriores, sin contar una que no se desplegó, y la de cada unidad en marcha: la de `actual` a la hora en que arrancó, porque guarda cuándo cambió `actual` a cada versión, y las dos si arrancó en los 2 segundos de un cambio; si no puede saberlo, no quita ninguna. Sin estado, parte de la versión de `actual` y de las versiones armadas enteras, que dejan su marca al terminar. Con un commit rechazado, el actualizador queda detenido. Lo destraba el agente, con el visto bueno del propietario, instalando un commit revisado. Una versión que no se arma o no se despliega no se reintenta hasta otro commit (runbook de producción en el VPS, «El actualizador»). Antes de la mudanza no hay nada en marcha, así que solo deja la versión lista. Lo que cambia en `infra/vps-produccion/` no lo despliega el actualizador: lo instala `preparar.sh`. Su unidad tiene `MemoryMax=2G`, fuera de los 512 MB de §4, que son de los servicios de Render: compila la API y la web, y su memoria máxima la mide el agente en el VPS (`memory.peak`) con la primera versión. (Precisión del PR 3.) La primera vuelta, el 2026-12-10 a las 12:56 UTC, terminó con `success` y un `memory.peak` de 2G, el mismo `MemoryMax`. Esa cifra suma la caché de archivos, que el sistema suelta cuando falta memoria, a la memoria anónima de la compilación. La memoria anónima (`anon` frente a `file` en `memory.stat`) se mide en el ensayo, en la misma conexión del agente, como decidió el propietario el 2026-12-11 (decisiones vigentes, «Memoria del actualizador»), y si se acerca a los 2G, un PR sube `MemoryMax` con esa medición. (Precisión del PR 4.) En el ensayo no entró ningún commit en `main`, así que el actualizador no compiló: la mide la primera compilación después, la de un commit que cambie lo que arma algún servicio (`SERVICES` en `infra/vps-produccion/actualizador.py`: el código de `apps/` y `packages/` que usan, sin sus pruebas, o `package.json`, `pnpm-lock.yaml` y los demás archivos de la raíz que lista), con un muestreo que el agente deja en el VPS hasta su próximo reinicio y que la sesión siguiente que entra vuelve a poner si falta ([evidencia del ensayo](../../operacion/evidencia-ensayo-de-la-mudanza.md), «La memoria»). Hasta entonces, una compilación que se quede sin memoria da `build_failed`: el VPS sigue con su versión, y avisa «actualizador». Las herramientas de la compilación, como el script de instalación de `esbuild`, corren con el usuario dueño de las versiones, con red y con los permisos de su regla de polkit: es el mismo riesgo que la compilación de Render, con solo el código de un commit que fusionó el propietario con CI en verde y las dependencias de `pnpm-lock.yaml`, comprobadas por su hash.

### 12. La mudanza

**Ensayo, en los días anteriores y sin tocar producción.** El VPS está preparado con todas sus credenciales. El agente:

1. copia la base de Render entera a una base de ensayo del VPS, con la credencial dueña, y mide cuánto tarda la copia de los logs activos en vivo;
2. compara cada tabla, por número de filas y por hash;
3. arranca los servicios contra esa base. Ningún proceso del ensayo tiene un token que escriba en `buoh-captura`. La captura, los lotes, la publicación y las copias escriben en `buoh-ensayo`, un bucket que el propietario crea con el PR 1, con una regla de bloqueo de un día para comprobar pgBackRest (§9), y que vacía y borra al terminar el ensayo, después de quitar la regla. Lo usan con su token `ensayo` (§8). Los demás reciben tokens de solo lectura. La captura del ensayo no sigue los logs activos copiados: antes de arrancarla, el PR 3 da al log preparado siguiente de cada secuencia una primera escritura del ensayo, por ejemplo un latido, para que sea el activo (ADR-0018 §6), y la captura escribe en él. La retención queda apagada, para que no pueda borrar un objeto de producción. El PR 3 fija qué hace cada paso en el ensayo;
4. hace una restauración completa desde `buoh-ensayo`;
5. mide cuánto tarda cada paso de la ventana.

Una evidencia registra el resultado. Desde el ensayo hasta el día 8, ningún PR trae una migración de PostgreSQL, para que las dos bases puedan volver a la otra.

**Copia previa.** Los logs cerrados de cada secuencia, en vivo y de lotes, ya no reciben escrituras salvo de `buoh-operaciones`. Se copian antes de la ventana y se vuelven a comparar en ella. Uno que ya no coincide se vuelve a copiar entero en la ventana, porque con las operaciones congeladas no cambia. Un log que Render borra por la retención antes de la ventana también se quita del VPS.

**La ventana.** Es un lunes, poco después del corte semanal (ADR-0018 §6), así que los logs activos solo tienen una o dos horas y se copian en segundos. El runbook fija el minuto con el ensayo, para que ninguna vuelta de las cotizaciones quede sin pedir. Tampoco puede haber una búsqueda del motor a punto de registrar su resumen. El orden:

1. **Congelar.** El propietario suspende `buoh-api` y `buoh-operaciones` en Render, y el agente espera a que termine la ejecución en curso. Entonces el cerrojo toma los bloqueos de las secuencias de los lotes, que ya están libres. La captura sigue en Render.
2. **Copiar lo que no es la captura.** El agente copia `buoh_api`, `buoh_datasets` y los logs activos de los lotes, y los compara tabla por tabla.
3. **El traspaso de la captura.** El propietario suspende `buoh-ingesta` y, si existe, `buoh-senales`, que paran con su cierre pedido y guardan su estado. Cuando sus bloqueos en la base de Render quedan libres, el agente:
   - los toma y los retiene con el cerrojo;
   - copia los dos logs activos en vivo y, si existe, `buoh_senales`, y los compara;
   - arranca la captura y el motor `shadow` en el VPS, que siguen esos mismos logs y ese estado, como tras un despliegue.

   El hueco va del cierre pedido a la primera conexión nueva, y queda registrado igual que en un despliegue. El objetivo es que no pase de 60 s. Si el ensayo da más, el PR 3 copia solo las filas nuevas de esos logs, porque sus tablas solo reciben inserciones (§5, «Roles»).
4. **Arrancar lo demás.** Arrancan `buoh-operaciones.timer` y la API. El propietario cambia el origen de la API del motor (`api_origin`) en su VPS, con el script de preparación de ese VPS y los pasos de su runbook, y vuelve a entrar a la web. Hoy ese script escribe siempre `https://buoh-api.onrender.com` (`infra/vps-investigacion/preparar.sh`), así que el PR 3 le hace pedir el origen, con su prueba, y así una reconstrucción del VPS del motor no vuelve a poner el de Render.
5. **Comprobar.** `data:health` da `healthy` en los dos símbolos, y las operaciones pasan sus pasos, también los lotes. La web inicia sesión, el motor registra en la API y las vigilancias están en verde. La primera copia completa queda hecha.

**El cerrojo.** Es una conexión desde el VPS a la base de Render que retiene los bloqueos de las secuencias en vivo, de los lotes y, si existe, de `buoh:senales`, y no los suelta. Si `buoh-ingesta` arrancara allí por error, esperaría sin escribir (ADR-0018 §4), y el PR 3 comprueba que el paso de los lotes tampoco escribe sin su bloqueo. Así no hay nunca dos escritores en el mismo prefijo de `buoh-captura`. Si la conexión se corta, el cerrojo se vuelve a conectar y vuelve a tomar los bloqueos. Lo vigila la vigilancia «sistema».

(Precisión del PR 3.) La herramienta es `infra/vps-produccion/mudanza.sh`, con el runbook de producción en el VPS («El ensayo», «La mudanza» y «Volver atrás»):

- **Copiar.** `pg_dump` desde Render y `pg_restore` en la base del VPS, en una transacción, sin dueños: los esquemas quedan de `buoh_dueno`, que la herramienta crea si falta. Con todos los roles de buoh en el clúster, que crea la primera ejecución de las operaciones del ensayo, trae también los privilegios de Render, así que la captura escribe en sus logs nada más copiarlos, sin esperar a `buoh-operaciones`; la base `buoh` solo se copia así. La primera copia del ensayo, sin esos roles, va sin privilegios, y los da esa primera ejecución. Copia la base entera, solo a `buoh_ensayo` sin esquemas de buoh, o los esquemas que se le dan, que reemplaza. (Precisión del PR 4.) La copia entera va sin las extensiones de Render, como `pg_stat_statements`, que solo crea un superusuario y buoh no usa, y sin privilegios, porque trae también los privilegios por defecto del rol `postgres` de Render, que solo da ese rol; la base `buoh` se copia por esquemas. Se niega si corre en el VPS algo que escribe en esa base, así que los logs cerrados, también los que cerraron después de la copia previa, se vuelven a listar, a copiar si hace falta y a comparar en el paso 2 de la ventana, antes de arrancar la captura, y la ventana empieza después del corte semanal de las dos secuencias en vivo. Las conexiones a Render usan `verify-full` con las autoridades del sistema; el PR 7b de ADR-0018 §9 lo validó con las de Node, y el ensayo lo comprueba con las del sistema. Para volver atrás, `devolver` copia esquemas del VPS a Render, solo con el cerrojo en el VPS.
- **Comparar.** Cada tabla, por número de filas y por la suma de las dos mitades del MD5 del texto de cada fila, con la zona horaria y los formatos fijados en las dos bases: no depende del orden de las filas ni guarda en memoria más que dos números, porque la base de Render tiene 256 MB. Solo muestra el nombre y las filas de las tablas que no coinciden. Los errores de Render, que pueden llevar su servidor, quedan en un registro que solo lee `root`.
- **El cerrojo.** `buoh-cerrojo@render.service`, con la credencial dueña de Render, que el propietario da a `preparar.sh --render`. Toma con `pg_try_advisory_lock` las claves de `sequenceLockKey` de cada secuencia de `LOG_SEQUENCES`, las dos en vivo y las de los lotes, también las de la historia (ocho hasta el PR de los horarios que faltan, que suma `lotes_historia_horarios`, y nueve hasta el del horario del 2026-07-14, que suma `lotes_historia_horarios_b`; el cerrojo en marcha sigue con las ocho de su `mudanza.sh`, y la base de Render no tiene las nuevas), y comprueba cada 5 s en `pg_locks` que las sigue teniendo. Si la conexión se corta o no responde, systemd lo vuelve a arrancar. «sistema» avisa si no está en marcha o si su estado de hace menos de un minuto no dice que retiene todas. El paso de los lotes no escribe sin su bloqueo: toma el bloqueo antes de abrir el log, y con `lock_busy` no pide nada ni escribe (`apps/market-data-worker/test/batch-command.test.ts`). El cerrojo no cubre la publicación ni la retención de `buoh-operaciones`, que no toman bloqueo de secuencia: `buoh-operaciones` sigue suspendido en Render hasta el día 8, salvo para volver atrás. `buoh-senales` no existe todavía, así que su bloqueo llega con su unidad (F2.9).
- **Lo que cambia del orden de arriba.** Las copias se encienden (`copias.sh copias activar`) antes de la ventana, porque reinician PostgreSQL del VPS, y el paso 5 comprueba que la primera copia completa está hecha. Al final del paso 3 no se vuelve a comparar todo: la captura ya escribe en los logs activos, y cada tabla quedó comparada en los pasos 2 y 3. El script del VPS del motor pide el origen de la API, y `preparar.sh --origen` solo lo cambia. Copiar solo las filas nuevas de los logs activos se hace si el ensayo da más de 60 s en el traspaso: el ensayo mide la copia de esos logs, y ese cambio va en su propio PR. (Precisión del PR 4.) El ensayo copió y comparó los dos logs activos en vivo con 5 días de datos, en más de 60 s; en la ventana tienen una o dos horas, y el agente estima unos segundos, así que no hace ese PR: la mudanza mide el traspaso real, y si pasa de 60 s, su PR lo dice (evidencia del ensayo, «La ventana»).
- **El ensayo.** Corre en la base `buoh_ensayo`, con unidades que salen de las de producción y viven en `/run`, así que un reinicio las quita. La captura y las operaciones usan el token `ensayo` sobre `buoh-ensayo` en lugar de los suyos, también el paso de la salud, que tiene que leer los logs nuevos, y no mandan señales a las vigilancias. La API usa sus tokens de solo lectura. La retención no se apaga con un interruptor, que tendría que existir también en producción: con el token `ensayo` no alcanza ningún objeto de `buoh-captura`, que es lo que pedía apagarla. Lo que hace cada paso de las operaciones está en el runbook («El ensayo»): los que leen segmentos de los logs copiados, como `final_health` y `verification`, fallan con ellos, solo en `buoh_ensayo`.

### 13. Volver atrás y el día 8

- **7 días listos.** Durante 7 días, los servicios de Render quedan suspendidos y su base, sin borrar. Ningún PR cambia `render-datos.yaml`, para que una sincronización del Blueprint no los vuelva a crear ni a cambiar.
- **Cuándo se vuelve.** Si la captura o la web fallan más de 30 minutos sin arreglo, si una comprobación encuentra datos distintos o si las copias no funcionan, el agente se lo presenta al propietario con su recomendación, y decide él.
- **Cómo se vuelve.** Con la ventana al revés: se congela el VPS y se copian a la base de Render lo que escribió y los logs que creó, con la misma comparación. El cerrojo pasa a la base del VPS, y la captura vuelve a Render. Los objetos que el VPS guardó en R2 ya están en `buoh-captura`, así que no se pierde nada.
- **El día 8,** con 7 días buenos y la restauración desde `buoh-copias` hecha (§9), el propietario desconecta en Render el Blueprint `buoh-datos`, para que no vuelva a crear lo que se borra (runbook de ingesta, «Borrar»). Después borra los servicios y la base, y las credenciales de §8. Un PR quita `render-datos.yaml` y su prueba, y actualiza los runbooks.

### 14. Costo

Lo que se muda costaría en Render unos 32 USD al mes con el worker del motor `shadow`. En el VPS cuesta unos 10,50 USD: el VPS-2 mes a mes y las copias. El total pasa de unos 59,60 USD al mes a unos 38 (estimación), más los unos 0,003 USD por hora del gráfico del oro, que es de R2 y no cambia. Healthchecks.io y el certificado son gratis. Una sola vez, unos 13 USD como mucho: unos 5 del VPS durante las dos semanas del ensayo y unos 8 de Render durante los 7 días, contados a precio entero, aunque un servicio suspendido no debería cobrarse. Con la tarjeta del propietario se suma el IOF (ADR-0023 §12). Los precios se confirman al comprar, y lo que suba el total necesita antes su visto bueno.

### 15. Secuencia de PR

Empiezan al terminar la Fase 2, o antes por §1:

1. **PR 1, `infra/vps-produccion/`.** El script de preparación, las unidades, PostgreSQL, Caddy, pgBackRest, las vigilancias, SSH y su aviso de entrada, con las pruebas de las unidades. También `BUOH_GIT_COMMIT`, la variable que pone la API en `127.0.0.1` (§6) y el runbook de producción en el VPS, con los pasos para crear `buoh-ensayo`, su regla y su token.
2. **PR 2, el actualizador.** Con el despliegue sin corte de `ingest` y, si existe, del motor `shadow` (§3, §4 y §11). (Precisión del PR 2.) El motor `shadow` todavía no existe: su despliegue sin corte llega con su unidad, en F2.9.
3. **PR 3, la mudanza.** La herramienta que copia, compara y retiene el cerrojo (§12), el origen de la API que pide el script del VPS del motor, qué hace cada paso de las operaciones en el ensayo, y en el runbook los pasos para quitar la regla de `buoh-ensayo`, vaciarlo y borrarlo, los de la mudanza, de la vuelta atrás, del acceso del agente por SSH, de la orden `cuenta` y de «Borrar».
4. **PR 4, el ensayo.** Su evidencia.
5. **PR 5, la mudanza.** Su evidencia y la actualización de `PROJECT_STATUS.md`.
6. **PR 6, el día 8.** Quita `render-datos.yaml` y su prueba, y cambia los runbooks y las precisiones de las ADR sustituidas.

### Relación con ADR anteriores

- **[ADR-0006](0006-alojamiento-en-render.md), [ADR-0016](0016-alojamiento-del-sistema-de-datos.md) §1 y §2 y [ADR-0018](0018-sistema-de-datos-en-produccion.md) §1 a §3, §5, §7 («Copias de Render» y «Si Deriv termina la relación»), §9 y §11 a §14.** Desde la mudanza, Render deja de alojar la base, la captura y las operaciones. Las reglas que no dependen de Render siguen iguales: los logs sucesivos, la retención (salvo su máximo con las copias, §9), los roles, R2 y los pasos de las operaciones.
- **[ADR-0019](0019-api-cuentas-y-auditoria.md) §3 y §10.** La API corre en el VPS (§4 y §6), con el mismo techo de memoria, y la orden `cuenta` se ejecuta allí (§7). Si la réplica no cabe, en lugar del plan Standard de ADR-0019 §12 y de [ADR-0024](0024-semantica-del-backtest.md) §9 se suben su `MemoryMax` y sus techos con su medición (§4; precisión del PR que adelanta la mudanza).
- **[ADR-0026](0026-motor-de-senales-shadow.md).** Si el motor `shadow` ya existe, corre en el VPS (§3 y §12), con su bloqueo, su esquema y su token.
- **[ADR-0013](0013-publicacion-del-sitio-en-render.md).** El sitio sigue en Render, sin cambios.
- **[ADR-0023](0023-motor-de-investigacion.md).** Su VPS no cambia, y solo su propietario lo administra. Cambia el origen de la API en su configuración (§12).

## Consecuencias

- El propietario deja de copiar capturas del panel de Render: la memoria, el disco y el tráfico los mide el agente en el VPS.
- La base deja de estar abierta a internet, y las contraseñas de Render dejan de valer el día 8.
- El propietario y el agente pasan a mantener el sistema operativo, PostgreSQL y las copias, que en Render no eran trabajo suyo. Lo cubren las actualizaciones automáticas, las copias probadas cada mes y las vigilancias.
- Un fallo del VPS para la captura, la web y las operaciones a la vez. En Render eran servicios aparte. Recuperarlo es reconstruir el VPS desde las copias, en unas horas, y la captura de esas horas se pierde.
- Con la llave del agente como `root`, una filtración pone en juego toda la producción (§7).

## Alternativas descartadas

| Alternativa | Motivo |
|---|---|
| Mudarse entre F2.6b y F2.8, la recomendación del agente | El propietario eligió después de la Fase 2. Desde el 2026-12-09, la mudanza empieza ya (§1, precisión del PR que la adelanta). |
| VPS-3 o VPS-4 | El VPS-3 cuesta 4,50 USD más al mes pagado mes a mes (ADR-0023 §11), y el VPS-4, con compromiso, 14,87 más. Pasar a uno superior es un clic, y a uno inferior obliga a mudarse otra vez. |
| Producción en el VPS del motor | Juntaría investigación y datos, y el propietario decidió que el agente no entre en ese VPS (plan §4, puntos 5 y 10). |
| Acceso del agente solo para mirar, o con una lista cerrada de acciones | El propietario eligió el acceso completo. |
| Llave del agente solo durante cada tarea | El propietario eligió la llave permanente, con cambio y aviso. |
| Un dominio propio ahora, por unos 11,17 USD al año en Cloudflare | El propietario lo deja para después. El cambio está en §6. |
| Copiar la base con la replicación lógica de Render | Pide el workspace Pro de Render y 10 GB de disco. El traspaso de §12 deja el mismo hueco de un despliegue. |
| Capturar a la vez en Render y en el VPS, en dos logs | Los datasets no admiten dos logs con los mismos ticks («Contexto»). |
| Copias diarias o solo la de OVHcloud | El propietario eligió las copias continuas. La de OVHcloud no basta para una base en marcha. |
| Mantener la base abierta a internet | Con SSH ya no hace falta, y cerrada no expone ninguna contraseña. |

## Referencias verificadas

- [OVHcloud: gama VPS 2027, precios, copia diaria y cambio de modelo](https://www.ovhcloud.com/es/vps/)
- [OVHcloud US: gama VPS 2027](https://us.ovhcloud.com/vps/)
- [Let's Encrypt: certificados de 6 días y de dirección IP](https://letsencrypt.org/2026/01/15/6day-and-ip-general-availability.html)
- [Render: replicación lógica de Render Postgres](https://render.com/docs/postgresql-logical-replication)
- [Healthchecks.io: plan gratuito](https://healthchecks.io/)
- [Ubuntu 26.04 y PostgreSQL 18](https://computingforgeeks.com/install-postgresql-18-ubuntu-2604/)
- [Cloudflare Registrar: precios](https://pricing.registrar.cloudflare.com/)

El contenido de fuentes externas fue reformulado para cumplir restricciones de licencia.
