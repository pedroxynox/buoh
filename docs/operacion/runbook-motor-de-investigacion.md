# Runbook del motor de investigación

Los pasos de operación del VPS del motor de investigación ([ADR-0023](../arquitectura/adr/0023-motor-de-investigacion.md) §5, §7, §8 y §9; PR 5d2 de su §14): comprarlo, crear el bucket `buoh-investigacion` y sus cuatro tokens, la credencial del motor, la alerta de presupuesto, prepararlo, el diagnóstico, y cómo parar, reconstruir, rotar y borrar. Solo el propietario entra en el VPS; el agente no recibe ningún acceso a él, y lee lo que el motor deja en `buoh-investigacion` con su token de solo lectura. Ninguna credencial pasa por el chat ni por Git.

Lo que corre en el VPS está en [`infra/vps-investigacion/`](../../infra/vps-investigacion/): el script `preparar.sh`, las unidades de systemd y la regla de polkit (precisión del PR 5d1 de ADR-0023 §14). La primera preparación en un VPS de verdad se hizo con el agente, paso a paso, el 2026-12-05 («La primera preparación», en el paso 9).

## Antes de empezar

- **El PR 5d2 está fusionado**, y el agente te dice qué commit de `main` instalar: el último, con CI en verde.
- **La verificación en dos pasos** en OVHcloud, Cloudflare, Render y GitHub. Quien entre en la cuenta de OVHcloud puede reinstalar el VPS y abrir su consola; quien fusione en `main`, decide el código del VPS (ADR-0023 §8 y §9).
- **El gasto.** Desde la compra, OVHcloud cobra el VPS cada mes; lo demás cabe en lo que ya se paga (ADR-0023 §12).

Los pasos suman alrededor de hora y media, más lo que tarde OVHcloud en entregar el VPS. Los pasos 1 a 4 los haces tú, y le mandas al agente la captura del paso 3. El 5 sigue en una sesión nueva de Kiro, y desde ahí vas con el agente.

## 1. La llave SSH (unos 5 minutos)

En tu PC, en **PowerShell**:

```powershell
ssh-keygen -t ed25519 -C buoh-vps
```

Acepta el archivo que propone y escribe una **frase de paso**: sin ella, quien copie el archivo entra en el VPS. La llave pública es `C:\Users\<tu usuario>\.ssh\id_ed25519.pub`; ábrela con el Bloc de notas para copiarla en el paso 2. La privada, `id_ed25519`, no sale nunca de tu PC.

## 2. Comprar el VPS (unos 15 minutos)

