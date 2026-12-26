#!/bin/bash
# La herramienta de la mudanza de producción de Render al VPS (ADR-0028 §12; PR 3 de su §15): copia
# la base de Render, o algunos de sus esquemas, a una base del VPS; compara cada tabla por filas y
# por hash; retiene el cerrojo; y arma y para el ensayo.
#
#   mudanza.sh claves                            los bloqueos del cerrojo, con su clave
#   mudanza.sh esquemas                          root: los esquemas de Render, por grupo y tipo
#   mudanza.sh copiar <base> [esquema...]        root: de Render a <base> esos esquemas, o entera
#                                                solo a buoh_ensayo
#   mudanza.sh comparar <origen> <base> [esquema...]
#                                                root: cada tabla de <origen> (render o una base del
#                                                VPS) frente a <base>
#   mudanza.sh quitar <base> <esquema...>        root: quita de <base> esquemas que Render ya borró
#   mudanza.sh sesiones                          root: las sesiones de buoh abiertas en Render, por rol
#   mudanza.sh devolver <esquema...>             root: de la base buoh del VPS a Render, para volver
#                                                atrás (§13), con el cerrojo en el VPS
#   mudanza.sh latidos                           root: el primer latido del ensayo (solo buoh_ensayo)
#   mudanza.sh ensayo arrancar|parar|borrar      root: los servicios y la base del ensayo
#   mudanza.sh unidad-ensayo <unidad>            la unidad del ensayo que sale de una de producción
#   mudanza.sh cerrojo render|vps                buoh-cerrojo@.service: retiene los bloqueos
#
# <base> es buoh, la de producción, o buoh_ensayo. Copiar y quitar se niegan mientras corre en el VPS
# algo que escribe en esa base. La credencial dueña de Render (render-dueno, que guarda preparar.sh
# --render) llega a psql y a pg_dump por el entorno, nunca como argumento. Sus errores pueden llevar
# el servidor, que es secreto: van a REGISTRO, que solo lee root, y aquí solo sale su código.
set -euo pipefail
umask 077

readonly CREDENCIALES=/etc/buoh-produccion/credenciales
readonly REGISTRO=/var/log/buoh-mudanza.log
readonly UNIDADES=/etc/systemd/system
readonly EFIMERAS=/run/systemd/system
readonly ENSAYO=buoh_ensayo
# La fuente de la captura (DERIV_SOURCE) y las secuencias de LOG_SEQUENCES, con la raíz de sus
# esquemas (apps/market-data-worker/src/successive-logs.ts). R_100 usa la clave de la fuente.
readonly FUENTE=deriv_options
readonly SECUENCIAS=(
  R_100:buoh_log_:vivo
  frxXAUUSD:buoh_frxxauusd_log_:vivo
  lotes_horarios:buoh_lotes_horarios_log_:lotes
  lotes_cotizaciones:buoh_lotes_cotizaciones_log_:lotes
  lotes_velas:buoh_lotes_velas_log_:lotes
  lotes_historia_r_100:buoh_lotes_historia_r_100_log_:lotes
  lotes_historia_frxxauusd:buoh_lotes_historia_frxxauusd_log_:lotes
  lotes_historia_velas:buoh_lotes_historia_velas_log_:lotes
  lotes_historia_horarios:buoh_lotes_historia_horarios_log_:lotes
  lotes_historia_horarios_b:buoh_lotes_historia_horarios_b_log_:lotes
)
# Lo que escribe en la base del VPS: copiar o quitar con algo de esto en marcha mezclaría escritores.
# Desde el PR 4 de ADR-0026 §13, también el motor de señales, que escribe en buoh_senales.
readonly ESCRITORES_BUOH=(buoh-ingesta@1.service buoh-ingesta@2.service buoh-operaciones.service
  buoh-operaciones.timer buoh-api.service buoh-senales@1.service buoh-senales@2.service)
readonly ESCRITORES_ENSAYO=(buoh-ensayo-ingesta.service buoh-ensayo-operaciones.service
  buoh-ensayo-operaciones.timer buoh-ensayo-api.service)
