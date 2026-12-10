#!/bin/bash
# Las copias de PostgreSQL con pgBackRest (ADR-0028 §9), en el bucket del destino: copias, el de
# producción (buoh-copias), o ensayo, el de la comprobación y del ensayo (buoh-ensayo, §12).
#
#   copias.sh <destino> preparar        root, antes de arrancar PostgreSQL: deja las credenciales
#                                       del destino en /run/buoh-copias/<destino>/, solo para postgres
#   copias.sh <destino> archivar <wal>  postgres, archive_command: guarda un WAL
#   copias.sh <destino> recuperar <wal> <ruta>
#                                       postgres, restore_command de una restauración: lee un WAL
#   copias.sh <destino> iniciar         postgres: crea la stanza buoh
#   copias.sh <destino> comprobar       postgres: pgbackrest check, que espera a guardar el WAL
#   copias.sh <destino> listar <ruta> <filtro>
#                                       postgres: las rutas del repositorio bajo <ruta>
#   copias.sh <destino> restaurar       postgres: restaura en pg1-path, vacío, con su WAL y sin
#                                       volver a guardar el WAL de la base restaurada
#   copias.sh <destino> copia full|diff postgres: una copia completa o diferencial
#   copias.sh ensayo borrar             root: borra la stanza buoh de buoh-ensayo, ya sin bloqueo
#   copias.sh copias activar            root, en la mudanza: enciende el WAL continuo y las copias
#
# Cada orden que guarda algo manda la señal de la vigilancia «copias» con su resultado. El endpoint,
# el token y la clave de cifrado llegan a pgBackRest en variables PGBACKREST_*, nunca como
# argumento; pgbackrest.conf no tiene secretos. Las demás opciones del destino ensayo, como pg1-path,
# las da quien llama, también en variables PGBACKREST_* (comprobar-copias.sh).
set -euo pipefail

readonly CREDENCIALES=/etc/buoh-produccion/credenciales
readonly RUN=/run/buoh-copias

aviso() {
  printf 'copias.sh: %s\n' "$*" >&2
}

fallo() {
  aviso "$*"
  exit 1
}

destino=${1:-}
orden=${2:-}
case $destino in
  copias | ensayo) ;;
  *) fallo "uso: $0 copias|ensayo preparar|archivar|recuperar|iniciar|comprobar|listar|restaurar|copia|borrar|eliminar, o $0 copias activar" ;;
esac
readonly destino orden
readonly carpeta=$RUN/$destino

leer() {
  # $1: el nombre de la credencial, en la carpeta del destino.
  [ -r "$carpeta/$1" ] || fallo "falta $carpeta/$1: ¿corrió «copias.sh $destino preparar»?"
  printf '%s' "$(<"$carpeta/$1")"
}

