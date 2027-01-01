# Runbook de producción en el VPS

Los pasos de operación del VPS de producción ([ADR-0028](../arquitectura/adr/0028-produccion-en-un-vps-de-ovhcloud.md); PR 1 a 4 de su §15): comprarlo, crear lo que necesita fuera de él (la vigilancia, los buckets, los tokens y la llave del agente), prepararlo y comprobarlo, el ensayo, la mudanza, la vuelta atrás y el día 8. Es otro VPS que el del motor de investigación, que sigue siendo solo tuyo ([runbook del motor](runbook-motor-de-investigacion.md)). Aquí entran dos personas: tú y el agente, cada uno con su llave (ADR-0028 §7). Ninguna credencial pasa por el chat ni por Git.

Lo que corre en el VPS está en [`infra/vps-produccion/`](../../infra/vps-produccion/): el script `preparar.sh`, las unidades de systemd, la configuración de PostgreSQL, pgBackRest y Caddy, los scripts de las vigilancias y de las copias, `mudanza.sh`, la herramienta de la mudanza, y `cuenta.sh`, la orden `cuenta` («La orden `cuenta`»).

Con el PR 1, el VPS queda preparado, pero producción sigue en Render. Desde el PR 2, el actualizador arma en el VPS el código de cada commit de `main` («El actualizador»). La captura, las operaciones, la API, la vigilancia de la web y las copias se encienden en la mudanza («La mudanza»), con `mudanza.sh`, la herramienta del PR 3 (ADR-0028 §12).

> **No arranques la captura ni las operaciones en el VPS antes de la mudanza.** Con los tokens de producción, `buoh-ingesta@` y `buoh-operaciones` escribirían en `buoh-captura` a la vez que Render: dos escritores en los mismos logs. `preparar.sh` los instala sin activarlos, y solo los arranca la mudanza.

## Lo que deja preparado

| Pieza | Qué hace | Desde |
|---|---|---|
| PostgreSQL 18 | la base `buoh`, vacía, con su dueño `buoh`; solo escucha en `localhost`, con TLS | este PR |
| Caddy 2.11.9 | HTTPS con un certificado de Let's Encrypt para la IPv4 del VPS, delante de la API; hasta la mudanza responde 502 | este PR |
| SSH y el cortafuegos | solo llaves, sin `root`, solo tu usuario y `agente`; entran el 22, el 80 y el 443 | este PR |
| `buoh-vigilar-sistema.timer` y `buoh-vigilar-agente.timer` | las vigilancias «sistema» y «entrada del agente» | este PR |
| `buoh-reiniciar.timer` | el reinicio que pide una actualización, los sábados a las 04:00 UTC | este PR |
| `buoh-actualizar.timer` | el actualizador, cada 15 minutos, con la vigilancia «actualizador» | el PR 2 |
| `buoh-ingesta@`, `buoh-operaciones.timer` y `buoh-api` | la captura, las operaciones y la API, con las mismas órdenes y variables que en Render | la mudanza |
| `buoh-vigilar-web.timer` y `buoh-vigilar-operaciones@` | las vigilancias «web», «operaciones» y «salud» | la mudanza |
| las copias (`copias.sh copias activar`) | el WAL continuo y las copias diarias en `buoh-copias` | la mudanza |
| `mudanza.sh` | copia la base de Render o algunos de sus esquemas, compara cada tabla y arma el ensayo («El ensayo») | los PR 3 y 4 |
| `buoh-senales@` | el motor de señales `shadow`, con dos instancias que se turnan como la captura; lo arranca el agente («El motor de señales») | el PR 4 de ADR-0026 §13 |
| `buoh-cerrojo@render.service` | el cerrojo: retiene en la base de Render los bloqueos de cada secuencia, en vivo y por lotes, para que nada escriba allí (ADR-0028 §12) | la mudanza, hasta el día 8 |

Cada proceso de buoh corre con su propio usuario, sin inicio de sesión, con el aislamiento de las unidades del VPS del motor y `MemoryMax=512M`, la memoria de su plan de Render (ADR-0028 §4). `arrancar.sh` pasa cada credencial a la variable que lee el código y el commit de la versión a `BUOH_GIT_COMMIT`. La API recibe además `BUOH_API_HOST=127.0.0.1`, así que solo escucha en local (ADR-0028 §6).

## Antes de empezar

- **Este PR está fusionado**, y el agente te dice qué commit de `main` instalar: el último, con CI en verde.
- **La verificación en dos pasos** en OVHcloud, Cloudflare, Render, GitHub y Healthchecks.io. La cuenta de OVHcloud puede reinstalar el VPS y abrir su consola: es la última llave de producción (ADR-0028 §2). Si el VPS del motor está en otra cuenta de OVHcloud, como el de producción desde el 2026-12-10 ([decisiones vigentes](../gobierno/decisiones-vigentes.md), «Dos cuentas de OVHcloud»), las dos la necesitan.
- **El gasto.** Desde la compra, OVHcloud cobra el VPS-2 cada mes, unos 10 USD más el IOF de tu tarjeta, y hasta el día 8 de la mudanza sigues pagando Render: unos 70 USD al mes en total (ADR-0028 §1 y §14). Healthchecks.io y el certificado son gratis, y los buckets nuevos caben en lo que ya se paga de R2.

Los pasos suman alrededor de una hora y media, más lo que tarde OVHcloud en entregar el VPS. Los haces tú, del 1 al 7, y el 8 lo hace el agente en una sesión nueva de Kiro.

## 1. Comprar el VPS (unos 15 minutos)