# El formato de cada valor en el texto de una fila: el mismo en Render y en el VPS.
readonly SESION="SET TimeZone = 'UTC'; SET DateStyle = 'ISO, YMD'; SET IntervalStyle = 'postgres';
SET extra_float_digits = 1; SET bytea_output = 'hex';"

aviso() {
  printf 'mudanza.sh: %s\n' "$*" >&2
}

fallo() {
  aviso "$*"
  exit 1
}

como_root() {
  [ "$(id -u)" -eq 0 ] || fallo "ejecútalo con sudo."
}

nombre_valido() {
  # $1: un nombre de base o de esquema, sin comillas que lo protejan.
  [[ $1 =~ ^[a-z_][a-z0-9_]{0,62}$ ]] || fallo "«$1» no es un nombre de base o de esquema."
}

base_valida() {
  case $1 in
    buoh | "$ENSAYO") ;;
    *) fallo "la base es buoh o $ENSAYO." ;;
  esac
}

clave() {
  # La clave de pg_try_advisory_lock de un nombre: los 8 primeros bytes de su SHA-256, como entero
  # de 64 bits con signo (sourceLockKey y sequenceLockKey en source-lock.ts). La aritmética de bash
  # es de 64 bits con signo, así que 16#… da el mismo número.
  local hex
  hex=$(printf '%s' "$1" | sha256sum | cut -c1-16)
  printf '%d' "$((16#$hex))"
}

claves() {
  local secuencia nombre
  for secuencia in "${SECUENCIAS[@]}"; do
    nombre=${secuencia%%:*}
    if [ "$nombre" = R_100 ]; then
      printf '%s %s\n' "$nombre" "$(clave "buoh:source-log:$FUENTE")"
    else
      printf '%s %s\n' "$nombre" "$(clave "buoh:source-log:$FUENTE:$nombre")"
    fi
  done
}

render_entorno() {
  # La credencial dueña de Render, su «External Database URL», a las variables de libpq. $1: el
  # archivo descifrado, o vacío para descifrarla aquí (root).
  local url
  if [ -n "${1:-}" ]; then
    url=$(<"$1")
  else
    url=$(systemd-creds decrypt --name= "$CREDENCIALES/render-dueno.cred" -) ||
      fallo "falta la credencial dueña de Render: preparar.sh --render."
  fi
  local forma='^postgres(ql)?://([A-Za-z0-9_]+):([A-Za-z0-9]+)@([A-Za-z0-9.-]+)(:([0-9]+))?/([A-Za-z0-9_]+)$'
  [[ $url =~ $forma ]] || fallo "la credencial dueña de Render no tiene su forma."
  export PGUSER=${BASH_REMATCH[2]} PGPASSWORD=${BASH_REMATCH[3]} PGHOST=${BASH_REMATCH[4]}
  export PGPORT=${BASH_REMATCH[6]:-5432} PGDATABASE=${BASH_REMATCH[7]}
  # verify-full, como el agente desde el PR 7b de ADR-0018 §9, que validó el certificado de la
  # dirección externa con las autoridades de Node; aquí, con las del sistema, que el ensayo comprueba.
  export PGSSLMODE=verify-full PGSSLROOTCERT=system PGCONNECT_TIMEOUT=10 PGAPPNAME=buoh-mudanza
  export PGOPTIONS='-c client_min_messages=warning'
  url=
}

render_psql() {
  # psql contra Render, con la consulta por la entrada estándar, en un subproceso: el entorno con la
  # credencial no queda en este. Los errores, a REGISTRO; aquí, solo su código.
  local estado=0
  (
    render_entorno
    psql -X -q -A -t -v ON_ERROR_STOP=1 2>>"$REGISTRO"
  ) || estado=$?
  [ "$estado" -eq 0 ] || fallo "psql contra Render salió con $estado (el detalle, en $REGISTRO, solo para root)."
}

local_psql() {
  # $1: la base del VPS; lo demás, para psql. Como postgres, por el socket.
  local base=$1
  shift
  runuser -u postgres -- env PGOPTIONS='-c client_min_messages=warning' \
    psql -X -q -A -t -v ON_ERROR_STOP=1 -d "$base" "$@"
}

existe_base() {
  [ "$(local_psql postgres -c "SELECT count(*) FROM pg_database WHERE datname = '$1'")" = 1 ]
}

