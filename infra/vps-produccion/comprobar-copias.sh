#!/bin/bash
# Comprueba contra buoh-ensayo que pgBackRest funciona con R2 y con la regla de bloqueo de las copias
# (ADR-0028 §9), antes de usar buoh-copias. Lo corre el agente en el VPS, con sudo, cuando el
# propietario ya creó buoh-ensayo con su regla de un día y dio su token a preparar.sh:
#
#   sudo infra/vps-produccion/comprobar-copias.sh
#
# En un clúster de PostgreSQL aparte (comprobacion, puerto 5439), sin tocar el de producción:
#  1. crea la stanza buoh en buoh-ensayo y guarda el WAL de forma continua, con copias.sh;
#  2. hace una copia completa y una diferencial, que reescriben archive.info y backup.info;
#  3. intenta borrar, con el token ensayo, un WAL y el manifiesto de la copia completa, que la regla
#     protege: R2 tiene que negarse;
#  4. restaura la copia con su WAL en el mismo clúster y compara sus filas con las de antes.
# Al terminar borra el clúster. Lo guardado en buoh-ensayo queda un día bloqueado: para repetirlo, o
# antes del ensayo (§12), el agente lo borra con «copias.sh ensayo borrar» cuando vence la regla.
# Ningún valor secreto sale en pantalla, salvo el endpoint de R2 en un error de pgBackRest con R2.
set -euo pipefail

readonly LIB=/usr/local/lib/buoh-produccion
readonly CLUSTER=comprobacion
readonly PUERTO=5439
readonly DATOS=/var/lib/postgresql/18/$CLUSTER
readonly CONFIG=/etc/postgresql/18/$CLUSTER
readonly RUN=/run/buoh-copias/ensayo
# Los prefijos de la regla de bloqueo, bajo repo1-path=/pgbackrest: el WAL de cada versión de
# PostgreSQL (archive/buoh/18-1/…) y la carpeta de cada copia (backup/buoh/<fecha>F…), sin sus
# índices, archive.info, backup.info y backup.history/, que pgBackRest reescribe.
readonly PREFIJOS=(pgbackrest/archive/buoh/1 pgbackrest/backup/buoh/2)

aviso() {
  printf 'comprobar-copias.sh: %s\n' "$*" >&2
}

fallo() {
  aviso "FALLO: $*"
  exit 1
}

limpiar() {
  pg_dropcluster --stop 18 "$CLUSTER" 2>/dev/null || true
  rm -rf "$RUN"
}

como_postgres() {
  runuser -u postgres -- env PGBACKREST_PG1_PATH="$DATOS" PGBACKREST_PG1_PORT="$PUERTO" "$@"
}

psql_prueba() {
  runuser -u postgres -- psql -X -q -t -A -v ON_ERROR_STOP=1 -p "$PUERTO" -d postgres "$@"
}

huella() {
  psql_prueba -c "SELECT count(*) || ':' || md5(string_agg(n::text || x, ',' ORDER BY n)) FROM prueba"
}

borrar() {
  # $1: la ruta dentro del bucket. Da el código HTTP de R2 a un DELETE firmado con el token ensayo.
  # La llave y la URL van a curl por su entrada estándar.
  printf 'user = "%s:%s"\nurl = "https://%s/buoh-ensayo/%s"\n' \
    "$(<"$RUN/id")" "$(<"$RUN/secreto")" "$(endpoint)" "$1" |
    curl --config - --proto '=https' --tlsv1.2 --aws-sigv4 'aws:amz:auto:s3' -X DELETE -s \
      -o /dev/null -w '%{http_code}' -m 30 || true
}

endpoint() {
  local valor
  valor=$(<"$RUN/endpoint")
  printf '%s' "${valor#https://}"
}

[ "$(id -u)" -eq 0 ] || fallo "ejecútalo con sudo."
[ -f /etc/buoh-produccion/credenciales/r2-ensayo-id.cred ] ||
  fallo "falta el token ensayo: sudo infra/vps-produccion/preparar.sh --ensayo."
if pg_lsclusters -h | awk '{print $2}' | grep -qx "$CLUSTER"; then
  fallo "ya existe el clúster $CLUSTER: pg_dropcluster --stop 18 $CLUSTER."
fi
trap limpiar EXIT