entorno() {
  local endpoint
  endpoint=$(leer endpoint)
  export PGBACKREST_REPO1_S3_ENDPOINT=${endpoint#https://}
  PGBACKREST_REPO1_S3_KEY=$(leer id)
  PGBACKREST_REPO1_S3_KEY_SECRET=$(leer secreto)
  PGBACKREST_REPO1_CIPHER_PASS=$(leer clave)
  export PGBACKREST_REPO1_S3_KEY PGBACKREST_REPO1_S3_KEY_SECRET PGBACKREST_REPO1_CIPHER_PASS
  export PGBACKREST_REPO1_S3_BUCKET=buoh-$destino
  # Cada destino con sus bloqueos: un «stop» del ensayo no detiene las copias de producción.
  export PGBACKREST_LOCK_PATH=$carpeta/bloqueos
}

senal() {
  # $1: vacío o «/fail»; $2: el motivo. La URL va a curl por su entrada estándar. Una señal que no
  # sale no cambia el resultado de la copia.
  [ -r "$carpeta/hc" ] || return 0
  printf 'url = "%s%s"\n' "$(<"$carpeta/hc")" "$1" |
    curl --config - --proto '=https' --tlsv1.2 -fsS -m 10 --retry 2 --data-raw "$2" \
      -o /dev/null || aviso "la señal de la vigilancia «copias» no salió."
}

descifrar() {
  # $1: la credencial; $2: el archivo de destino, que solo lee postgres.
  (
    umask 077
    systemd-creds decrypt --name= "$CREDENCIALES/$1.cred" - >"$2.parcial"
  )
  chown postgres:postgres "$2.parcial"
  mv -f "$2.parcial" "$2"
}

preparar() {
  [ "$(id -u)" -eq 0 ] || fallo "preparar es para root."
  install -d -m 0750 -o postgres -g postgres "$RUN"
  install -d -m 0700 -o postgres -g postgres "$carpeta" "$carpeta/bloqueos"
  descifrar r2-endpoint "$carpeta/endpoint"
  descifrar "r2-$destino-id" "$carpeta/id"
  descifrar "r2-$destino-secreto" "$carpeta/secreto"
  descifrar copias-clave "$carpeta/clave"
  # La comprobación y el ensayo no avisan al propietario: solo las copias de producción.
  if [ "$destino" = copias ]; then
    descifrar hc-copias "$carpeta/hc"
  fi
}

archivar() {
  local wal=${1:-}
  [ -n "$wal" ] || fallo "archivar necesita la ruta del WAL."
  entorno
  if pgbackrest --stanza=buoh archive-push "$wal"; then
    senal "" "copias: WAL guardado"
  else
    senal /fail "copias: un WAL no se guardó"
    exit 1
  fi
}

recuperar() {
  if [ -z "${1:-}" ] || [ -z "${2:-}" ]; then
    fallo "recuperar necesita el WAL y su ruta."
  fi
  entorno
  exec pgbackrest --stanza=buoh archive-get "$1" "$2"
}

iniciar() {
  entorno
  pgbackrest --stanza=buoh stanza-create
}

borrar() {
  # Antes del ensayo o de repetir comprobar-copias.sh, cuando la regla de un día de buoh-ensayo ya
  # venció. Como root: deja las credenciales, borra como postgres y las vuelve a quitar.
  [ "$destino" = ensayo ] || fallo "borrar solo borra la stanza de buoh-ensayo."
  [ "$(id -u)" -eq 0 ] || fallo "borrar es para root."
  preparar
  if ! runuser -u postgres -- "$0" ensayo eliminar; then
    rm -rf "$carpeta"
    fallo "no se pudo borrar la stanza: ¿venció ya la regla de un día de buoh-ensayo?"
  fi
  rm -rf "$carpeta"
}

eliminar() {
  entorno
  pgbackrest --stanza=buoh stop
  # stanza-delete quita también el «stop»; si falla, start lo quita.
  pgbackrest --stanza=buoh stanza-delete --force || {
    pgbackrest --stanza=buoh start
    exit 1
  }
}

comprobar() {
  entorno
  pgbackrest --stanza=buoh check
}

listar() {
  if [ -z "${1:-}" ] || [ -z "${2:-}" ]; then
    fallo "listar necesita la ruta y el filtro."
  fi
  entorno
  exec pgbackrest --stanza=buoh repo-ls --recurse --filter="$2" "$1"
}

restaurar() {
  entorno
  local pg1=${PGBACKREST_PG1_PATH:-/var/lib/postgresql/18/main}
  exec pgbackrest --stanza=buoh --archive-mode=off \
    --recovery-option="restore_command=PGBACKREST_PG1_PATH=$pg1 $0 $destino recuperar %f \"%p\"" \
    restore
}

copia() {
  local tipo=${1:-}
  case $tipo in
    full | diff) ;;
    *) fallo "copia necesita full o diff." ;;
  esac
  entorno
  if pgbackrest --stanza=buoh --type="$tipo" backup; then
    senal "" "copias: copia $tipo hecha"
  else
    senal /fail "copias: la copia $tipo falló"
    exit 1
  fi
}

activar() {
  # En la mudanza (PR 3 de ADR-0028 §15): el WAL continuo, la stanza, la primera copia completa y
  # sus temporizadores. Reinicia PostgreSQL para encender archive_mode.
  [ "$(id -u)" -eq 0 ] || fallo "activar es para root."
  [ "$destino" = copias ] || fallo "activar solo enciende las copias de producción."
  # La stanza, antes de encender archive_mode: así ningún WAL falla mientras no existe.
  runuser -u postgres -- "$0" copias iniciar
  install -m 0644 -o root -g root /usr/local/lib/buoh-produccion/postgresql-copias.conf \
    /etc/postgresql/18/main/conf.d/60-buoh-copias.conf
  systemctl restart postgresql@18-main.service
  runuser -u postgres -- "$0" copias comprobar
  runuser -u postgres -- "$0" copias copia full
  systemctl enable --now buoh-copias-completa.timer buoh-copias-diferencial.timer
  aviso "copias encendidas: pgbackrest --stanza=buoh info (con sudo -u postgres y sus variables)."
}

case $orden in
  preparar) preparar ;;
  archivar) archivar "${3:-}" ;;
  recuperar) recuperar "${3:-}" "${4:-}" ;;
  iniciar) iniciar ;;
  borrar) borrar ;;
  eliminar) eliminar ;;
  comprobar) comprobar ;;
  listar) listar "${3:-}" "${4:-}" ;;
  restaurar) restaurar ;;
  copia) copia "${3:-}" ;;
  activar) activar ;;
  *) fallo "orden desconocida: $orden" ;;
esac