quieta() {
  # $1: la base. Falla si corre algo que escribe en ella.
  local unidad unidades
  if [ "$1" = buoh ]; then
    unidades=("${ESCRITORES_BUOH[@]}")
  else
    unidades=("${ESCRITORES_ENSAYO[@]}")
  fi
  for unidad in "${unidades[@]}"; do
    if systemctl is-active --quiet "$unidad"; then
      fallo "$unidad está en marcha y escribe en $1: no se copia ni se quita nada."
    fi
  done
}

# Los roles de buoh (ROLE_ATTRIBUTES en roles.ts). Son del clúster: los crea la primera ejecución de
# buoh-operaciones, la del ensayo en buoh_ensayo, con las contraseñas del VPS.
readonly ROLES=(buoh_dueno buoh_lectura buoh_ingesta buoh_salud buoh_agente buoh_lotes buoh_api
  buoh_api_lectura buoh_publicacion buoh_senales)

con_privilegios() {
  # Sale con 0 si existen todos los roles de buoh: entonces copiar restaura también los privilegios
  # de Render, y la captura puede leer y escribir sus logs nada más copiarlos, sin esperar a
  # buoh-operaciones.
  [ "$(local_psql postgres -c "SELECT count(*) FROM pg_roles WHERE rolname IN ($(printf "'%s'," "${ROLES[@]}" | sed 's/,$//'))")" = "${#ROLES[@]}" ]
}

roles_previos() {
  # $1: la base. El dueño de los esquemas, buoh_dueno, tiene que existir antes de restaurarlos, como
  # lo deja ensureRuntimeRoles (roles.ts). Sin los demás roles, los privilegios los pone la primera
  # ejecución de buoh-operaciones, que vuelve a dar los de cada log (ADR-0018 §8). buoh necesita
  # ADMIN sobre buoh_dueno, como quien lo crea en Render: sin él, ensureRuntimeRoles no puede volver
  # a fijar sus atributos (ALTER ROLE, desde PostgreSQL 16).
  local_psql postgres <<FIN
DO \$\$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'buoh_dueno') THEN
    CREATE ROLE buoh_dueno NOLOGIN CREATEROLE;
  END IF;
END \$\$;
GRANT buoh_dueno TO buoh WITH ADMIN TRUE, SET TRUE;
GRANT CREATE ON DATABASE $1 TO buoh_dueno;
FIN
}