aviso "1. el clúster $CLUSTER, con el WAL continuo en buoh-ensayo"
"$LIB/copias.sh" ensayo preparar
pg_createcluster 18 "$CLUSTER" -p "$PUERTO" >/dev/null
# El comentario «# pgbackrest» del final de archive_command es el de postgresql-copias.conf: sin él,
# pgBackRest rechaza check y backup.
cat >"$CONFIG/conf.d/60-comprobacion.conf" <<FIN
listen_addresses = ''
wal_level = replica
archive_mode = on
archive_command = 'PGBACKREST_PG1_PATH=$DATOS PGBACKREST_PG1_PORT=$PUERTO $LIB/copias.sh ensayo archivar %p # pgbackrest'
archive_timeout = 60
FIN
pg_ctlcluster 18 "$CLUSTER" start
como_postgres "$LIB/copias.sh" ensayo iniciar ||
  fallo "no se pudo crear la stanza en buoh-ensayo; si ya existe, «copias.sh ensayo borrar» cuando venza su regla."
como_postgres "$LIB/copias.sh" ensayo comprobar >/dev/null || fallo "el WAL no se guarda en buoh-ensayo."

aviso "2. una copia completa y una diferencial"
psql_prueba -c "CREATE TABLE prueba AS SELECT n, md5(n::text) AS x FROM generate_series(1, 100000) AS n"
como_postgres "$LIB/copias.sh" ensayo copia full || fallo "la copia completa falló."
psql_prueba -c "INSERT INTO prueba SELECT n, md5(n::text) FROM generate_series(100001, 150000) AS n"
como_postgres "$LIB/copias.sh" ensayo copia diff || fallo "la copia diferencial falló."
psql_prueba -c "INSERT INTO prueba SELECT n, md5(n::text) FROM generate_series(150001, 160000) AS n"
antes=$(huella)
psql_prueba -c "SELECT pg_switch_wal()" >/dev/null
como_postgres "$LIB/copias.sh" ensayo comprobar >/dev/null || fallo "el WAL del cambio no se guardó."

aviso "3. la regla de bloqueo: R2 se niega a borrar lo que protege"
wal=$(como_postgres "$LIB/copias.sh" ensayo listar archive/buoh \
  '^[0-9]+-[0-9]+/[0-9A-F]{16}/[0-9A-F]{24}-' | head -1)
copia=$(como_postgres "$LIB/copias.sh" ensayo listar backup/buoh \
  '^[0-9]{8}-[0-9]{6}F/backup\.manifest$' | head -1)
[ -n "$wal" ] || fallo "no se encontró ningún WAL guardado."
[ -n "$copia" ] || fallo "no se encontró el manifiesto de la copia completa."
for ruta in "pgbackrest/archive/buoh/$wal" "pgbackrest/backup/buoh/$copia"; do
  protegida=no
  for prefijo in "${PREFIJOS[@]}"; do
    if [[ $ruta == "$prefijo"* ]]; then
      protegida=si
    fi
  done
  [ "$protegida" = si ] || fallo "$ruta no está bajo los prefijos de la regla: ${PREFIJOS[*]}."
  codigo=$(borrar "$ruta")
  case $codigo in
    2??) fallo "R2 dejó borrar $ruta (HTTP $codigo): la regla de bloqueo no protege las copias." ;;
    # El borrado que impide la regla: ObjectLockedByBucketPolicy. Un 403 sería un error de firma o de
    # permisos, que no prueba la regla.
    409) aviso "  $ruta: R2 se negó a borrarlo (HTTP 409)." ;;
    *) fallo "R2 respondió HTTP $codigo al borrar $ruta." ;;
  esac
done

aviso "4. la restauración, con su WAL, en el mismo clúster"
pg_ctlcluster 18 "$CLUSTER" stop
find "$DATOS" -mindepth 1 -delete
como_postgres "$LIB/copias.sh" ensayo restaurar >/dev/null || fallo "la restauración falló."
pg_ctlcluster 18 "$CLUSTER" start
for _ in $(seq 1 120); do
  if [ "$(psql_prueba -c 'SELECT pg_is_in_recovery()')" = f ]; then
    break
  fi
  sleep 1
done
[ "$(psql_prueba -c 'SELECT pg_is_in_recovery()')" = f ] || fallo "la restauración no terminó en 2 minutos."
despues=$(huella)
[ "$antes" = "$despues" ] || fallo "la base restaurada no coincide: $antes antes, $despues después."
aviso "  la base restaurada coincide: ${antes%%:*} filas, la misma huella."

aviso "bien: pgBackRest guarda, copia y restaura en R2, y la regla protege ${PREFIJOS[*]}."