En [ovhcloud.com](https://www.ovhcloud.com), con tu cuenta y su verificación en dos pasos:

1. Elige el **VPS-2**, pagado **mes a mes** (sin compromiso), en el datacenter de **Beauharnois** (Canadá), no en una *Local Zone*. Si no hay existencias, en **Gravelines** (Francia). Si en una semana no hay en ninguno de los dos, díselo al agente (ADR-0023 §8).
2. Sistema: **Ubuntu 26.04 LTS**. En la llave SSH, pega tu llave pública del paso 1. Si la compra no la pide, como el 2026-12-05, ponla después reinstalando el VPS desde su panel de OVHcloud, con Ubuntu 26.04 LTS y tu llave.
3. Cuando OVHcloud lo entregue, anota de su panel la **IPv4** y la **IPv6** del VPS. No son secretas, pero no van a Git: las das a la API en el paso 6.
4. Entra una vez para comprobar la llave, desde PowerShell: `ssh ubuntu@<IPv4>`. Pide tu frase de paso. Sal con `exit`.

## 3. El bucket `buoh-investigacion` (unos 10 minutos)

En [dash.cloudflare.com](https://dash.cloudflare.com), **R2 Object Storage**:

1. **Create bucket**, con el nombre `buoh-investigacion` y, en **Location**, **Eastern North America (ENAM)**, sin jurisdicción. Deja la clase **Standard** y no lo hagas público (como `buoh-captura`, runbook de ingesta, «Preparar»).
2. En el bucket, **Settings**, tarjeta **Bucket lock rules**, **Add rule**, tres veces (ADR-0023 §7). Cada prefijo, con su barra final:

   | Nombre | Prefijo | Retención |
   |---|---|---|
   | `permanente-indefinido` | `permanente/` | la que no vence nunca (*indefinitely*) |
   | `temporal-30-dias` | `temporal/` | 30 días |
   | `estado-7-dias` | `estado/` | 7 días |

3. En la misma página, tarjeta **Object lifecycle rules**, **Add rule**, dos veces: `temporal-31-dias`, con el prefijo `temporal/`, que borra los objetos a los 31 días; y `estado-8-dias`, con el prefijo `estado/`, que los borra a los 8 días. `permanente/` no tiene ninguna.
4. Pulsa **Save changes** y manda al agente una captura de las dos tarjetas.

## 4. La alerta de presupuesto (unos 5 minutos)

Un token del VPS filtrado no puede reescribir ni borrar nada, pero sí llenar el bucket de objetos que se cobran (ADR-0023 §7). En Cloudflare, **Manage Account**, **Billing**, **Billable Usage**, **Create budget alert**: nombre `buoh`, umbral de unos **25 USD**, por encima de lo que la cuenta paga cada mes (lo ves en esa misma página), y tu correo. Si Cloudflare ya creó una de 10 USD, cámbiala a esa cifra. Solo avisa: no para nada ([Cloudflare: budget alerts](https://developers.cloudflare.com/billing/manage/budget-alerts/)).

## 5. El token del agente y el filtro por direcciones (unos 15 minutos y una sesión nueva de Kiro)

Cloudflare documenta que un token con un filtro por direcciones (**Client IP Address Filtering**, «Is in») solo vale desde ellas ([Cloudflare: restrict tokens](https://developers.cloudflare.com/fundamentals/api/how-to/restrict-tokens)), pero su documentación de R2 no dice si lo aplica a las peticiones S3 ([Cloudflare: R2 authentication](https://developers.cloudflare.com/r2/api/tokens/)). Se comprueba una vez con el token del agente, antes de crear los del VPS (ADR-0023 §7).

El 2026-12-05 el propietario decidió no hacer esta comprobación ([decisiones vigentes](../gobierno/decisiones-vigentes.md), «Tokens del VPS sin filtro por direcciones»). Desde entonces, de este paso solo se hacen los puntos 1 a 3, y los tokens del VPS van sin el filtro. Lo que sigue, desde el punto 4, vale solo si un día se hace la comprobación: entonces, en el punto 1, el token lleva en **Client IP Address Filtering** **Is in** con `192.0.2.1/32`, una dirección reservada para ejemplos que no usa nadie.

1. En **R2 Object Storage**, **Account Details**, **Manage** junto a **API Tokens**, **Create Account API token**: nombre `agente-investigacion`, permiso **Object Read only**, **Apply to specific buckets only** con `buoh-investigacion`, **TTL** *Forever*, sin nada en **Client IP Address Filtering**.
2. En Kiro Web, **Settings → Sandbox → Secrets**, guarda dos secretos: `BUOH_AGENTE_INVESTIGACION_S3_ACCESS_KEY_ID` y `BUOH_AGENTE_INVESTIGACION_S3_SECRET_ACCESS_KEY`, con sus valores. El endpoint es el de `BUOH_AGENTE_S3_ENDPOINT`, de la misma cuenta.
3. Abre una sesión nueva de Kiro, que es la que ve los secretos nuevos, y dile al agente que siga este paso.
4. **El agente** lista `estado/` con ese token (abajo, «El diagnóstico», con `estado/` vacío). Si R2 lo rechaza (`storage_rejected`), el filtro vale para R2.
5. **Tú** quitas el filtro del token: en **Manage Account**, **API Tokens**, el menú **...** de `agente-investigacion`, **Edit**, borras la regla y guardas. Si Cloudflare no te deja editarlo, bórralo, créalo otra vez sin el filtro, cambia los dos secretos de Kiro y abre otra sesión.
6. **El agente** lista otra vez: ahora tiene que responder, con 0 objetos.

Si en el punto 4 R2 lo rechaza y en el 6 responde, los dos tokens del VPS llevan el filtro con sus direcciones (paso 8). Si en el 4 responde, el filtro no vale para R2: los tokens del VPS van sin él, y el agente lo registra en un PR. Cualquier otro resultado se lo pasas al agente antes de seguir. Un rango IPv6 más amplio que una dirección (`/48` o `/64`) dio errores 500 en R2 según un usuario de su [foro](https://community.cloudflare.com/t/r2-s3-api-500-errors-when-using-ipv6-ranges-in-client-ip-address-filtering/582439), así que se usa cada dirección sola: `/32` la IPv4 y `/128` la IPv6.

## 6. La API: su token y las direcciones del VPS (unos 10 minutos)

1. En Cloudflare, crea el token `api-investigacion`, como en el paso 5: permiso **Object Read only**, solo para `buoh-investigacion` y **TTL** *Forever*. La API corría en Render, con direcciones que cambian.
2. En el VPS de producción, por SSH con tu usuario, guarda cada valor como credencial cifrada, sin tocar las demás. Cada orden pide el valor sin mostrarlo en pantalla, como `preparar.sh`: pégalo y pulsa **Enter**.

   ```sh
   sudo bash -c 'umask 077; IFS= read -rs -p "Valor: " v; echo >&2; printf %s "$v" | systemd-creds encrypt --with-key=auto --name= - /etc/buoh-produccion/credenciales/r2-api-investigacion-id.cred'
   sudo bash -c 'umask 077; IFS= read -rs -p "Valor: " v; echo >&2; printf %s "$v" | systemd-creds encrypt --with-key=auto --name= - /etc/buoh-produccion/credenciales/r2-api-investigacion-secreto.cred'
   sudo bash -c 'umask 077; IFS= read -rs -p "Valor: " v; echo >&2; printf %s "$v" | systemd-creds encrypt --with-key=auto --name= - /etc/buoh-produccion/credenciales/api-motor-ips.cred'
   sudo systemctl restart buoh-api
   ```

   | Credencial | Variable | Valor |
   |---|---|---|
   | `r2-api-investigacion-id` | `BUOH_API_INVESTIGACION_S3_ACCESS_KEY_ID` | el **Access Key ID** de `api-investigacion` |
   | `r2-api-investigacion-secreto` | `BUOH_API_INVESTIGACION_S3_SECRET_ACCESS_KEY` | su **Secret Access Key** |
   | `api-motor-ips` | `BUOH_API_MOTOR_IPS` | la IPv4 y la IPv6 del VPS del motor, separadas por una coma, sin espacios ni `/` |

   Es lo mismo que hace `preparar.sh` con cada una (`pedir` y `cifrar`), salvo que no comprueba la forma del valor; pero `preparar.sh --credenciales` volvería a pedir también los demás tokens de R2 y las Ping URL, y no reinicia `buoh-api`, que solo lee sus credenciales al arrancar. El endpoint y la región son los del token `api` (ADR-0023 §5 y §7). Hasta la mudanza, estas tres eran variables de `buoh-api` en Render, que `render-datos.yaml` nombraba con `sync: false`.
3. Si `buoh-api` no arranca tras el reinicio, `journalctl -u buoh-api -n 20` muestra `api_config_error` con el nombre de la variable que no vale, como una dirección mal copiada. Repite su orden del paso 2 con el valor bueno y vuelve a reiniciar. Mientras tanto, la web no responde. Una clave de `api-investigacion` mal pegada no impide arrancar: compruébalo en la sección Laboratorio, que muestra el motor solo si la API lee `buoh-investigacion`.

## 7. La credencial del motor (unos 5 minutos)

En el VPS de producción, por SSH con tu usuario (runbook de producción en el VPS, «La orden `cuenta`»):

```sh
sudo /usr/local/lib/buoh-produccion/cuenta.sh motor crear <tu-usuario>
```

Con tu usuario, sin los signos `<` y `>`. Escribe una línea con el **identificador** de tu cuenta, que no es secreto, y en la siguiente la **credencial del motor**, `buoh_motor_…`, que solo sale esa vez. Deja la terminal abierta hasta el paso 8, que pide las dos. Crear otra anula la anterior (ADR-0023 §5).

## 8. Preparar el VPS (unos 30 minutos)

Desde PowerShell, `ssh ubuntu@<IPv4>`, y en el VPS, con el commit que te dio el agente:

```sh
git clone https://github.com/pedroxynox/buoh.git
cd buoh
git checkout <commit>
sudo infra/vps-investigacion/preparar.sh
```

El script instala lo que necesita y deja SSH solo con llave y el cortafuegos con solo SSH. Después pide estos datos, los secretos sin mostrarlos (en la terminal de Windows, pega con el botón derecho):

1. el **identificador** de la cuenta, del paso 7;
2. el **endpoint de R2**: el valor de `BUOH_API_S3_ENDPOINT`, en **Environment** de `buoh-api`;
3. el **origen de la API**: `https://buoh-api.onrender.com` o, desde la mudanza de producción al VPS, `https://<IPv4 del VPS de producción>` («Cambiar el origen de la API»);
4. la **credencial del motor**, del paso 7;
5. el **Access Key ID** y la **Secret Access Key** de `motor-lectura`, y después los de `motor-investigacion`. Créalos en Cloudflare justo antes de pegarlos, como en el paso 5, con **TTL** *Forever* y sin el filtro por direcciones (paso 5):

   | Token | Permiso | Bucket |
   |---|---|---|
   | `motor-lectura` | **Object Read only** | `buoh-captura` |
   | `motor-investigacion` | **Object Read & Write** | `buoh-investigacion` |

Las guarda cifradas con `systemd-creds`; si el VPS no tiene TPM, lo dice, y la clave queda en su disco, que solo lee `root` (ADR-0023 §8). Después arma la versión y pasa sus pruebas, sin red, unos 15 minutos, y termina con una línea que empieza por `preparar.sh: listo, con la versión`. Díselo al agente.

Repetirlo no rompe nada, y no vuelve a pedir la configuración ni las credenciales que ya están, salvo con `--configuracion` o `--credenciales`.

## 9. Comprobar (lo hace el agente)

1. Le pides al VPS un diagnóstico (abajo) y el agente lo lee: `buoh-motor.service` en `active`, la versión actual es el commit instalado, `buoh-motor-actualizar.timer` y `buoh-backtest.path`, en `active`, y la sonda de `motor-lectura`, en `denied`. La de `motor-investigacion` da `no_object` mientras `permanente/` está vacío; con el primer informe semanal, tiene que dar `locked`. Con otro valor, como `accepted` (`motor-lectura` puede escribir o, en la de `permanente/`, el objeto listado ya no estaba y la sonda dejó uno vacío) o `not_locked` (falta la regla de `permanente/`), el agente te dice qué revisar en Cloudflare antes de seguir.
2. El agente lee el estado del motor (`ResearchEngineStatus`, en `estado/estados/` desde el PR 6a de ADR-0023 §14, y antes en `estado/`), que se escribe cada hora: su búsqueda en curso y ningún error que se repita.
3. En la sección **Auditoría** de la web ves «Búsqueda del motor registrada» y ninguna fila de peticiones del motor rechazadas.

### La primera preparación

El 2026-12-05 el propietario compró el VPS-2 en Gravelines, mes a mes, con Ubuntu 26.04 LTS, por R$ 54,30 al mes, que OVHcloud cobra en euros, así que cambia con el tipo de cambio. La compra no pidió la llave SSH, y la puso reinstalando el VPS desde el panel (paso 2). Hizo los pasos 1 a 8, del 5 solo los puntos 1 a 3, con `agente-investigacion` sin el filtro. Con `ddc1dcf` el motor no arrancaba; el PR #200 lo arregló (precisión de la primera preparación del VPS en ADR-0023 §14), y el propietario volvió a correr `preparar.sh` con `d0dd2c2`.

El agente leyó el diagnóstico de las 06:23 UTC: cumple el punto 1. Los puntos 2 y 3 no se cumplían todavía: el motor no tenía ninguna búsqueda en curso, su estado de las 07:22 UTC llevaba 8 `api_rejected`, y la Auditoría no tenía ninguna búsqueda registrada ni peticiones del motor rechazadas. Antes de componer una búsqueda, el motor pide a la API la lista de datasets (`GET /api/v1/investigacion/datasets`), y la reintenta mientras la API responde con un error suyo. La consulta de PostgreSQL de esa lista no cabía en los 10 s del pool de `buoh-api`: leída con `buoh_agente`, su parte que busca la última verificación de cada dataset pasó de los 30 s del rol y se canceló. Sin esa lista, el motor no busca. Desde el PR #202, la consulta cabe en ese plazo y da el mismo resultado (las cifras, en su descripción). Con ese PR desplegado en `buoh-api`, el motor recibió la lista el 2026-12-05.

Con la lista, la API rechazó además las búsquedas que componen las entradas sin final fijo de la agenda, hasta que terminara la verificación de la historia de R_100 ([evidencia de F2.5b](evidencia-mercados-f2-5b.md), «Lo descargado: la historia»; terminó el 2026-12-11 a las 19:36 UTC, «Las comprobaciones del 2026-12-14»): el 2026-12-05, en `buoh_datasets` estaba verificada hasta el 2026-05-25, y las búsquedas de la agenda piden 122 días seguidos hasta la captura en vivo. El estado del motor lo cuenta como `api_rejected`; que sea `datasets_not_covered` se deduce, porque el estado solo guarda códigos. Las cifras están en la descripción del PR que registra esta preparación y en la del que registra la primera búsqueda.

Por eso la agenda empezó con una búsqueda de final fijo, del 2026-02-13 al 2026-06-15, dentro de la historia ya verificada, que no espera a que termine su verificación ([decisiones vigentes](../gobierno/decisiones-vigentes.md), «Primera búsqueda del motor con final fijo»). El 2026-12-06 a las 03:56 UTC, leída con `buoh_agente`, la historia estaba verificada hasta el 2026-06-16T11:59:58Z, y las reglas de la API daban esa serie con los datasets de producción (las cifras, en la descripción del PR que la añade). Las demás entradas siguen rechazadas hasta que la historia esté verificada entera. Después de su búsqueda, la entrada de final fijo salió de la agenda con el PR #222 ([ADR-0023](../arquitectura/adr/0023-motor-de-investigacion.md) §14, precisión de la búsqueda con final fijo): hasta que termine esa verificación, el motor no busca.

El VPS no instaló solo la versión con esa entrada, la de `5ced25d`, la fusión del PR #209. Su actualizador estaba detenido desde el 2026-12-05: CI falló en `9a7f773`, la fusión del PR #206, por la prueba de Argon2id, que pasó del límite de 5 s de Vitest y desde el PR #211 tiene 30 s ([ADR-0019](../arquitectura/adr/0019-api-cuentas-y-auditoria.md) §13), y lo rechazó con `checks_not_passed`. El 2026-12-06 el propietario lo destrabó con `preparar.sh` desde `5ced25d`, con CI en verde («Parar y volver a arrancar»). El motor arrancó con esa versión y la API registró la búsqueda de final fijo: su estado la tiene en curso, y la Auditoría muestra «Búsqueda del motor registrada». Se cumplen los puntos 2 y 3. Las horas y las cifras están en la descripción del PR que registra la primera búsqueda.

## El diagnóstico

Cuando el agente te lo pida, en el VPS:

```sh
sudo systemctl start buoh-motor-diagnostico
```

Deja en `estado/` un informe (`ResearchEngineDiagnostic`, [contratos de dominio](../arquitectura/contratos-de-dominio.md), «Investigación»): las versiones, el estado de cada unidad del motor, el disco, la memoria, la última actualización y dos sondas de ADR-0023 §13, que comprueban que `motor-lectura` no puede borrar en `buoh-captura` y que `motor-investigacion` no puede reescribir `permanente/`, sin cambiar ningún objeto que existe. Nunca lleva variables del entorno, líneas de comandos, credenciales, direcciones ni mensajes. Corre con el usuario del motor y sus dos tokens de R2, sin la credencial del motor. Si falla, `journalctl -u buoh-motor-diagnostico -n 20` muestra su código o su motivo, que le pasas al agente.

**El agente** lo lee con su token, desde `research/python`, con su entorno instalado (`uv sync --locked`), sin mostrar los secretos:

```sh
.venv/bin/python - <<'FIN'
import json, os
from buoh_research import storage
from buoh_research.contracts import load_validator
from buoh_research.diagnostic import diagnostic_rule_errors
cliente = storage.s3_client(os.environ["BUOH_AGENTE_S3_ENDPOINT"],
    os.environ["BUOH_AGENTE_INVESTIGACION_S3_ACCESS_KEY_ID"],
    os.environ["BUOH_AGENTE_INVESTIGACION_S3_SECRET_ACCESS_KEY"])
bucket = storage.ResearchBucket(cliente, "buoh-investigacion")
try:
    objetos = sorted(bucket.list_prefix("estado/", delimiter=True), key=lambda o: o.modified_ms, reverse=True)
except storage.StorageUnavailableError as error:
    raise SystemExit(error.code)
print(len(objetos), "objetos en estado/")
validar = load_validator("research-engine-diagnostic")
for objeto in objetos[:200]:
    try:
        documento = json.loads(bucket.get(objeto.key, 1024 * 1024))
    except (ValueError, storage.ObjectReadError):
        continue
    except storage.StorageUnavailableError as error:
        raise SystemExit(error.code)
    if not validar.errors(documento) and not diagnostic_rule_errors(documento):
        print(objeto.key, json.dumps(documento, indent=1))
        break
FIN
```

Con `delimiter=True` lista solo la raíz de `estado/`, donde van los diagnósticos, los puntos de control y el registro del ciclo, sin las notas de cada minuto, que son unas 1440 al día ([ADR-0027](../arquitectura/adr/0027-panel-del-motor.md) §3). El estado de cada hora se lee igual, con `list_prefix("estado/estados/")`, `research-engine-status` y `status_rule_errors` de `buoh_research.status`. Desde que el motor corre la versión del PR 6a de ADR-0023 §14, lo escribe en `estado/estados/`, y los informes semanales en `permanente/informes/`, para que la API los encuentre sin leer lo demás. El actualizador instala esa versión, pero una búsqueda en curso sigue con la suya, hasta 48 horas (ADR-0023 §9). Lo escrito antes sigue donde estaba: los estados, en `estado/`, hasta que vencen a los 8 días, y un informe, en `permanente/`, sin vencer. La sección Laboratorio lee solo los prefijos nuevos, así que no muestra un informe escrito antes de que el motor corra esa versión. Del mismo modo, desde que corre la versión del PR 5a de ADR-0027 §9, el motor guarda en `permanente/estrategias/` la definición de cada finalista antes de registrar sus repeticiones. Las búsquedas que repitió una versión anterior, como la primera, y la que esté en curso al instalarla no tienen las suyas, y, desde el PR 5b, la vista de las 5 finalistas dice que sus reglas no están guardadas (ADR-0027 §6, «Las 5 finalistas»).

La nota de cada minuto (`ResearchEngineNote`, desde el PR 1b de ADR-0027 §9) se lee igual, con `research-engine-note` y `note_rule_errors` de `buoh_research.note`, desde la carpeta de su hora UTC: `list_prefix("estado/notas/2026-12-20T14/")`, por ejemplo, tiene como mucho unas 60. Dice la fase de la búsqueda, su presupuesto, la agenda, las muestras de cada hora y, en `main`, el último aviso del proceso principal y hasta cuándo puede tardar el siguiente: si una nota reciente tiene un aviso que pasó de ese plazo y de sus 5 minutos, el proceso principal está colgado aunque las notas sigan llegando.

La medición de las velas de [ADR-0033](../arquitectura/adr/0033-busquedas-en-velas-hasta-shadow.md) §7, desde el PR 1b de su §9 (la del 2027-01-01, en su [evidencia](evidencia-medicion-de-las-velas.md)), se lee igual, con `list_prefix("permanente/mediciones/velas/")`: es un solo objeto, con el SHA-256 de su JCS por nombre, que se comprueba antes de usarlo, y `measurement_errors` de `buoh_research.candle_measurement` ([contratos de dominio](../arquitectura/contratos-de-dominio.md), «La medición de las velas»). Mientras el motor mide, la nota no tiene una fase propia, sigue con las de la última búsqueda y el aviso sigue llegando; un fallo de la medición sale en `errors` del estado con su código, y el motor no la repite hasta que vuelve a arrancar; sin ninguna definición de finalista con la que medir no es un fallo, y la vuelve a intentar entre las búsquedas siguientes (ADR-0023 §14, precisión del PR de las cotizaciones con ceros finales). Esa espera no sale en el estado ni en la nota: se reconoce porque hay una búsqueda del oro en velas de la 1.1.0 con su resumen en el registro, `permanente/mediciones/velas/` sigue vacío y ninguna de esas búsquedas tiene definiciones en `permanente/estrategias/`, cuyo `origin.search_id` es el de la búsqueda. Si el actualizador deja lista otra versión mientras mide, la medición para sin contar un fallo, y la vuelve a empezar la nueva.

La confirmación en ticks de [ADR-0033](../arquitectura/adr/0033-busquedas-en-velas-hasta-shadow.md) §1 a §4, desde el PR 4b de su §9, se reconoce en la nota: su búsqueda es la del oro en velas que confirma, con tres fases, `registration`, `summary` y `confirmation`, y el aviso sigue llegando cada minuto mientras mide. El motor la corre entre dos búsquedas, antes de la siguiente de la agenda, de la más antigua a la más nueva, también de las resumidas antes de tenerla; escribe en `permanente/` la copia de sus listas y, en `permanente/estrategias/`, la versión en ticks de cada finalista, y la API guarda su especificación y su resumen. Lo que guarda el motor para seguirla tras un reinicio está en el disco del VPS, en `confirmaciones/` de su carpeta de estado, no en R2. Mientras mide, hasta su tope de 12 horas, la versión del motor no cambia (ADR-0023 §9): `preparar.sh` o un commit nuevo instalado a mano en ese tiempo la dejan sin terminar, porque otra versión no la sigue y la API no deja registrar otra confirmación de la misma búsqueda (`already_confirmed`).

## Si algo falla al preparar

- `preparar.sh` para con una línea que empieza por `preparar.sh:`. Pásasela al agente: dice qué falta, sin ningún secreto.
- Si fallan las pruebas: `journalctl -u buoh-motor-probar -u 'buoh-motor-compilar@*' -n 200`, y se lo pasas al agente. El motor no arranca con una versión que no pasó sus pruebas.
- Si SSH deja de dejarte entrar, por ejemplo tras cerrar SSH a solo llaves, entra por el **modo de rescate** (*rescue*) del VPS en el panel de OVHcloud, que te manda sus datos por correo, y sigue lo que te diga el agente.

## Cambiar una unidad del VPS

El actualizador del motor instala las versiones del código, pero no lo que cambia en `infra/vps-investigacion/`: las unidades de systemd, la regla de polkit y los scripts. Eso lo instala `preparar.sh` desde tu clon. Cuando el agente te diga que un PR fusionado cambia algo de ahí, por ejemplo `buoh-motor-compilar@.service` desde el PR de la compilación de uno en uno, entra en el VPS del motor con `ssh ubuntu@<IPv4>` y, con el commit de la fusión que te dé el agente (no el de la rama del PR: el actualizador se detendría con `not_first_parent_descendant`):

```sh
cd ~/buoh
git fetch
git checkout <commit>
sudo infra/vps-investigacion/preparar.sh
```

No vuelve a pedir la configuración ni las credenciales (paso 8). Detiene el actualizador, arma la versión y pasa sus pruebas con las unidades nuevas, unos 15 minutos, vuelve a arrancar el motor y el actualizador, y termina con `preparar.sh: listo, con la versión`. Sin repetirlo, el actualizador no vuelve a probar un commit que ya falló, aunque cambie la unidad. Una búsqueda en curso sigue desde su último punto de control («Parar y volver a arrancar»). Si falla, sigue «Si algo falla al preparar».

## Parar y volver a arrancar

```sh
sudo systemctl stop buoh-motor buoh-motor-actualizar.timer
sudo systemctl start buoh-motor-actualizar.timer buoh-motor
```

La búsqueda en curso sigue desde su último punto de control (ADR-0023 §6). Reiniciar el VPS también: el motor arranca solo, y las actualizaciones de seguridad lo reinician a las 04:00 UTC cuando hace falta (ADR-0023 §8).

**Si el motor se reinició por un fallo**, `journalctl -u buoh-motor -n 50` lo muestra en una línea que empieza por `buoh-motor:`. Un error de la configuración o de la agenda trae un texto fijo que dice qué falta. Cualquier otro trae la clase del error, su código si lo tiene y, en un error del sistema (`OSError`), su `errno` con su nombre, como `buoh-motor: OSError (errno 28 ENOSPC)`, o `sin errno` si no lo trae; nunca su mensaje, que puede llevar un servidor o un endpoint. La línea de `buoh-motor-diagnostico:` sigue la misma regla. Pásasela al agente.

**Si el estado dice que el actualizador rechazó un commit** (`rejected`), el VPS sigue con su versión y no vuelve a actualizarse solo (ADR-0023 §9). Lo destrabas con el commit que revises con el agente: en el VPS, `cd ~/buoh && git fetch && git checkout <commit>` y `sudo infra/vps-investigacion/preparar.sh`.

**Si una búsqueda repite sus finalistas después de su tope de 48 horas con otra versión instalada**, no corras `preparar.sh` ni reinicies el motor. `preparar.sh` reinicia `buoh-motor`, y al arrancar, una búsqueda que repite sus finalistas solo conserva su versión dentro de su tope (`start.choose_version`): pasado el tope, el motor arranca con la versión actual y solo sigue las búsquedas de su commit (`cycle.Engine._own_running`), así que la repetición queda sin terminar y el registro la abandona tras 8 días sin avanzar (`journal.Journal.prune`). Un reinicio del VPS o un fallo del motor hacen lo mismo. Con la versión nueva ya instalada, también una vuelta que deja la repetición sin terminar por un rechazo de la API, salvo el 422 de `register_backtest`, o de R2: el ciclo sale con `VersionChangedError` (`cycle.Engine.run_round`) y el motor vuelve a arrancar con la versión nueva. Mientras dura una repetición así, destrabas el actualizador sin reiniciar el motor, con los pasos de `version()` de `preparar.sh` sin los de `arrancar()`, como hiciste el 2026-12-28 con `2ddf44e4`:

```sh
sudo systemctl stop buoh-motor-actualizar.timer buoh-motor-actualizar.service buoh-motor-probar.service
sudo runuser -u buoh-actualizador -- env -i PATH=/usr/local/bin:/usr/bin:/bin LANG=C.UTF-8 \
  HOME=/var/lib/buoh-actualizador/hogar /usr/local/lib/buoh-motor/actualizador.sh instalar \
  --raiz /var/lib/buoh-actualizador --commit <commit>
sudo systemctl start buoh-motor-probar.service
readlink /var/lib/buoh-actualizador/actual
sudo systemctl start buoh-motor-actualizar.timer
```

Las pruebas de `buoh-motor-probar` tardan unos 15 minutos, y `readlink` tiene que dar `versiones/<commit>`; si no, la versión no pasó sus pruebas (`journalctl -u buoh-motor-probar -u 'buoh-motor-compilar@*'`). El motor sigue con la versión de su repetición, y la búsqueda siguiente empieza con la nueva (ADR-0023 §9). Así no se instala lo que cambia en `infra/vps-investigacion/`, que solo instala `preparar.sh` («Cambiar una unidad del VPS»).

## Cambiar el origen de la API

En la mudanza de producción al VPS, y si se vuelve atrás, el motor pasa a pedir a otro origen (ADR-0028 §12, paso 4; [runbook de producción en el VPS](runbook-produccion-en-vps.md), «La mudanza»). Desde tu clon en el VPS del motor, con el commit que te diga el agente:

```sh
sudo infra/vps-investigacion/preparar.sh --origen
```

Pide solo el origen, `https://<IPv4 del VPS de producción>` o `https://buoh-api.onrender.com`, sin ruta. Cambia solo `api_origin` en la configuración y reinicia el motor, que lo lee al arrancar: una búsqueda en curso sigue desde su punto de control. Al reconstruir el VPS (abajo), el paso 8 vuelve a pedirlo.

## Reconstruir el VPS o pasar a otro

El VPS no tiene estado propio: lo que importa está en `buoh-investigacion` y en la API (ADR-0023 §8).

1. Compra el nuevo (paso 2; la llave del paso 1 sirve).
2. En el VPS anterior, `sudo systemctl disable --now buoh-motor buoh-motor-actualizar.timer`, que no vuelve a arrancar con el reinicio de las 04:00 UTC; si no responde, apágalo en el panel de OVHcloud. Si siguiera pidiendo, la Auditoría lo mostraría como una petición desde otra dirección, la señal de una credencial filtrada.
3. En el VPS de producción, cambia `api-motor-ips` por las direcciones nuevas y reinicia `buoh-api`, con la tercera orden y la última del paso 6.
4. Crea otra credencial del motor (paso 7), que anula la anterior.
5. Prepara el nuevo (paso 8), con dos tokens nuevos del VPS, sin el filtro por direcciones (paso 5), y con el commit que te diga el agente: el de la búsqueda en curso, para que siga desde su punto de control de `estado/`, salvo tras una sospecha sobre el propio VPS, cuando ya no lo hay («Tras una sospecha sobre el token `motor-investigacion`», punto 1). Una búsqueda de una versión que no está instalada no se sigue (precisión del PR 5c de ADR-0023 §14).
6. Borra en Cloudflare los dos tokens anteriores del VPS, y el VPS anterior en OVHcloud.

## Rotar credenciales

Se rota si una pudo filtrarse o si el agente lo pide. Ninguna pasa por el chat.

- **Las tres del VPS** (la credencial del motor y los tokens `motor-lectura` y `motor-investigacion`). `preparar.sh --credenciales` pide las tres juntas, así que se rotan juntas: crea dos tokens nuevos y otra credencial del motor (paso 7), y en el VPS, desde el commit instalado, que el agente te dice con el diagnóstico (`cd ~/buoh && git fetch && git checkout <commit>`: el actualizador no cambia ese clon, así que sin `git fetch` puede no tener el commit), `sudo infra/vps-investigacion/preparar.sh --credenciales`. Los dos tokens van sin el filtro por direcciones (paso 5). El script repite las pruebas, unos 15 minutos, y vuelve a arrancar el motor. Cuando el agente vea un estado nuevo, borra los dos tokens viejos en Cloudflare.
- **`api-investigacion`**: crea otro token como en el paso 6, guarda sus dos claves con las dos primeras órdenes del paso 6 y reinicia `buoh-api`. Cuando la sección Laboratorio vuelva a mostrar el motor, borra el token viejo en Cloudflare.
- **`agente-investigacion`**: como el token `agente` en el [runbook de ingesta](runbook-ingesta-de-datos.md), «Rotar credenciales», con sus dos secretos de Kiro y una sesión nueva.
- **`BUOH_API_TOKEN_KEY`**, en `buoh-api`: cambiarla anula también la credencial del motor (ADR-0023 §5). En el VPS de producción es `api-token-key`, con la forma que pide `preparar.sh`: 32 bytes en base64 (44 caracteres, el último `=`). Créala en el VPS con `openssl rand -base64 32`, que la muestra solo en tu terminal; guárdala en lugar de la anterior donde guardas la copia de las tres claves (ADR-0028 §8), porque una reconstrucción con la copia vieja anularía la credencial del motor, y borra la pantalla con `clear`. Después, pégala con `sudo bash -c 'umask 077; IFS= read -rs -p "Valor: " v; echo >&2; printf %s "$v" | systemd-creds encrypt --with-key=auto --name= - /etc/buoh-produccion/credenciales/api-token-key.cred'` y reinicia con `sudo systemctl restart buoh-api`. Como en Render, cambiarla cierra también todas las sesiones y anula los enlaces sin usar ([runbook de la API](runbook-api.md), «Rotar credenciales»). Después, rota las tres del VPS.

**Una petición del motor desde otra dirección** aparece en la **Auditoría** como peticiones rechazadas por su dirección: la credencial del motor se filtró (ADR-0023 §5). Anúlala enseguida en el VPS de producción, con `sudo /usr/local/lib/buoh-produccion/cuenta.sh motor revocar <tu-usuario>`, y después rota las tres del VPS.

## Tras una sospecha sobre el token `motor-investigacion`

Quien tenga ese token puede dejar en `estado/` un punto de control con mediciones inventadas o un registro del ciclo falso, y escribir objetos nuevos en `temporal/` y `permanente/`, aunque no puede reescribir ni borrar lo que ya está (precisiones de los PR 4d3a y 4d3b de ADR-0023 §14). El motor busca el punto de control en `estado/` cuando no tiene su copia en el disco, que solo escribe él: al empezar cada búsqueda y al seguirla en un VPS reconstruido, que toma de ahí también el registro. Un registro falso puede hacer que el motor salte búsquedas, que no escriba los informes semanales de unas semanas, que vuelva a escribir los de semanas ya pasadas, o que los escriba con búsquedas, patrones o controles que no son suyos. Esos informes van a `permanente/`, que no vence. Por eso:

1. **Si sospechas del propio VPS**, no rotes en él: apágalo en el panel de OVHcloud, anula la credencial del motor (`motor revocar`, arriba) y borra sus dos tokens. El VPS nuevo se prepara pasado el plazo del punto 3, y empieza sin el registro ni los puntos de control, que ya vencieron: la búsqueda en curso no sigue desde su punto de control, y los informes semanales de esos días no se escriben.
2. **Si no**, rota enseguida las tres del VPS (arriba) y borra los dos tokens viejos en cuanto termine `preparar.sh`, sin esperar al estado nuevo.
3. No reconstruyas el VPS hasta 9 días después de borrar los tokens viejos: la regla de ciclo de vida borra cada objeto de `estado/` a los 8 días, y Cloudflare dice que suele tardar menos de un día más ([Cloudflare: object lifecycles](https://developers.cloudflare.com/r2/buckets/object-lifecycles/)). Así ya no queda nada de lo que se pudo escribir con el token viejo.
4. Dile al agente desde cuándo pudo estar filtrado. El agente lo registra en un PR, con las búsquedas que empezaron o siguieron desde esa fecha hasta 9 días después del borrado, que tú ves en la **Auditoría**. Nada de lo que se escribió en `buoh-investigacion` en esas fechas, tampoco los informes semanales, es evidencia: una finalista solo se congela después de repetirla `apps/backtest`, con la paridad en `match` en el entrenamiento y la validación (ADR-0023 §3 y §6; ADR-0024 §10), y una medición inventada no la pasa.

## Borrar

Borra el motor y su VPS, no la captura ni la API. No se puede deshacer, así que lo decide el propietario.

1. En el VPS de producción, `sudo /usr/local/lib/buoh-produccion/cuenta.sh motor revocar <tu-usuario>` (runbook de producción en el VPS, «La orden `cuenta`»).
2. En el VPS, `sudo systemctl disable --now buoh-motor buoh-motor-actualizar.timer buoh-backtest.path`. Después, en OVHcloud, da de baja el VPS.
3. Avísale al agente, que prepara un PR que quita de `buoh-api.service` y de `preparar.sh` las tres credenciales del motor (`api-motor-ips` y las dos `r2-api-investigacion-*`). Cuando lo fusiones, instálalo con `sudo infra/vps-produccion/preparar.sh` desde ese commit: el actualizador no instala lo de `infra/vps-produccion/` (runbook de producción en el VPS, «El actualizador»). Después borra sus tres archivos `.cred` en `/etc/buoh-produccion/credenciales/`; antes, `buoh-api` todavía los carga y no arrancaría sin ellos.
4. En Cloudflare, borra los cuatro tokens (`motor-lectura`, `motor-investigacion`, `api-investigacion` y `agente-investigacion`), y en Kiro, los dos secretos `BUOH_AGENTE_INVESTIGACION_*`.
5. El bucket guarda en `permanente/` los informes semanales, en `permanente/informes/` desde el PR 6a de ADR-0023 §14, las listas de las búsquedas con finalistas, las repeticiones de sus finalistas y, desde el PR 5a de ADR-0027 §9, sus definiciones, en `permanente/estrategias/`, sin vencimiento. Para borrarlo, quita antes sus tres reglas de bloqueo: con alguna puesta, Cloudflare no deja vaciarlo. Después, **Empty Bucket** y bórralo.
6. Avísale al agente, que registra el borrado en un PR.