esquemas_de_logs() {
  # Por la salida estándar, «esquema escrito» de cada log de Render: escrito es true si tiene un evento
  # o un latido, lo que cuenta como escritura (lastWriteOf en successive-logs.ts).
  local raices=() secuencia resto
  for secuencia in "${SECUENCIAS[@]}"; do
    resto=${secuencia#*:}
    raices+=("'^${resto%%:*}[0-9]{6}\$'")
  done
  render_psql <<FIN
SELECT format(
  'SELECT %L || '' '' || (EXISTS (SELECT FROM %I.source_event_index)
    OR EXISTS (SELECT FROM %I.ingestion_heartbeats))', nspname, nspname, nspname)
FROM pg_namespace
WHERE nspname ~ ANY (ARRAY[$(IFS=, && printf '%s' "${raices[*]}")])
ORDER BY nspname COLLATE "C"
\gexec
FIN
}

esquemas() {
  # Cada esquema de Render, «grupo tipo esquema»: fijo (buoh_api y buoh_datasets) o, en cada
  # secuencia, el log activo (el más alto con una escritura, selectActiveLog), los preparados por
  # encima de él y los cerrados por debajo.
  como_root
  local filas secuencia raiz tipo activo esquema escrito numero
  filas=$(esquemas_de_logs)
  printf 'fijo fijo buoh_api\nfijo fijo buoh_datasets\n'
  for secuencia in "${SECUENCIAS[@]}"; do
    raiz=${secuencia#*:}
    tipo=${raiz#*:}
    raiz=${raiz%%:*}
    activo=0
    while read -r esquema escrito; do
      [[ $esquema =~ ^${raiz}([0-9]{6})$ ]] || continue
      numero=$((10#${BASH_REMATCH[1]}))
      if [ "$escrito" = true ] && [ "$numero" -gt "$activo" ]; then
        activo=$numero
      fi
    done <<<"$filas"
    while read -r esquema escrito; do
      [[ $esquema =~ ^${raiz}([0-9]{6})$ ]] || continue
      numero=$((10#${BASH_REMATCH[1]}))
      if [ "$numero" -lt "$activo" ]; then
        printf 'cerrado %s %s\n' "$tipo" "$esquema"
      elif [ "$numero" -eq "$activo" ]; then
        printf 'activo %s %s\n' "$tipo" "$esquema"
      else
        printf 'preparado %s %s\n' "$tipo" "$esquema"
      fi
    done <<<"$filas"
  done
}

copiar() {
  como_root
  local base=${1:-} esquema argumentos=() inicio estados acl=--no-acl entera=no
  base_valida "$base"
  shift
  quieta "$base"
  for esquema in "$@"; do
    nombre_valido "$esquema"
    argumentos+=("--schema=$esquema")
  done
  if ! existe_base "$base"; then
    [ "$base" = "$ENSAYO" ] || fallo "falta la base buoh: preparar.sh la crea."
    local_psql postgres -c "CREATE DATABASE $ENSAYO OWNER buoh"
  fi
  if [ "$#" -eq 0 ]; then
    # Entera, solo a buoh_ensayo sin esquemas de buoh: no reemplaza lo que ya tenga. La base buoh se
    # copia por esquemas, con sus privilegios.
    [ "$base" = "$ENSAYO" ] || fallo "la base buoh se copia por esquemas: copiar buoh <esquema...>."
    [ "$(local_psql "$base" -c "SELECT count(*) FROM pg_namespace WHERE nspname LIKE 'buoh%'")" = 0 ] ||
      fallo "$base ya tiene esquemas: copia solo los que faltan, o bórrala (ensayo borrar)."
    # public no tiene nada de buoh; si Render guardara algo ahí, comparar lo diría. Sin extensiones:
    # Render tiene pg_stat_statements, que solo crea un superusuario, y buoh no usa ninguna (PR 4).
    argumentos+=(--exclude-schema=public '--exclude-extension=*')
    entera=si
  fi
  roles_previos "$base"
  if [ "$entera" = si ]; then
    # Sin privilegios: la copia entera trae también los privilegios por defecto de los roles de
    # Render (ALTER DEFAULT PRIVILEGES FOR ROLE postgres), que solo puede dar ese rol (PR 4).
    aviso "la copia entera va sin privilegios: los da la primera ejecución de las operaciones."
  elif con_privilegios; then
    # Un privilegio para un rol que no existe aquí hace fallar pg_restore, que no deja nada a medias.
    acl=
  elif [ "$base" = buoh ]; then
    fallo "faltan roles de buoh en el clúster: los crea la primera ejecución de las operaciones del ensayo."
  else
    aviso "sin los roles de buoh, sin privilegios: los da la primera ejecución de las operaciones."
  fi
  for esquema in "$@"; do
    local_psql "$base" -c "DROP SCHEMA IF EXISTS $esquema CASCADE"
  done
  inicio=$(date +%s%N)
  set +e
  (
    render_entorno
    pg_dump --format=custom --no-owner "${argumentos[@]}" 2>>"$REGISTRO"
  ) | runuser -u postgres -- pg_restore --no-owner ${acl:+"$acl"} --role=buoh_dueno \
    --single-transaction --exit-on-error -d "$base"
  estados=("${PIPESTATUS[@]}")
  set -e
  [ "${estados[0]}" -eq 0 ] || fallo "pg_dump contra Render salió con ${estados[0]} (el detalle, en $REGISTRO, solo para root)."
  [ "${estados[1]}" -eq 0 ] || fallo "pg_restore en $base salió con ${estados[1]}."
  printf 'copiar: %s, %s, en %s ms\n' "$base" "${*:-la base entera}" \
    "$((($(date +%s%N) - inicio) / 1000000))"
}

huellas() {
  # $1: render o una base del VPS; lo demás, los esquemas (ninguno: todos). Por la salida estándar,
  # «esquema.tabla filas suma1 suma2» de cada tabla, en orden: la suma de las dos mitades del MD5 del
  # texto de cada fila no depende del orden de las filas y no guarda en memoria más que dos números.
  local origen=$1 filtro=''
  shift
  if [ "$#" -gt 0 ]; then
    filtro="AND n.nspname IN ($(printf "'%s'," "$@" | sed 's/,$//'))"
  fi
  local consulta
  consulta=$(
    cat <<FIN
$SESION
SELECT format(\$q\$SELECT %L || ' ' || count(*) || ' '
  || coalesce(sum(('x' || substr(h, 1, 16))::bit(64)::bigint::numeric), 0) || ' '
  || coalesce(sum(('x' || substr(h, 17, 16))::bit(64)::bigint::numeric), 0)
  FROM (SELECT md5(t::text) AS h FROM %I.%I AS t) AS x\$q\$,
  n.nspname || '.' || c.relname, n.nspname, c.relname)
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'p') AND n.nspname NOT IN ('pg_catalog', 'information_schema')
  AND n.nspname NOT LIKE 'pg\_%' $filtro
ORDER BY n.nspname COLLATE "C", c.relname COLLATE "C"
\gexec
FIN
  )
  if [ "$origen" = render ]; then
    render_psql <<<"$consulta"
  else
    local_psql "$origen" <<<"$consulta"
  fi
}

comparar() {
  como_root
  local origen=${1:-} base=${2:-} esquema inicio a b diferencias
  [ "$origen" = render ] || base_valida "$origen"
  base_valida "$base"
  shift 2
  for esquema in "$@"; do
    nombre_valido "$esquema"
  done
  inicio=$(date +%s%N)
  a=$(huellas "$origen" "$@")
  printf 'comparar: %s leída en %s ms\n' "$origen" "$((($(date +%s%N) - inicio) / 1000000))"
  inicio=$(date +%s%N)
  b=$(huellas "$base" "$@")
  printf 'comparar: %s leída en %s ms\n' "$base" "$((($(date +%s%N) - inicio) / 1000000))"
  diferencias=$(diff <(printf '%s\n' "$a" | cut -d' ' -f1-4) <(printf '%s\n' "$b" | cut -d' ' -f1-4) |
    sed -n 's/^\([<>]\) \([^ ]*\) \([0-9]*\).*/\1 \2 \3/p' || true)
  if [ -n "$diferencias" ]; then
    # Solo el nombre de la tabla y su número de filas: < en el origen, > en la base.
    printf '%s\n' "$diferencias"
    fallo "$origen y $base no coinciden en las tablas de arriba."
  fi
  printf 'comparar: %s tablas iguales\n' "$(grep -c . <<<"$a" || true)"
}

quitar() {
  como_root
  local base=${1:-} esquema
  base_valida "$base"
  shift
  [ "$#" -gt 0 ] || fallo "uso: $0 quitar <base> <esquema...>"
  quieta "$base"
  for esquema in "$@"; do
    nombre_valido "$esquema"
    [[ $esquema =~ ^buoh_([a-z0-9_]+_)?log_[0-9]{6}$ ]] || fallo "quitar solo quita esquemas de logs."
    local_psql "$base" -c "DROP SCHEMA IF EXISTS $esquema CASCADE"
    printf 'quitar: %s\n' "$esquema"
  done
}

sesiones() {
  # Las sesiones de los roles de buoh en Render, sin las de esta herramienta ni la del cerrojo: con
  # buoh-api y buoh-operaciones suspendidos solo queda buoh_ingesta, y sin la captura, ninguna.
  como_root
  render_psql <<'FIN'
SELECT usename || ' ' || count(*) FROM pg_stat_activity
WHERE datname = current_database() AND pid <> pg_backend_pid() AND usename LIKE 'buoh%'
  AND application_name NOT IN ('buoh-mudanza', 'buoh-cerrojo')
GROUP BY usename ORDER BY usename COLLATE "C";
FIN
}

devolver() {
  # Volver atrás (ADR-0028 §13): los esquemas que escribió o creó el VPS, de su base buoh a la de
  # Render, que reemplazan a los de allí. Solo con el VPS sin escritores y con su cerrojo en marcha,
  # que retiene sus bloqueos en la base del VPS. Sin privilegios: los vuelve a dar la primera
  # ejecución de buoh-operaciones en Render.
  como_root
  [ "$#" -gt 0 ] || fallo "uso: $0 devolver <esquema...>"
  quieta buoh
  systemctl is-active --quiet buoh-cerrojo@vps.service ||
    fallo "antes, el cerrojo en el VPS: systemctl enable --now buoh-cerrojo@vps.service."
  if systemctl is-active --quiet buoh-cerrojo@render.service; then
    fallo "el cerrojo de Render sigue en marcha."
  fi
  local esquema argumentos=() inicio estados
  for esquema in "$@"; do
    nombre_valido "$esquema"
    argumentos+=("--schema=$esquema")
  done
  for esquema in "$@"; do
    render_psql <<<"SET ROLE buoh_dueno; DROP SCHEMA IF EXISTS $esquema CASCADE;"
  done
  inicio=$(date +%s%N)
  set +e
  runuser -u postgres -- pg_dump --format=custom --no-owner --no-acl "${argumentos[@]}" -d buoh |
    (
      render_entorno
      pg_restore --no-owner --no-acl --role=buoh_dueno --single-transaction --exit-on-error \
        -d "$PGDATABASE" 2>>"$REGISTRO"
    )
  estados=("${PIPESTATUS[@]}")
  set -e
  [ "${estados[0]}" -eq 0 ] || fallo "pg_dump en buoh salió con ${estados[0]}."
  [ "${estados[1]}" -eq 0 ] || fallo "pg_restore contra Render salió con ${estados[1]} (el detalle, en $REGISTRO, solo para root)."
  printf 'devolver: %s, en %s ms\n' "$*" "$((($(date +%s%N) - inicio) / 1000000))"
}

latidos() {
  # En el ensayo, la captura no sigue los logs activos copiados (ADR-0028 §12, paso 3): un latido en
  # el log preparado de cada secuencia lo hace el activo, el más alto con una escritura, y los
  # procesos del ensayo escriben en él. Solo en buoh_ensayo.
  como_root
  quieta "$ENSAYO"
  local secuencia raiz alto
  for secuencia in "${SECUENCIAS[@]}"; do
    raiz=${secuencia#*:}
    raiz=${raiz%%:*}
    alto=$(local_psql "$ENSAYO" -c "SELECT max(nspname::text COLLATE \"C\") FROM pg_namespace
      WHERE nspname ~ '^${raiz}[0-9]{6}\$'")
    [ -n "$alto" ] || continue
    if [ "$(local_psql "$ENSAYO" -c "SELECT EXISTS (SELECT FROM $alto.source_event_index)
      OR EXISTS (SELECT FROM $alto.ingestion_heartbeats)")" = t ]; then
      aviso "$alto ya tiene una escritura: no es un log preparado."
      continue
    fi
    local_psql "$ENSAYO" <<FIN
INSERT INTO $alto.ingestion_heartbeats (heartbeat_id, source, run_id, observed_at_utc,
  pg_backend_pid, connection_state, backlog_count, backlog_bytes)
VALUES (gen_random_uuid(), '$FUENTE', gen_random_uuid(),
  to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), pg_backend_pid(),
  'disconnected', 0, 0);
FIN
    printf 'latidos: %s\n' "$alto"
  done
}

unidad_ensayo() {
  # La unidad del ensayo que sale de una de producción, por la salida estándar (ADR-0028 §12, paso
  # 3): la base buoh_ensayo; la captura y las operaciones, con el token ensayo sobre buoh-ensayo en
  # lugar de los suyos, y sin las vigilancias; la API, con sus tokens de solo lectura. Sin [Install]:
  # solo la arranca «ensayo arrancar», y un reinicio la quita (vive en /run).
  local archivo=${1:-} nombre
  [ -f "$archivo" ] || fallo "falta la unidad $archivo."
  nombre=$(basename "$archivo")
  # shellcheck disable=SC2016 # $ es el final de la línea para sed, no una variable.
  local cambios=(-e 's/^(Environment=BUOH_(DUENO_)?POSTGRES_DB)=buoh$/\1=buoh_ensayo/'
    -e 's/^Description=buoh: /Description=buoh (ensayo): /' -e '/^\[Install\]$/,$d')
  case $nombre in
    buoh-ingesta@.service | buoh-operaciones.service)
      cambios+=(-e 's/^(Environment=BUOH_[A-Z_]*S3_BUCKET)=buoh-captura$/\1=buoh-ensayo/'
        -e 's#/r2-(ingesta|operaciones|salud|lotes)-(id|secreto)\.cred$#/r2-ensayo-\2.cred#'
        -e '/^(OnSuccess|OnFailure)=/d')
      ;;
    buoh-api.service | buoh-operaciones.timer) ;;
    *) fallo "$nombre no tiene unidad del ensayo." ;;
  esac
  sed -E "${cambios[@]}" "$archivo" | sed -E 's/ \(%i\)$//'
}

comprobar_ensayo() {
  # $1: una unidad del ensayo. Ninguna tiene un token que escriba en buoh-captura ni una vigilancia,
  # y todas usan buoh_ensayo.
  local archivo=$1
  if grep -Eq 'r2-(ingesta|operaciones|salud|lotes)-|/hc-|^On(Success|Failure)=' "$archivo"; then
    fallo "$archivo tiene un token de producción o una vigilancia."
  fi
  if grep -Eq '^Environment=BUOH_(DUENO_)?POSTGRES_DB=' "$archivo" &&
    grep -E '^Environment=BUOH_(DUENO_)?POSTGRES_DB=' "$archivo" | grep -vq '=buoh_ensayo$'; then
    fallo "$archivo no usa la base $ENSAYO."
  fi
  if grep -q 'r2-ensayo-' "$archivo" && grep -q '=buoh-captura$' "$archivo"; then
    fallo "$archivo escribiría en buoh-captura."
  fi
}

ensayo() {
  como_root
  local orden=${1:-} unidad origen destino
  case $orden in
    arrancar)
      for unidad in "${ESCRITORES_BUOH[@]}"; do
        if systemctl is-active --quiet "$unidad"; then
          fallo "$unidad está en marcha: el ensayo es antes de la mudanza."
        fi
      done
      existe_base "$ENSAYO" || fallo "falta la base $ENSAYO: copiar $ENSAYO."
      [ -f "$CREDENCIALES/r2-ensayo-id.cred" ] || fallo "falta el token ensayo: preparar.sh --ensayo."
      for origen in buoh-ingesta@.service buoh-operaciones.service buoh-operaciones.timer \
        buoh-api.service; do
        destino=$EFIMERAS/buoh-ensayo-${origen#buoh-}
        destino=${destino/@/}
        unidad_ensayo "$UNIDADES/$origen" >"$destino.parcial"
        comprobar_ensayo "$destino.parcial"
        chmod 0644 "$destino.parcial"
        mv -f "$destino.parcial" "$destino"
      done
      systemctl daemon-reload
      # Una ejecución primero: crea los roles y da los privilegios de cada log copiado.
      systemctl start buoh-ensayo-operaciones.service ||
        aviso "la primera ejecución de las operaciones terminó con un fallo: journalctl -u buoh-ensayo-operaciones."
      systemctl start buoh-ensayo-ingesta.service buoh-ensayo-api.service buoh-ensayo-operaciones.timer
      printf 'ensayo: en marcha\n'
      ;;
    parar | borrar)
      systemctl stop "${ESCRITORES_ENSAYO[@]}" 2>/dev/null || true
      rm -f "$EFIMERAS"/buoh-ensayo-*.service "$EFIMERAS"/buoh-ensayo-*.timer
      systemctl daemon-reload
      printf 'ensayo: parado\n'
      if [ "$orden" = borrar ]; then
        local_psql postgres -c "DROP DATABASE IF EXISTS $ENSAYO WITH (FORCE)"
        printf 'ensayo: base %s borrada\n' "$ENSAYO"
      fi
      ;;
    *) fallo "uso: $0 ensayo arrancar|parar|borrar" ;;
  esac
}

cerrojo() {
  # buoh-cerrojo@<render|vps>.service: una conexión que toma y retiene los bloqueos de cada
  # secuencia en vivo y por lotes (ADR-0028 §12, «El cerrojo»). Toma los que estén libres y espera
  # los demás; cada 5 s comprueba que los sigue teniendo. Si la conexión se corta o no responde,
  # sale con 1, y systemd la vuelve a arrancar. Su estado, para la vigilancia «sistema», queda en
  # $RUNTIME_DIRECTORY/estado: «retiene N de M».
  local destino=${1:-} lista total faltan estado entrada salida
  if [ -z "${CREDENTIALS_DIRECTORY:-}" ] || [ -z "${RUNTIME_DIRECTORY:-}" ]; then
    fallo "cerrojo corre en buoh-cerrojo@.service."
  fi
  case $destino in
    render) render_entorno "$CREDENTIALS_DIRECTORY/render-dueno" ;;
    vps)
      export PGHOST=127.0.0.1 PGPORT=5432 PGUSER=buoh PGDATABASE=buoh PGSSLMODE=require
      export PGCONNECT_TIMEOUT=10 PGAPPNAME=buoh-cerrojo
      PGPASSWORD=$(<"$CREDENTIALS_DIRECTORY/postgres-buoh")
      export PGPASSWORD
      ;;
    *) fallo "uso: $0 cerrojo render|vps" ;;
  esac
  lista=$(claves | awk '{ print $2 }' | paste -sd, -)
  total=${#SECUENCIAS[@]}
  estado=$RUNTIME_DIRECTORY/estado
  printf 'retiene 0 de %s\n' "$total" >"$estado"
  chmod 0644 "$estado"
  # Sin los mensajes de psql: pueden llevar el servidor.
  coproc PSQL {
    exec psql -X -q -A -t -v ON_ERROR_STOP=1 \
      'keepalives=1 keepalives_idle=30 keepalives_interval=10 keepalives_count=3' 2>/dev/null
  }
  exec {entrada}>&"${PSQL[1]}" {salida}<&"${PSQL[0]}"
  # Los que faltan: toma cada uno que no tenga ya (CASE fija el orden), y cuenta los que no pudo.
  local consulta="SELECT count(*) FROM unnest(ARRAY[$lista]::bigint[]) AS k WHERE CASE
  WHEN EXISTS (SELECT FROM pg_locks l WHERE l.locktype = 'advisory' AND l.pid = pg_backend_pid()
    AND l.granted AND l.objsubid = 1 AND l.classid = ((k >> 32) & 4294967295)::oid
    AND l.objid = (k & 4294967295)::oid) THEN false ELSE NOT pg_try_advisory_lock(k) END;"
  local anterior=-1
  while true; do
    printf '%s\n' "${consulta//$'\n'/ }" >&"$entrada" || fallo "la conexión del cerrojo se cortó."
    IFS= read -r -t 30 faltan <&"$salida" || fallo "la conexión del cerrojo se cortó o no responde."
    [[ $faltan =~ ^[0-9]+$ ]] || fallo "respuesta inesperada del cerrojo."
    printf 'retiene %s de %s\n' "$((total - faltan))" "$total" >"$estado.parcial"
    chmod 0644 "$estado.parcial"
    mv -f "$estado.parcial" "$estado"
    if [ "$faltan" -ne "$anterior" ]; then
      aviso "cerrojo en $destino: retiene $((total - faltan)) de $total bloqueos."
      anterior=$faltan
    fi
    sleep 5
  done
}

case ${1:-} in
  claves) claves ;;
  esquemas) esquemas ;;
  copiar) copiar "${@:2}" ;;
  comparar) comparar "${@:2}" ;;
  quitar) quitar "${@:2}" ;;
  sesiones) sesiones ;;
  devolver) devolver "${@:2}" ;;
  latidos) latidos ;;
  ensayo) ensayo "${2:-}" ;;
  unidad-ensayo) unidad_ensayo "${2:-}" ;;
  cerrojo) cerrojo "${2:-}" ;;
  *)
    aviso "uso: $0 claves|esquemas|copiar|comparar|quitar|sesiones|devolver|latidos|ensayo|unidad-ensayo|cerrojo"
    exit 2
    ;;
esac