En [ovhcloud.com](https://www.ovhcloud.com), con tu cuenta y su verificación en dos pasos, como el del motor ([runbook del motor](runbook-motor-de-investigacion.md), paso 2):

1. Elige el **VPS-2**, pagado **mes a mes** (sin compromiso), en **Beauharnois** (Canadá), no en una *Local Zone*. Si no hay existencias, en **Gravelines** (Francia). Es un VPS nuevo: no uses el del motor (ADR-0028 §2).
2. Sistema: **Ubuntu 26.04 LTS**, con tu llave pública de siempre, `C:\Users\<tu usuario>\.ssh\id_ed25519.pub`, la del VPS del motor. Si la compra no la pide, ponla reinstalando el VPS desde su panel, con Ubuntu 26.04 LTS y tu llave.
3. Anota la **IPv4** del VPS, de su panel. Es la dirección de la web desde la mudanza: no es secreta, pero no va a Git.
4. Entra una vez desde PowerShell: `ssh ubuntu@<IPv4>`. Pide la frase de paso de tu llave. La primera vez, Ubuntu puede obligarte a cambiar la contraseña de `ubuntu`, la que pide `sudo`: guárdala con la frase de paso. Sal con `exit`.

## 2. La llave del agente (unos 5 minutos)

En tu PC, en **PowerShell**:

```powershell
ssh-keygen -t ed25519 -C agente-buoh-2026-12 -f $HOME\agente-buoh
```

Cuando pida la frase de paso, pulsa **Enter** dos veces, sin escribir nada: el agente no puede escribirla. Crea dos archivos en tu carpeta de usuario: `agente-buoh`, la llave privada, y `agente-buoh.pub`, la pública. El comentario lleva el mes, para distinguirla de la siguiente al cambiarla. La pública la pega `preparar.sh` en el paso 6, y la privada va a Kiro en el paso 7. Después borras los dos.

> **Quien tenga `agente-buoh` controla toda la producción**: los datos, la web y las llaves de R2, como `root` (ADR-0028 §7). No la mandes por el chat, ni por correo, ni la subas a ningún sitio salvo a los secretos de Kiro.

## 3. Healthchecks.io (unos 15 minutos)

En [healthchecks.io](https://healthchecks.io), crea una cuenta con tu correo, en el plan gratuito, y activa la verificación en dos pasos (**Account Settings**, **Two-factor Authentication**). Healthchecks.io te escribe cuando una vigilancia recibe una señal de fallo o deja de recibir señales a tiempo (ADR-0028 §10). Solo recibe esas señales, sin datos ni llaves de buoh.

Crea estas siete vigilancias con **Add Check**, cada una con su nombre, su **Period** y su **Grace Time**:

| Nombre | Period | Grace Time | Falla si |
|---|---|---|---|
| `operaciones` | 5 minutos | 10 minutos | una ejecución de `buoh-operaciones` falla o no llega en 15 minutos |
| `salud` | 5 minutos | 10 minutos | R_100 o el oro, con el mercado abierto, no dan `healthy`, o su captura rechazó el catálogo de Deriv en las últimas 2 horas |
| `web` | 5 minutos | 10 minutos | `/api/salud` no responde o el certificado no vale |
| `copias` | 5 minutos | 25 minutos | un WAL o una copia fallan, o no llegan en 30 minutos |
| `sistema` | 1 hora | 1 hora | el disco pasa del 70 %, la hora no está sincronizada o hay un reinicio pendiente de más de 7 días |
| `entrada del agente` | 1 hora | 1 hora | entra el agente |
| `actualizador` | 15 minutos | 45 minutos | un commit de `main` no pasa sus comprobaciones, su versión no se arma o no se despliega, o el actualizador no da una vuelta en una hora |

Si preparaste el VPS antes del PR 2, crea solo `actualizador`: al repetir el paso 6 sin `--ensayo` (`sudo infra/vps-produccion/preparar.sh`, con el commit nuevo), solo te pide su **Ping URL**. De cada una, copia su **Ping URL**, `https://hc-ping.com/…`, en un archivo de texto de tu PC: las pegas en el paso 6 y lo borras después. Son secretas: con una, cualquiera podría mandar señales falsas. Una vigilancia que nunca recibió una señal está en **new** y no avisa, así que `operaciones`, `salud`, `web` y `copias` no te escriben hasta la mudanza.

Si `salud` te avisa con «catálogo de Deriv rechazado», la captura rechazó un catálogo de Deriv, con el motivo entre paréntesis: pásale el aviso al agente enseguida, en una sesión nueva. Si no trae otro motivo de ese símbolo y su mercado está abierto, la captura sigue con el último catálogo válido de su log, y hay tiempo hasta el corte semanal siguiente, el lunes a las 00:00 UTC: el log nuevo empieza sin catálogo y, sin uno válido, la captura no se suscribe, como el 2026-12-28 (ADR-0012, «Hechos verificados el 2026-12-28»). Si trae además otro motivo, como `paused` o `failed`, o su mercado está cerrado, cuando «salud» no da el motivo de la salud, puede que su log ya no tenga ningún catálogo válido y que la captura no se suscriba: es urgente. Si es uno solo y los siguientes se aceptan, `salud` vuelve a bien a las 2 horas.

Cada entrada del agente pone `entrada del agente` en fallo, y te llega un correo de **down**. Healthchecks.io solo escribe cuando una vigilancia cambia de estado, así que la entrada la pone antes en bien: si la vigilancia ya estaba en fallo, porque había otra sesión del agente abierta o porque salió hace menos de 5 minutos, llega primero un correo de **up** y enseguida el de **down**. En los 5 minutos siguientes a su salida llega otro de **up**. Si te llega uno que no corresponde a una tarea que le pediste, sigue «Si alguien ajeno entró» (abajo).

## 4. R2: los buckets y los tokens (unos 25 minutos)

En [dash.cloudflare.com](https://dash.cloudflare.com), **R2 Object Storage**.

**Los dos buckets.** **Create bucket**, dos veces, con **Location** **Eastern North America (ENAM)**, sin jurisdicción, la clase **Standard** y sin hacerlos públicos, como `buoh-captura`:

- `buoh-copias`, el de las copias de PostgreSQL (ADR-0028 §9);
- `buoh-ensayo`, el de la comprobación de las copias y del ensayo, que se borra al terminar el ensayo (ADR-0028 §12).

En cada uno, **Settings**, tarjeta **Bucket lock rules**, **Add rule**, dos veces. Los prefijos van sin barra final, tal cual:

| Bucket | Nombre | Prefijo | Retención |
|---|---|---|---|
| `buoh-copias` | `copias-wal` | `pgbackrest/archive/buoh/1` | 7 días |
| `buoh-copias` | `copias-carpetas` | `pgbackrest/backup/buoh/2` | 7 días |
| `buoh-ensayo` | `ensayo-wal` | `pgbackrest/archive/buoh/1` | 1 día |
| `buoh-ensayo` | `ensayo-carpetas` | `pgbackrest/backup/buoh/2` | 1 día |

Con ellas, nadie puede borrar ni reescribir una copia antes de tiempo, tampoco con el token `copias` ni con `root` en el VPS: solo tú, quitando la regla en Cloudflare. Protegen el WAL guardado y la carpeta de cada copia, cuyos nombres empiezan por el año, y no los índices de pgBackRest, que se reescriben (ADR-0028 §9). Ninguno lleva reglas de ciclo de vida: pgBackRest borra lo que tiene más de 7 días. Pulsa **Save changes** y manda al agente una captura de las dos tarjetas.

**Los tokens.** En **Account Details**, **Manage** junto a **API Tokens**, **Create Account API token**, uno por fila, con **Apply to specific buckets only**, **TTL** *Forever* y sin nada en **Client IP Address Filtering**. Llevan `-vps` en el nombre para no confundirlos con los de Render, que siguen hasta el día 8 (ADR-0028 §8). Créalos justo antes del paso 6 y pégalos ahí: Cloudflare solo muestra la **Secret Access Key** una vez.

| Token | Permiso | Bucket |
|---|---|---|
| `ingesta-vps` | **Object Read & Write** | `buoh-captura` |
| `operaciones-vps` | **Object Read & Write** | `buoh-captura` |
| `salud-vps` | **Object Read only** | `buoh-captura` |
| `lotes-vps` | **Object Read & Write** | `buoh-captura` |
| `api-vps` | **Object Read only** | `buoh-captura` |
| `api-investigacion-vps` | **Object Read only** | `buoh-investigacion` |
| `copias` | **Object Read & Write** | `buoh-copias` |
| `senales` | **Object Read only** | `buoh-captura` |
| `ensayo` | **Object Read & Write** | `buoh-ensayo` |

Los permisos son los de los tokens de Render (runbook de ingesta, «Desplegar» y «Los lotes»; runbook del motor, paso 6). `senales`, el del motor de señales, nunca estuvo en Render y llega con el PR 4 de ADR-0026 §13 («El motor de señales»). `ensayo` es temporal: se borra con su bucket al terminar el ensayo.

## 5. Las claves de Render (unos 5 minutos)

En Render, en `buoh-api`, **Environment**, ten a mano los valores de `BUOH_API_PASSWORD_PEPPER`, `BUOH_API_TOTP_KEY`, `BUOH_API_TOKEN_KEY`, `BUOH_API_MOTOR_IPS` y `BUOH_API_S3_ENDPOINT`. Los pegas en el paso 6. Sin las tres claves, tu contraseña, tu código y la credencial del motor dejan de servir (ADR-0028 §8).

Guarda una copia de las tres claves fuera del VPS, donde guardas la frase de paso de tu llave SSH: no se pueden volver a generar sin perder tu credencial o la del motor.

## 6. Preparar el VPS (unos 20 minutos)

Desde PowerShell, `ssh ubuntu@<IPv4>`, y en el VPS, con el commit que te dio el agente:

```sh
git clone https://github.com/pedroxynox/buoh.git
cd buoh
git checkout <commit>
sudo infra/vps-produccion/preparar.sh --ensayo
```

El script instala PostgreSQL, pgBackRest, Caddy y pnpm; después pide, en este orden (los secretos, sin mostrarlos; en la terminal de Windows, pega con el botón derecho):

1. la **llave pública del agente**: abre `agente-buoh.pub` con el Bloc de notas y pega su única línea, que empieza por `ssh-ed25519`;
2. la **IPv4** del VPS, del paso 1;
3. el **endpoint de R2**: el valor de `BUOH_API_S3_ENDPOINT`, del paso 5;
4. el **Access Key ID** y la **Secret Access Key** de cada token del paso 4, en el orden de la tabla: `ingesta-vps`, `operaciones-vps`, `salud-vps`, `lotes-vps`, `api-vps`, `api-investigacion-vps` y `copias`;
5. las tres claves y las direcciones del motor, del paso 5;
6. la **Ping URL** de cada vigilancia del paso 3: `operaciones`, `salud`, `web`, `copias`, `sistema`, `entrada del agente` y `actualizador`;
7. después te muestra una sola vez la **clave de las copias**, que genera: guárdala con las claves del paso 5 y escribe `guardada`. Sin ella, ninguna copia se puede leer (ADR-0028 §8);
8. el token `senales`, desde el PR 4 de ADR-0026 §13 («El motor de señales»);
9. por último, por `--ensayo`, el token `ensayo`.

Al final cierra SSH y el cortafuegos, configura PostgreSQL y arranca Caddy y el actualizador («El actualizador»). Guarda las credenciales cifradas con `systemd-creds`; si el VPS no tiene TPM, lo dice, y la clave del cifrado queda en su disco, que solo lee `root`. Genera además las contraseñas nuevas de los roles de PostgreSQL. Termina con una línea que empieza por `preparar.sh: listo con el commit` y, debajo, la línea del secreto `BUOH_AGENTE_VPS_HUELLA`: la IPv4 y la llave del servidor, `ssh-ed25519 AAAA…`. Cópiala.

Repetirlo no rompe nada y no vuelve a pedir lo que ya está, salvo las credenciales con `--credenciales` (las contraseñas de PostgreSQL no cambian) y el token `ensayo` con `--ensayo`. Con `--agente` solo añade otra llave del agente («La llave del agente»). Solo reinicia PostgreSQL, journald o Caddy si cambió su configuración, y no actualiza ningún paquete ya instalado.

## 7. Los secretos de Kiro (unos 5 minutos y una sesión nueva)

En Kiro Web, **Settings → Sandbox → Secrets**, guarda tres secretos (ADR-0028 §7):

| Secreto | Valor |
|---|---|
| `BUOH_AGENTE_VPS_LLAVE` | el archivo `agente-buoh` entero, abierto con el Bloc de notas, de `-----BEGIN OPENSSH PRIVATE KEY-----` a `-----END OPENSSH PRIVATE KEY-----` |
| `BUOH_AGENTE_VPS_HOST` | la IPv4 del VPS |
| `BUOH_AGENTE_VPS_HUELLA` | la línea que dio `preparar.sh` al terminar |

Abre una sesión nueva de Kiro, que es la que ve los secretos nuevos, y dile al agente que siga el paso 8. Cuando entre, te llega el correo de `entrada del agente`. Cuando te diga que entró bien, borra los dos archivos de tu PC, en PowerShell: `Remove-Item $HOME\agente-buoh, $HOME\agente-buoh.pub`, y el archivo de texto con las Ping URL.

## 8. Comprobar (lo hace el agente)

El agente entra con una sola conexión, con la llave cargada en `ssh-agent` desde su secreto, sin escribirla en ningún archivo, y comprueba la huella del servidor (ADR-0028 §7). En el sandbox, cada orden del agente empieza sin los procesos ni el `/tmp` de la anterior, así que la conexión, el `ssh-agent` y la tarea van en una sola orden. Kiro guardó la llave en una línea, con espacios en lugar de los saltos de línea: el agente separa las líneas `BEGIN` y `END`, que tienen espacios propios, y repone los saltos del cuerpo antes de `ssh-add`. Mira sin `sudo` lo que puede y usa `sudo` solo para lo que lo pide:

1. **Las entradas.** Te llegó el correo de `entrada del agente` antes de que abriera la sesión, y otro en los 5 minutos siguientes a su salida. `sudo sshd -T` da `permitrootlogin no`, `passwordauthentication no`, `allowusers` con tu usuario y `agente`, y `persourcepenalties` encendido. `sudo ufw status` solo deja entrar el 22, el 80 y el 443.
2. **PostgreSQL.** Solo escucha en `127.0.0.1` y `::1`, puerto 5432 (`ss -ltn`), y una conexión de `buoh` sin TLS se rechaza.
3. **Caddy.** `https://<IPv4>/` responde con un certificado de Let's Encrypt de la IPv4, válido unas 160 horas, y un 502 mientras la API no corre. Si Let's Encrypt no lo emite, el agente lee el diario de Caddy (`journalctl -u caddy`) y te dice qué falta.
4. **Las vigilancias.** En Healthchecks.io ves `sistema` en verde y, en los 5 minutos siguientes a la salida del agente, también `entrada del agente`: mientras el agente está dentro, está en fallo a propósito.
5. **Las copias contra `buoh-ensayo`.** `sudo infra/vps-produccion/comprobar-copias.sh`, en un clúster de PostgreSQL aparte: crea la stanza, guarda el WAL, hace una copia completa y una diferencial, comprueba que R2 se niega a borrar un WAL y el manifiesto de la copia con el token `ensayo`, y restaura y compara las filas (ADR-0028 §9). Termina con `bien:` o con `FALLO:` y su motivo. Si falla por la regla de bloqueo, el agente te presenta las opciones antes de seguir, porque sin la regla un `root` comprometido podría borrar las copias. Lo guardado en `buoh-ensayo` queda bloqueado un día: para repetirla, o antes del ensayo, el agente lo borra con `sudo /usr/local/lib/buoh-produccion/copias.sh ensayo borrar` cuando vence la regla. Solo acepta un 409 de R2 como prueba de la regla: un 403 sería un error de firma o de permisos.

El agente registra el resultado en el PR siguiente, sin la IPv4 ni ningún secreto.

## El acceso del agente por SSH

Lo usa el agente en cada tarea en el VPS (ADR-0028 §7), con las reglas de «Secretos en el sandbox» de `.kiro/steering/entorno-sandbox-kiro.md`:

1. **Una sola conexión por tarea**, con todas sus órdenes. Cada entrada te manda un correo, así que el agente te dice antes qué hará y, después, a qué hora entró y salió (UTC), para que reconozcas los correos de `entrada del agente`.
2. **La llave**, a `ssh-agent` desde `BUOH_AGENTE_VPS_LLAVE` por la entrada estándar (`ssh-add -t <plazo> -`), con los saltos de línea repuestos (paso 8), sin escribirla en un archivo ni pasarla como argumento.
3. **La huella**: `BUOH_AGENTE_VPS_HUELLA` va a un `known_hosts` temporal, con `StrictHostKeyChecking=yes`. Si no coincide, el agente no entra y te avisa.
4. **Sin `sudo` para mirar** los registros, la memoria y el disco; `sudo` solo para lo que la tarea pide. El clon de `/home/ubuntu/buoh` es tuyo: el agente solo lo lee, con `sudo` y `git -c safe.directory=/home/ubuntu/buoh`.
5. **Lo que muestra.** De un error de R2 o de Render, solo su código: puede llevar el endpoint o el servidor, que son secretos. `mudanza.sh` deja el detalle de los de Render en `/var/log/buoh-mudanza.log`, que solo lee `root` y el agente no muestra. Ni la IPv4 ni ningún secreto van a un PR.

## 9. El ensayo (lo hace el agente, contigo en dos pasos)

En los días anteriores a la mudanza, sin tocar producción (ADR-0028 §12). Lo prepara el PR 4 de ADR-0028 §15, que registra su resultado.

**Tu parte, antes.** Desde tu clon en el VPS, con el commit que te dé el agente: `sudo infra/vps-produccion/preparar.sh --render`. Pide la credencial dueña de Render: en Render, `buoh-postgres`, **Info**, **Connections**, el valor de **External Database URL** (`postgresql://…`). Es temporal: solo sirve para copiar la base y retener el cerrojo, y se borra el día 8. Con ella se lee y se escribe toda la base de Render.

**Lo que hace el agente**, con `sudo /usr/local/lib/buoh-produccion/mudanza.sh` (abajo, `mudanza.sh`), en una sola conexión:

1. `mudanza.sh copiar buoh_ensayo`: copia la base de Render entera a la base `buoh_ensayo`, con `pg_dump` y `pg_restore`, y dice cuánto tardó. Los esquemas quedan de `buoh_dueno`. La copia entera va sin las extensiones de Render y sin privilegios: los da la primera ejecución de las operaciones, que crea los roles. Desde entonces, `copiar` de unos esquemas trae también los privilegios de Render, y la base `buoh` solo se copia así, por esquemas.
2. `mudanza.sh comparar render buoh_ensayo`: cada tabla, por filas y por un hash de sus filas que no depende del orden. Solo muestra el nombre y las filas de las tablas que no coinciden. Los logs activos siguen escribiéndose en Render, así que sus tablas pueden no coincidir: se vuelven a comparar con `mudanza.sh comparar render buoh_ensayo <esquema>` para medir cuánto tarda cada una.
3. `mudanza.sh latidos`: un latido en el log preparado de cada secuencia de `buoh_ensayo`, que pasa a ser su log activo. Así la captura y los lotes del ensayo escriben en logs nuevos, y no en los copiados.
4. `mudanza.sh ensayo arrancar`: escribe en `/run/systemd/system/` las unidades del ensayo, `buoh-ensayo-ingesta`, `buoh-ensayo-operaciones` (con su temporizador) y `buoh-ensayo-api`, que salen de las de producción con `mudanza.sh unidad-ensayo`: la base `buoh_ensayo`; la captura y las operaciones, con el token `ensayo` sobre `buoh-ensayo` en lugar de los suyos y sin las vigilancias; la API, con sus tokens de solo lectura. Ninguna tiene un token que escriba en `buoh-captura`, y un reinicio del VPS las quita. Corre una ejecución de las operaciones y arranca las demás.
5. **La copia de la ventana.** Con las unidades paradas (`mudanza.sh ensayo parar`), `mudanza.sh copiar buoh_ensayo` de los dos logs activos en vivo (`mudanza.sh esquemas`) y `comparar` de esos mismos: ya con los roles, la copia lleva los privilegios, y su tiempo es el del traspaso de la captura. Si pasa de 60 s, el PR 4 lo dice (ADR-0028 §12, paso 3). Después, `mudanza.sh ensayo arrancar` otra vez.
6. **Lo que se mira.** `data:health` de los logs nuevos; las operaciones, paso a paso (abajo); la memoria máxima de cada unidad (`memory.peak`) y la de PostgreSQL, para ajustar su reserva (ADR-0028 §5); la memoria anónima de una compilación del actualizador, `anon` frente a `file` en `memory.stat`, para su `MemoryMax` (ADR-0028 §11); y cuánto tarda cada paso de la ventana. Tú entras a la web en `https://<IPv4>` con tu contraseña y tu código: es la base del ensayo, así que lo que hagas ahí no llega a producción. Mercados no muestra el gráfico ni el catálogo: la API del ensayo lee `buoh-captura` con sus tokens de solo lectura, y los objetos de los logs nuevos están en `buoh-ensayo`.
7. La restauración completa desde `buoh-ensayo` (ADR-0028 §9), cuando vence la regla de un día de lo que guardó `comprobar-copias.sh`, que antes se borra con `copias.sh ensayo borrar`: en un clúster de PostgreSQL aparte, con el WAL continuo en `buoh-ensayo`, como en `comprobar-copias.sh`, se carga `buoh_ensayo`, se hace una copia completa, se restaura con su WAL y se compara cada tabla, por filas y por el hash de `comparar`. Los pasos y el resultado del primer ensayo están en su [evidencia](evidencia-ensayo-de-la-mudanza.md).
8. `mudanza.sh ensayo borrar`: para las unidades del ensayo, las quita y borra `buoh_ensayo`. Cuando vence la regla de un día de `buoh-ensayo`, `copias.sh ensayo borrar` borra lo que guardó pgBackRest.

**Cada paso de las operaciones en el ensayo** (ADR-0028 §12, precisión del PR 3). Lo que falla queda solo en `buoh_ensayo`:

| Paso | En el ensayo |
|---|---|
| `roles_and_logs` | como en producción: crea los roles que faltan, con las contraseñas del VPS, da los privilegios de cada log copiado y prepara los logs siguientes |
| `health` | lee los logs nuevos en `buoh-ensayo`: debe dar `healthy` con el mercado abierto |
| `final_health` | el log activo copiado de cada secuencia en vivo deja de serlo, y sus segmentos están en `buoh-captura`, que no lee: su informe final falla |
| `retention` | no se apaga con un interruptor: con el token `ensayo` solo puede borrar en `buoh-ensayo`, nunca un objeto de producción. Un log copiado que vence pierde su esquema en `buoh_ensayo`, como en Render |
| `verification` | vuelve a leer los segmentos cerrados: los de los logs copiados no están en `buoh-ensayo`, así que falla con ellos |
| `space` | mide `buoh_ensayo` |
| `publication` y `dataset_verification` | publican y verifican en `buoh_ensayo` y `buoh-ensayo`; los datasets de segmentos copiados fallan al leerlos, y `publication`, con `publication_not_derivable` en el log activo copiado, deja `failed` cada ejecución |
| `batch` y `batch_final` | los lotes piden y escriben en sus logs nuevos, en `buoh-ensayo` |
| `memory` | como en producción |

**Al terminar el ensayo, tu parte.** En Cloudflare, en `buoh-ensayo`, **Settings**, tarjeta **Bucket lock rules**: borra `ensayo-wal` y `ensayo-carpetas` (**...**, **Delete**). Después, **Empty Bucket**, borra el bucket y borra el token `ensayo`. El agente borra su credencial del VPS (`/etc/buoh-produccion/credenciales/r2-ensayo-*.cred`).

## La mudanza

Un lunes, poco después del corte semanal (ADR-0018 §6), sin una búsqueda del motor a punto de registrar su resumen. El minuto lo fija el ensayo, para que ninguna vuelta de las cotizaciones quede sin pedir (ADR-0028 §12): la ventana empieza cuando termina la ejecución de `buoh-operaciones` del minuto 5 de una media hora, la segunda de su vuelta, y termina antes del minuto 30 siguiente ([evidencia del ensayo](evidencia-ensayo-de-la-mudanza.md), «El minuto de la ventana»). Antes, `preparar.sh`, sin opciones, con el commit que da el agente, instala la versión de `mudanza.sh` del PR 4. Lo hacen el agente y tú a la vez: el agente te dice en el chat cuándo pulsar cada botón. Desde el ensayo hasta el día 8, ningún PR trae una migración de PostgreSQL.

**Antes de la ventana** (el agente, el mismo día):

1. La copia previa de los logs cerrados: `cerrados=$(mudanza.sh esquemas | awk '$1 == "cerrado" { print $3 }')`, `mudanza.sh copiar buoh $cerrados` y `mudanza.sh comparar render buoh $cerrados`.
2. Las copias: `sudo /usr/local/lib/buoh-produccion/copias.sh copias activar`, que crea la stanza, enciende el WAL continuo, reinicia PostgreSQL del VPS y hace la primera copia completa. Desde aquí «copias» recibe señales.

**La ventana:**

1. **Congelar.** Antes, `mudanza.sh esquemas` muestra que R_100 y el oro ya hicieron el corte de este lunes (ADR-0018 §6): si no, se espera, porque un corte entre los pasos 2 y 3 dejaría un log sin copiar. Tú suspendes `buoh-api` y `buoh-operaciones` en Render (**Suspend**, en su **Settings**). El agente comprueba que `https://buoh-api.onrender.com` responde 503 antes de seguir: en la mudanza, `buoh-api` no quedó suspendido y escribió en Render después de la copia ([evidencia de la mudanza](evidencia-de-la-mudanza.md), «Después de la ventana»). Después espera a que `mudanza.sh sesiones` solo muestre `buoh_ingesta`, y arranca el cerrojo: `sudo systemctl enable --now buoh-cerrojo@render.service`. `/run/buoh-cerrojo-render/estado` dice `retiene 6 de 8`: los dos que faltan son los de la captura, que sigue en Render.
2. **Copiar lo que no es la captura.** `fijos=$(mudanza.sh esquemas | awk '$2 != "vivo" && $1 != "cerrado" { print $3 }')`, `mudanza.sh copiar buoh $fijos` y `mudanza.sh comparar render buoh $fijos`. Después, los cerrados se vuelven a listar y se comparan con los de la copia previa: `ahora=$(mudanza.sh esquemas | awk '$1 == "cerrado" { print $3 }')` y `mudanza.sh comparar render buoh $cerrados $ahora`. Uno que ya no coincide, o que cerró después de la copia previa y no está en el VPS, se copia entero con `copiar` y se vuelve a comparar; uno que solo está en el VPS, porque Render lo borró por la retención, se quita con `mudanza.sh quitar buoh <esquema>`. Ninguna lista va vacía: sin esquemas, `copiar buoh` se niega y `comparar` toma la base entera. Tiene que ser ahora: con la captura en marcha en el VPS, `copiar` y `quitar` se niegan.
3. **El traspaso de la captura.** Tú suspendes `buoh-ingesta` en Render. Cuando el estado del cerrojo dice `retiene 8 de 8`, el agente, en una orden: `vivos=$(mudanza.sh esquemas | awk '$2 == "vivo" && $1 != "cerrado" { print $3 }')`, `mudanza.sh copiar buoh $vivos`, `mudanza.sh comparar render buoh $vivos` y `sudo systemctl enable --now buoh-ingesta@1.service`. Los logs copiados llevan los privilegios de Render, así que la captura escribe en ellos sin esperar a las operaciones. La mudanza solo activa la instancia `1` (ADR-0028 §4, precisión del PR 2). El hueco va del cierre en Render a la primera conexión en el VPS, y el objetivo es que no pase de 60 s. Desde que arranca, la captura escribe en los logs activos, así que ya no se comparan con Render: cada tabla quedó comparada en los pasos 2 y 3.
4. **Arrancar lo demás.** `sudo systemctl enable --now buoh-operaciones.timer buoh-api.service buoh-vigilar-web.timer`. Tú, en el VPS del motor, desde tu clon: `sudo infra/vps-investigacion/preparar.sh --origen`, con `https://<IPv4 del VPS de producción>` ([runbook del motor](runbook-motor-de-investigacion.md), «Cambiar el origen de la API»). Después entras a la web en `https://<IPv4>`: el origen cambió, así que inicias sesión otra vez, con la misma contraseña y el mismo código.
5. **Comprobar.** `data:health` da `healthy` en R_100 y el oro; las operaciones pasan sus pasos, también los lotes (`journalctl -u buoh-operaciones`); la web inicia sesión; el motor registra en la API; las vigilancias están en verde; y la primera copia completa, la de antes de la ventana, está en `pgbackrest info`.

El cerrojo sigue hasta el día 8: si `buoh-ingesta` o los lotes arrancaran en Render por error, esperarían sin escribir (ADR-0018 §4; los lotes, `lock_busy`). No cubre la publicación ni la retención de `buoh-operaciones`, que no toman bloqueo: `buoh-operaciones` sigue suspendido en Render salvo para volver atrás.

## Volver atrás

Solo valía hasta el día 8, que ya se hizo («El día 8»): sin Render, producción se reconstruye desde las copias, como en «Desde la mudanza» de «La llave del agente». Durante los 7 días siguientes a la mudanza, si la captura o la web fallaban más de 30 minutos sin arreglo, si una comprobación encuentra datos distintos o si las copias no funcionan, el agente te lo presentaba con su recomendación, y decidías tú (ADR-0028 §13). Era la ventana al revés:

1. **Congelar el VPS.** `sudo systemctl disable --now buoh-api.service buoh-operaciones.timer buoh-vigilar-web.timer`, esperar a que termine `buoh-operaciones.service` y `sudo systemctl disable --now buoh-ingesta@1.service buoh-ingesta@2.service`.
2. **El cerrojo, al VPS.** `sudo systemctl disable --now buoh-cerrojo@render.service` y `sudo systemctl enable --now buoh-cerrojo@vps.service`, hasta que `/run/buoh-cerrojo-vps/estado` diga `retiene 8 de 8`, o `9 de 9` con el `mudanza.sh` del PR de los horarios que faltan, o `10 de 10` con el del PR del horario del 2026-07-14. Si el instalado es anterior, antes instalas el del commit del PR del horario del 2026-07-14 o uno posterior con `preparar.sh`: el anterior no lleva `lotes_historia_horarios` o `lotes_historia_horarios_b`, y `comparar` y `devolver` no las llevarían a Render.
3. **Devolver.** `mudanza.sh comparar render buoh` dice qué esquemas cambió o creó el VPS; `mudanza.sh devolver <esquemas>` los copia a Render, que reemplazan a los de allí, y `comparar` los vuelve a comparar.
4. **Render, otra vez.** Tú reanudas `buoh-operaciones` (**Resume**) y, cuando su primera ejecución termina, que vuelve a dar los privilegios, `buoh-ingesta` y `buoh-api`. En el VPS del motor, `preparar.sh --origen` con `https://buoh-api.onrender.com`. Los objetos que el VPS guardó en R2 ya están en `buoh-captura`.

## El día 8

Con 7 días buenos y la restauración desde `buoh-copias` hecha (ADR-0028 §9 y §13). Los pasos 1 y 3 se hicieron el 2026-12-22, con la restauración de ese día, y el 2 lo hace el propietario después ([evidencia de la mudanza](evidencia-de-la-mudanza.md), «El día 8»):

1. Tú, en Render: desconectas el Blueprint `buoh-datos`, y después borras `buoh-ingesta`, `buoh-operaciones`, `buoh-api` y `buoh-postgres`.
2. Tú, en Cloudflare: borras los tokens de Render y el token `agente`; en Kiro, los secretos `BUOH_AGENTE_POSTGRES_HOST`, `BUOH_AGENTE_POSTGRES_PASSWORD`, `BUOH_AGENTE_S3_ACCESS_KEY_ID` y `BUOH_AGENTE_S3_SECRET_ACCESS_KEY` (ADR-0028 §8). `BUOH_AGENTE_S3_ENDPOINT` se queda: con él y `BUOH_AGENTE_INVESTIGACION_*` el agente lee el bucket del motor ([runbook del motor](runbook-motor-de-investigacion.md), «El diagnóstico»).
3. El agente: `sudo systemctl disable --now buoh-cerrojo@render.service` y borra `/etc/buoh-produccion/credenciales/render-dueno.cred`. Sin ella, `buoh-cerrojo@` ya no arranca, tampoco su instancia `vps`, que solo servía para volver atrás. El PR 6 quita `render-datos.yaml` y su prueba.

## El actualizador

`buoh-actualizar.timer` da una vuelta cada 15 minutos (ADR-0028 §11). Mira el último commit de `main` y solo sigue si cada commit nuevo es la fusión de un PR que fusionaste tú y si CI terminó en verde. Entonces arma esa versión en `/var/lib/buoh-produccion/versiones/<commit>/`, cambia el enlace `actual` y despliega lo que cambió de lo que está en marcha. Cada vuelta manda su señal a la vigilancia «actualizador». Su registro se lee con `journalctl -u 'buoh-actualizar@*'`, sin `sudo`, y cada vuelta termina con una línea `buoh-actualizar:` con su resultado:

| Resultado | Qué pasó | Qué hacer |
|---|---|---|
| `installed <commit>` | armó y desplegó esa versión | nada |
| `unchanged` | no hay nada nuevo que desplegar, o CI no terminó | nada |
| `rejected not_merged_by_owner`, `not_first_parent_descendant` o `checks_not_passed` | un commit de `main` no lo fusionaste tú, `main` se reescribió o CI falló. Queda detenido | díselo al agente |
| `build_failed <commit>` o `deploy_failed <commit>` | la versión no se armó, o lo nuevo no siguió en marcha. Sigue la versión anterior, y no lo reintenta hasta otro commit | díselo al agente |
| `github_unavailable` | GitHub no respondió: lo reintenta en la vuelta siguiente, sin señal | nada, salvo que «actualizador» avise |
| `failed <motivo>` | el estado del actualizador no es el suyo: no despliega nada | díselo al agente |

**La captura sin corte.** Con la captura en marcha, la otra instancia de `buoh-ingesta@`, la `1` o la `2`, arranca y espera el bloqueo de la fuente. Si a los 30 segundos sigue en marcha, la vieja para con `SIGTERM`, y el hueco dura unos segundos, como en Render (ADR-0028 §4). Desde el PR 4 de ADR-0026 §13, el motor de señales se despliega igual, después de la captura, con `buoh-senales@` y su bloqueo `buoh:senales`; si no está en marcha, el actualizador no lo arranca.

**Destrabarlo.** Un rechazo puede ser una fusión que no hiciste, así que el agente lo investiga contigo antes. Si decides seguir, el agente instala el commit que revisó con `sudo systemctl start buoh-actualizar@<commit>.service`, sin preguntar a GitHub, y desde ahí el actualizador vuelve a seguir `main`. Lo que cambia en `infra/vps-produccion/` no lo instala el actualizador: lo instala `preparar.sh` desde tu clon. Por ejemplo, desde el PR 5a de ADR-0025, el actualizador también vuelve a desplegar la API cuando cambia el backtest, que la API usa para repetir las estrategias congeladas (ADR-0028 §11): eso empieza la primera vez que repites `preparar.sh` después de fusionarlo.

## El motor de señales

`buoh-senales@` corre el motor de señales `shadow` ([ADR-0026](../arquitectura/adr/0026-motor-de-senales-shadow.md) §1, §5 y §10; PR 4 de su §13): sigue las versiones de estrategia que apruebas en la sección Laboratorio, con señales y posiciones imaginarias, sin enviar órdenes y sin conectarse a Deriv ni a ningún bróker. Mientras no hay ninguna versión aprobada, solo lee el registro de estrategias cada 10 segundos y los logs de los horarios y de las cotizaciones cada 30. Lee con el rol `buoh_senales`, que lee los logs y los datasets y solo escribe en su esquema, `buoh_senales`, y con el token `senales`, de solo lectura sobre `buoh-captura`. Su memoria máxima tiene que quedar por debajo de 256 MB (`F2-SHADOW-001`), dentro de su `MemoryMax=512M`: así es en local (ADR-0026 §13, precisiones de los PR 3a a 3b2), y en producción la mide el PR 6 de ADR-0026 §13.

**Ponerlo en marcha.** La primera vez, en este orden:

1. **El token** (tú, unos 5 minutos, antes de fusionar el PR 4). En Cloudflare, como en el paso 4: **Create Account API token**, con el nombre `senales`, el permiso **Object Read only**, **Apply to specific buckets only** con solo `buoh-captura`, **TTL** *Forever* y sin nada en **Client IP Address Filtering**. Deja abierta la página con su **Access Key ID** y su **Secret Access Key**: Cloudflare solo la muestra una vez. Con ese permiso, el motor puede leer la captura, los lotes y los datasets, y no puede escribir ni borrar nada en R2.
2. **El actualizador, en pausa** (tú, en el VPS): `sudo systemctl stop buoh-actualizar.timer`. Así la versión del PR 4 la arma el actualizador nuevo, que compila también el motor. El que corre hoy no lo compila. Si la pausa dura más de una hora, te llega el correo de «actualizador», que se arregla solo con el punto 4.
3. **La fusión** del PR 4, en GitHub.
4. **`preparar.sh`** (tú, en el VPS, unos 5 minutos): en tu clon, `git fetch` y `git checkout <commit>`, con el commit de la fusión, y `sudo infra/vps-produccion/preparar.sh`. Te pide solo el token `senales`, sus dos valores, como en el paso 6, y genera la contraseña de `buoh_senales`. Instala la unidad del motor sin arrancarla, el actualizador nuevo y su regla de polkit, y vuelve a encender el actualizador. Cierra la página de Cloudflare cuando termine con `preparar.sh: listo con el commit`.
5. **Lo que sigue solo.** Cuando CI termina en verde, el actualizador arma esa versión con el motor (`installed <commit>`), y la ejecución siguiente de `buoh-operaciones` crea el rol, aplica las migraciones de `buoh_senales` y le da sus privilegios: en su informe `roles_and_logs`, `senales_migrated` con `0001_senales.sql` y `passwords_set` con `buoh_senales`. Desde el PR 5 de ADR-0026 §13, las migraciones son dos: si la versión que arma ya lo tiene, `senales_migrated` lleva también `0002_indices_de_la_api.sql`, los índices de las lecturas de la API, y si no, la lleva una ejecución posterior, la siguiente al despliegue de ese PR. Desde el PR 7a, son tres: `0003_posiciones.sql`, la tabla de las posiciones, la lleva la ejecución siguiente a la instalación de ese PR, y hasta entonces el motor no podría guardar una posición (ADR-0026 §13, precisión del PR 7a).
6. **El arranque** (el agente, por SSH, en una sesión siguiente): comprueba que `actual` tiene `apps/signal-engine/dist/cli/senales.js` y el informe del punto 5, y arranca el motor con `sudo systemctl enable --now buoh-senales@1.service`. Después comprueba que el diario dice `shadow_lock_acquired` y ningún aviso que se repita, que «sistema» sigue en verde y su memoria máxima (`systemctl show -p MemoryPeak buoh-senales@1.service`), y lo registra en el PR siguiente, sin ningún secreto.

Si te saltas el punto 2 y el actualizador viejo arma la versión antes del punto 4, el rol y las tablas llegan igual, porque `buoh-operaciones` aplica las migraciones con su propio código, pero el motor no se puede arrancar hasta que el actualizador nuevo arme otro commit, el de la fusión siguiente que cambie algo de lo que corre.

**La compilación de uno en uno.** El actualizador que instalaste el 2026-12-26 con el commit del PR 4 no armó ese commit: compilaba todo a la vez, pasó de su memoria (`build_failed`, con «actualizador» en fallo) y producción siguió con la versión anterior, sin el motor ([ADR-0028](../arquitectura/adr/0028-produccion-en-un-vps-de-ovhcloud.md) §11, precisión del PR de la compilación de uno en uno). Desde ese PR compila de uno en uno. Para instalarlo, repites los puntos 2 a 4 con ese PR en lugar del PR 4: pausas el actualizador, fusionas y repites `preparar.sh` con el commit de la fusión, que ya no te pide nada, porque el token está guardado. La pausa hace falta porque el actualizador de antes tampoco arma ese commit, y una versión que no se arma no se reintenta hasta otro commit. Si te la saltas y el diario dice `build_failed` con ese commit, el agente lo instala con `sudo systemctl start buoh-actualizar@<commit>.service` («El actualizador», «Destrabarlo»). Después siguen los puntos 5 y 6.

**El diario.** `journalctl -u 'buoh-senales@*'`, sin `sudo`. Cada línea es un JSON con su `event` y, en un fallo, el código del error, nunca su mensaje: `shadow_lock_acquired`, al tomar el bloqueo; `shadow_stopped`, al parar bien; `shadow_lock_lost`, si pierde el bloqueo, y `shadow_failed`, si falla al arrancar, como sin el rol todavía, y en los dos systemd lo vuelve a arrancar a los 5 segundos; `shadow_config_invalid`, con los nombres de las variables; y los avisos del servicio, como `shadow_capture_read_failed`, `shadow_write_failed`, `shadow_registry_read_failed`, `shadow_batch_read_failed`, `shadow_activation_failed` o `shadow_restart_blocked`, cada uno como mucho una vez por minuto con la misma causa ([README del motor](../../apps/signal-engine/README.md); ADR-0026 §13, precisiones de los PR 3b1 y 3b2). Un aviso suelto de R2 o de PostgreSQL se arregla solo en la vuelta siguiente; uno que se repite durante más de 10 minutos, el agente lo investiga.

**La vigilancia.** Desde que `buoh-senales@1` está activado para el arranque, «sistema», que mira cada hora, avisa si ninguna de sus dos instancias está en marcha. Un despliegue no la dispara, porque la nueva arranca antes de parar la vieja. Un motor que se reinicia sin parar solo avisa si en ese momento está entre dos arranques, así que el agente, cada vez que lee producción, mira también sus reinicios (`systemctl show -p Id -p NRestarts buoh-senales@1.service buoh-senales@2.service`): un reinicio suelto tras un fallo pasajero es normal, y un número que sube entre dos lecturas seguidas, con unos minutos entre ellas, es un bucle que investiga. Desde el PR 5 de ADR-0026 §13, la web muestra además su estado.

**Pararlo.** `sudo systemctl disable --now buoh-senales@1.service buoh-senales@2.service`: termina su vuelta, guarda su estado y suelta el bloqueo, y «sistema» deja de vigilarlo. Al volver a arrancarlo sigue desde su último estado, y lo que no decidió a tiempo queda como omitido, con su causa (ADR-0026 §5). Pararlo así solo para el motor: ninguna versión cambia de estado.

**Un reinicio bloqueado** (`shadow_restart_blocked`). Al arrancar, el motor vuelve a aplicar lo que ya había registrado y compara cada fila. Si el objeto de un evento de la captura ya no pasa sus comprobaciones, con su tamaño o su SHA-256 distintos de los de su fila, el motor espera, lo vuelve a leer en cada vuelta y avisa una vez por minuto, sin aplicar nada nuevo ni detener ninguna versión (ADR-0026 §13, precisión del PR 3b1, «El reinicio»). Si es un fallo de R2, se resuelve solo cuando la lectura vuelve a pasar. Si dura más de 10 minutos, el agente lo trata como un posible incidente de integridad ([seguridad y rigor](../gobierno/seguridad-y-rigor-cuantitativo.md) §7): no borra ni cambia nada de `buoh_senales`, del log ni de `buoh-captura`, compara el objeto con su fila y te presenta lo que encontró. Cómo seguir, por ejemplo desde un estado posterior, es una decisión tuya, y su cambio va en un PR.

## La réplica de las decisiones

`decisions:replay` vuelve a armar, solo con los datasets publicados, la cadena de cada versión de `shadow` con filas en un período, y la compara fila a fila con la que guardó el motor ([ADR-0026](../arquitectura/adr/0026-motor-de-senales-shadow.md) §9, precisión del PR 8 de su §13). La corre el agente en una entrada al VPS, como una unidad temporal con el usuario, las variables y las credenciales de `buoh-senales@`: su token de R2 solo lee, y la réplica abre cada sesión de PostgreSQL de solo lectura (`default_transaction_read_only`), aunque el rol del motor también inserta. No toma el bloqueo del motor ni escribe nada. Ninguna credencial va en la orden: las carga systemd.

1. **La orden**, con el período en UTC:

   ```bash
   c=/etc/buoh-produccion/credenciales
   desde=$(date -u '+%F %T')
   sudo systemd-run --unit=buoh-replica --wait --collect \
     -p User=buoh-senales -p Group=buoh-senales \
     -p WorkingDirectory=/var/lib/buoh-produccion/actual \
     -p MemoryMax=512M -p MemorySwapMax=0 -p RuntimeMaxSec=2h -p UMask=0077 \
     -p KillSignal=SIGTERM -p TimeoutStopSec=60 \
     -p NoNewPrivileges=yes -p ProtectSystem=strict -p ProtectHome=yes -p PrivateTmp=yes \
     -p PrivateDevices=yes -p ProtectKernelTunables=yes -p ProtectKernelModules=yes \
     -p ProtectKernelLogs=yes -p ProtectControlGroups=yes -p ProtectClock=yes \
     -p ProtectHostname=yes -p ProtectProc=invisible -p RestrictNamespaces=yes \
     -p RestrictRealtime=yes -p RestrictSUIDSGID=yes -p LockPersonality=yes -p RemoveIPC=yes \
     -p "RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX" -p SystemCallArchitectures=native \
     -p SystemCallFilter=@system-service -p SystemCallErrorNumber=EPERM \
     -p CapabilityBoundingSet= -p AmbientCapabilities= \
     -E BUOH_DEPLOYMENT_ENVIRONMENT=production \
     -E BUOH_POSTGRES_HOST=127.0.0.1 -E BUOH_POSTGRES_PORT=5432 -E BUOH_POSTGRES_DB=buoh \
     -E BUOH_POSTGRES_USER=buoh_senales -E BUOH_POSTGRES_SSLMODE=require \
     -E BUOH_S3_REGION=auto -E BUOH_S3_BUCKET=buoh-captura \
     -p LoadCredentialEncrypted=BUOH_POSTGRES_PASSWORD:$c/postgres-senales.cred \
     -p LoadCredentialEncrypted=BUOH_S3_ENDPOINT:$c/r2-endpoint.cred \
     -p LoadCredentialEncrypted=BUOH_S3_ACCESS_KEY_ID:$c/r2-senales-id.cred \
     -p LoadCredentialEncrypted=BUOH_S3_SECRET_ACCESS_KEY:$c/r2-senales-secreto.cred \
     /usr/local/lib/buoh-produccion/arrancar.sh \
     /var/lib/buoh-produccion/actual/node_modules/.bin/node \
     --max-semi-space-size=1 --max-old-space-size=256 \
     apps/signal-engine/dist/cli/replica.js --from <UTC> --to <UTC> --json
   ```

2. **Lo que se mira.** Primero, lo que imprime `systemd-run` al terminar: solo con `Finished with result: success`, o con `exit-code` y `status=1` o `status=2`, terminó la orden; con otro resultado (`timeout`, `oom-kill`, `core-dump` o `signal`, entre otros), no terminó y no hay informe, aunque su código también sea 1. Después, su línea JSON, la de esta corrida, con `journalctl _SYSTEMD_UNIT=buoh-replica.service --since "$desde" -o cat`, que solo lleva identificadores, números, hashes y códigos; sin ella no hay informe, como cuando no se carga una credencial. De cada versión, `status`, las filas y las decisiones del período que coinciden (`matched`), las que no (`mismatched`) y las que esperan su dataset (`pending`), que se publica cada 6 horas, y, si una no coincide, `divergence`, con su número, sus dos hashes y su motivo; y hasta dónde se reprodujo (`reproduced_until_utc`) y si llegó después del final del período o a una retirada que salió igual (`covers_period`). Las acciones de la API se comprueban con las filas del motor (`api_actions_checked_with`). Sale con 0 si ninguna fila es distinta y ninguna versión queda `unavailable`, también con filas o versiones enteras que esperan su dataset; con 1 si alguna fila es distinta, si una versión queda `unavailable` (`reason`) o si falla PostgreSQL o R2 (`UNEXPECTED`, con solo el nombre del error); y con 2 por un error de uso o de configuración.
3. **Una fila distinta** es un hallazgo: el agente se la presenta al propietario con su número, su motivo y el período. Una fila que espera su dataset todavía no se reprodujo: la evidencia de F2.10 y la ventana de F2.11 (ADR-0026 §11, punto 6) piden una réplica con todas sus filas en `matched`, ninguna en `pending`, y `covers_period` en `true`: si los datasets terminan antes de `--to` sin una retirada reproducida, el final del período no se reprodujo, aunque no quede ninguna fila por comparar.

En local, desde la raíz, `pnpm run decisions:replay -- --from <UTC> --to <UTC> --json` lo compila antes y deja en stdout solo la línea JSON, con la configuración de `infra/.env.example`.

## La historia de los horarios que faltan

Lo hace el agente una vez, en una entrada al VPS, después de que el actualizador instale el commit del PR de los horarios que faltan ([ADR-0021](../arquitectura/adr/0021-mercados-reales-y-fuentes-de-investigacion.md) §9, precisión de ese PR). El VPS no tiene unidad para la historia: el agente la corre como una unidad temporal, con las variables, las credenciales y los límites de `buoh-operaciones.service`, salvo `BUOH_HISTORIA_POSTGRES_*`, la base sin usuario, y sin la credencial dueña, como pide el comando (runbook de ingesta, «La historia (`history`)»). Ninguna credencial va en la orden: las carga systemd y las pasa `arrancar.sh`. Se corre antes de que la retención borre los logs de las historias de antes, a los 30 días de su última escritura (`LOG_RETENTION_MS`), hacia finales de diciembre de 2026: sin ellos, el comando no puede seguirlas y termina con 1 sin pedir nada.

1. **Antes.** El log 1 de `lotes_historia_horarios` preparado: lo prepara la primera ejecución de `buoh-operaciones` con ese commit (`roles_and_logs`, con la secuencia en `prepared`). Si no está, el comando lo busca cada 60 s, y a la décima vez termina con 1.
2. **La orden**, desde la carpeta del agente:

   ```bash
   c=/etc/buoh-produccion/credenciales
   sudo systemd-run --unit=buoh-historia --wait --collect --quiet \
     -p User=buoh-operaciones -p Group=buoh-operaciones \
     -p WorkingDirectory=/var/lib/buoh-produccion/actual \
     -p MemoryMax=512M -p MemorySwapMax=0 -p RuntimeMaxSec=2h -p UMask=0077 \
     -p KillSignal=SIGTERM -p TimeoutStopSec=60 \
     -p NoNewPrivileges=yes -p ProtectSystem=strict -p ProtectHome=yes -p PrivateTmp=yes \
     -p PrivateDevices=yes -p ProtectKernelTunables=yes -p ProtectKernelModules=yes \
     -p ProtectKernelLogs=yes -p ProtectControlGroups=yes -p ProtectClock=yes \
     -p ProtectHostname=yes -p ProtectProc=invisible -p RestrictNamespaces=yes \
     -p RestrictRealtime=yes -p RestrictSUIDSGID=yes -p LockPersonality=yes -p RemoveIPC=yes \
     -p "RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX" -p SystemCallArchitectures=native \
     -p SystemCallFilter=@system-service -p SystemCallErrorNumber=EPERM \
     -p CapabilityBoundingSet= -p AmbientCapabilities= \
     -E BUOH_DEPLOYMENT_ENVIRONMENT=production \
     -E BUOH_HISTORIA_POSTGRES_DB=buoh -E BUOH_HISTORIA_POSTGRES_HOST=127.0.0.1 \
     -E BUOH_HISTORIA_POSTGRES_PORT=5432 -E BUOH_HISTORIA_POSTGRES_SSLMODE=require \
     -E BUOH_LOTES_S3_REGION=auto -E BUOH_LOTES_S3_BUCKET=buoh-captura \
     -E BUOH_OPERACIONES_S3_REGION=auto -E BUOH_OPERACIONES_S3_BUCKET=buoh-captura \
     -p LoadCredentialEncrypted=BUOH_LOTES_POSTGRES_PASSWORD:$c/postgres-lotes.cred \
     -p LoadCredentialEncrypted=BUOH_PUBLICACION_POSTGRES_PASSWORD:$c/postgres-publicacion.cred \
     -p LoadCredentialEncrypted=BUOH_LOTES_S3_ENDPOINT:$c/r2-endpoint.cred \
     -p LoadCredentialEncrypted=BUOH_LOTES_S3_ACCESS_KEY_ID:$c/r2-lotes-id.cred \
     -p LoadCredentialEncrypted=BUOH_LOTES_S3_SECRET_ACCESS_KEY:$c/r2-lotes-secreto.cred \
     -p LoadCredentialEncrypted=BUOH_OPERACIONES_S3_ENDPOINT:$c/r2-endpoint.cred \
     -p LoadCredentialEncrypted=BUOH_OPERACIONES_S3_ACCESS_KEY_ID:$c/r2-operaciones-id.cred \
     -p LoadCredentialEncrypted=BUOH_OPERACIONES_S3_SECRET_ACCESS_KEY:$c/r2-operaciones-secreto.cred \
     /usr/local/lib/buoh-produccion/arrancar.sh \
     /var/lib/buoh-produccion/actual/node_modules/.bin/node \
     --max-semi-space-size=1 --max-old-space-size=256 \
     apps/market-data-worker/dist/cli/history.js
   ```

3. **Lo que se mira.** Sus líneas, con `journalctl -u buoh-historia -o cat`, que solo llevan códigos, nombres y números: en `history_started`, las tres historias de antes con todo pedido (`next` igual a `requests`) y `lotes_historia_horarios` con 25 peticiones; 25 `history_block` `completed`, uno por día del 2026-11-02 al 2026-11-26, cada uno con `errors: {}`; sus `history_publication` `published`; y `history_finished` `completed`. Un día con un error de Deriv queda publicado sin su horario, cuenta entre los 25 y el comando no lo vuelve a pedir: el agente se lo dice al propietario en esa misma entrada, antes de que el paso 7 verifique los 25 y el motor registre la búsqueda sin ese horario, porque hace falta otro PR. Son unos 25 × 2,1 s de peticiones y una publicación por día (estimación). Después, que el paso 7 de `buoh-operaciones` verifica los 25 datasets en los dos modos, detrás de los de las demás secuencias, como los de toda historia: hasta que estén los 25 y verificados, la API rechaza las búsquedas que la llevan (`datasets_not_covered`), y el motor lo vuelve a intentar cada hora.
4. **Si falla**, se vuelve a correr la misma orden: sigue desde el último horario de su log, sin pedir otra vez los que ya tiene.

## La historia del horario del 2026-07-14

Lo hace el agente una vez, en una entrada al VPS, después de que el actualizador instale el commit del PR del horario del 2026-07-14 ([ADR-0021](../arquitectura/adr/0021-mercados-reales-y-fuentes-de-investigacion.md) §9, precisión de ese PR), como «La historia de los horarios que faltan», con estas diferencias:

1. **Antes.** El log 1 de `lotes_historia_horarios_b` preparado, como en el paso 1 de esa sección.
2. **La orden** es la misma, y se corre antes del 2027-07-14, cuando el día sale de los 365 días que guarda Deriv y el comando ya no lo pide, y antes de que la retención borre los logs de las historias de antes, hacia finales de diciembre de 2026.
3. **Lo que se mira.** En `history_started`, las cuatro historias de antes con todo pedido y `lotes_historia_horarios_b` con 1 petición; un `history_block` `completed` del 2026-07-14 con `errors: {}`; su `history_publication` `published`; y `history_finished` `completed`. Con un error de Deriv, el día queda publicado sin horario y hace falta otro PR: el agente se lo dice al propietario en esa misma entrada. Después, que el paso 7 verifica ese dataset en los dos modos: hasta entonces, la API rechaza las búsquedas del oro en velas (`datasets_not_covered`).

## La llave del agente

**Cambiarla.** Al cambiar de cuenta de Kiro, si aparece en un registro y cada 90 días (ADR-0028 §7):

1. Crea otra con el paso 2, con el mes nuevo en el comentario.
2. Añádela con `sudo infra/vps-produccion/preparar.sh --agente`, desde tu clon en el VPS: con `--agente`, el script solo añade la llave, sin instalar nada más, y la anterior sigue valiendo.
3. Cambia `BUOH_AGENTE_VPS_LLAVE` en Kiro y abre una sesión nueva para que el agente compruebe que entra con la nueva.
4. Quita la anterior: `sudo nano /home/agente/.ssh/authorized_keys`, borra la línea con el comentario del mes viejo y guarda. Después borra los archivos de tu PC.

**Revocarla.** Unos 5 minutos: entra con tu llave (o con la consola de OVHcloud, si SSH no responde) y ejecuta `sudo truncate -s 0 /home/agente/.ssh/authorized_keys`. Después borra los tres secretos `BUOH_AGENTE_VPS_*` en Kiro.

**Si alguien ajeno entró.** Lo muestran un correo de `entrada del agente` que no corresponde a una tarea, o el registro de entradas (`journalctl -u ssh`). Revoca la llave y díselo al agente en una sesión nueva: como la llave es de `root`, quitarla no basta, y el VPS se da por comprometido (ADR-0028 §7). Lo que se cambia depende de cuándo:

**Antes del ensayo**, el VPS no tiene la base de producción, pero sí sus credenciales:

1. Borra en Cloudflare los tokens del paso 4 y crea otros.
2. Las tres claves del paso 5 siguen vivas en Render, y se cambian allí también, con lo que eso implica: vuelves a dar de alta tu credencial con `restablecer` y se crea otra credencial del motor (ADR-0028 §7). El agente te da los pasos.
3. Regenera la **Ping URL** de cada vigilancia en Healthchecks.io (**Settings** de cada una, **Change Ping URL**) y crea otra llave del agente.
4. Reinstala el VPS desde el panel de OVHcloud y vuelve a prepararlo con este runbook. La clave de las copias es nueva: todavía no hay copias que leer con la anterior.

**Desde el ensayo**, el VPS guarda además una copia de la base de Render y la credencial dueña de Render. Además de lo anterior:

5. En Render, rota la credencial dueña de `buoh-postgres` con «Rotar credenciales» del [runbook de ingesta](runbook-ingesta-de-datos.md#rotar-credenciales), y da su **External Database URL** nueva a `preparar.sh --render` en el VPS reinstalado. Sin esto, quien entró podría seguir escribiendo en la base de Render.

**Desde la mudanza**, producción corre en el VPS, así que se reconstruye desde las copias, en unas horas y con el agente:

1. Revoca la llave y apaga el VPS desde el panel de OVHcloud: así deja de escribir en `buoh-captura` y en `buoh-copias`. La captura se pierde mientras tanto.
2. Cambia las credenciales: los tokens de R2, con los mismos permisos; las tres claves del paso 5, con `restablecer` y otra credencial del motor; las **Ping URL**; la llave del agente; y, hasta el día 8, la credencial dueña de Render, con el paso 5 de arriba, porque abre la base a la que se vuelve atrás. La clave de las copias no cambia: sin ella no se pueden leer.
3. Reinstala el VPS y vuelve a prepararlo con este runbook, con la clave de las copias que guardaste fuera.
4. El agente restaura la base desde `buoh-copias` a un momento anterior a la entrada ajena (ADR-0028 §9). `copias.sh copias restaurar` restaura hasta el último WAL guardado, así que le añade ese momento a pgBackRest (`--type=time --target=<momento>`) y lo registra en el PR del incidente. Después arranca los servicios, como en los pasos 3 y 4 de «La mudanza», y, si estaba en marcha, el motor de señales, como en el punto 6 de «El motor de señales»: con la base restaurada, sus migraciones ya están aplicadas, así que el informe `roles_and_logs` lleva `senales_migrated` vacío y `buoh_senales` en `passwords_set`, por su contraseña nueva. El bloqueo de `buoh-captura` y el de `buoh-copias` impiden que quien entró haya borrado lo capturado o las copias.

## Si algo falla al preparar

`preparar.sh` para en el primer error, con una línea que empieza por `preparar.sh:` y dice qué falta, como una llave o un token que no tienen su forma. Corrígelo y vuelve a ejecutarlo: lo que ya hizo no se repite. Si el error no es suyo, por ejemplo de `apt-get`, copia al agente las últimas líneas, sin ningún secreto. Uno de `apt-get` que dice `Could not get lock /var/lib/dpkg/lock-frontend` es de las actualizaciones automáticas, que pueden estar instalando justo después de comprar o reinstalar el VPS: espera unos minutos y repítelo.

## La orden `cuenta`

Desde la mudanza, la orden `cuenta` de la API (ADR-0019 §3; [runbook de la API](runbook-api.md)) corre en el VPS, no en la consola de Render (ADR-0028 §7). La ejecutas tú por SSH, con tu usuario:

```sh
sudo /usr/local/lib/buoh-produccion/cuenta.sh restablecer <tu-usuario>
```

`alta` es igual. `cuenta.sh` la corre como `buoh-api`, con las variables y las credenciales de su unidad, y el enlace sale solo en tu terminal: no queda en el diario. El agente no la ejecuta ni lee su salida. El enlace es `https://<IPv4>/enlace/#<token>` y vale 15 minutos.

## Borrar

Borra todo lo de producción, por ejemplo si Deriv termina la relación (ADR-0018 §7). No se puede deshacer, así que lo decides tú. Antes del día 8, sigue también «Borrar» del [runbook de ingesta](runbook-ingesta-de-datos.md#borrar) para lo que sigue en Render.

1. En Cloudflare, quita las reglas de bloqueo de `buoh-captura` (runbook de ingesta, «Borrar», paso 1) y las de `buoh-copias` (`copias-wal` y `copias-carpetas`). Las copias guardan los logs borrados por la retención hasta 14 días más (ADR-0028 §9).
2. En el panel de OVHcloud, borra el VPS. Con él se va su copia diaria del disco, que también tiene datos de Deriv.
3. En Cloudflare, vacía y borra `buoh-captura` y `buoh-copias`, y borra los tokens `-vps`, `senales` y `copias`.
4. Borra las vigilancias de Healthchecks.io y, en Kiro, los secretos `BUOH_AGENTE_*`.
5. Avísale al agente, que registra el borrado en un PR.

## Si decides no seguir con la mudanza

Antes de la mudanza, producción sigue entera en Render, y nada de esto la toca, salvo la credencial dueña de Render, que el VPS guarda desde el ensayo. Borrar el VPS la quita de allí, pero sigue valiendo en Render: el agente te recomienda rotarla (paso 5 de «Si alguien ajeno entró»), y decides tú, porque su primera rotación la aplazaste el 2026-11-17 ([decisiones vigentes](../gobierno/decisiones-vigentes.md), «Rotación de la credencial dueña de PostgreSQL»). Para deshacerlo: borra el VPS en el panel de OVHcloud; en Cloudflare, quita las reglas de bloqueo de `buoh-copias` y `buoh-ensayo`, vacíalos y bórralos, y borra los tokens del paso 4; borra las vigilancias de Healthchecks.io y los secretos `BUOH_AGENTE_VPS_*` de Kiro.
