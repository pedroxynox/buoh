#!/bin/bash
# La orden `cuenta` de la API en el VPS de producción (ADR-0028 §7; ADR-0019 §3), con el entorno de
# buoh-api: sus variables, su archivo de entorno y sus credenciales, leídos de su unidad. La ejecuta
# el propietario por SSH, con su usuario:
#
#   sudo /usr/local/lib/buoh-produccion/cuenta.sh alta <usuario>
#   sudo /usr/local/lib/buoh-produccion/cuenta.sh restablecer <usuario>
#
# Corre como buoh-api, con la versión actual, en una unidad pasajera con la terminal del
# propietario (--pty): el enlace sale solo en esa terminal, no en el diario. El agente no la ejecuta
# ni lee su salida.
set -euo pipefail

readonly UNIDAD=/etc/systemd/system/buoh-api.service

[ "$(id -u)" -eq 0 ] || {
  printf 'cuenta.sh: ejecútalo con sudo.\n' >&2
  exit 1
}
if [ "${SUDO_USER:-}" = agente ]; then
  printf 'cuenta.sh: la ejecuta el propietario, no el agente (ADR-0028 §7).\n' >&2
  exit 1
fi
[ -f "$UNIDAD" ] || {
  printf 'cuenta.sh: falta %s.\n' "$UNIDAD" >&2
  exit 1
}

propiedades=()
while IFS= read -r linea; do
  case $linea in
    Environment=* | EnvironmentFile=* | LoadCredentialEncrypted=*) propiedades+=(-p "$linea") ;;
  esac
done <"$UNIDAD"

exec systemd-run --quiet --pty --wait --collect --uid=buoh-api --gid=buoh-api \
  -p WorkingDirectory=/var/lib/buoh-produccion/actual -p UMask=0077 -p NoNewPrivileges=yes \
  "${propiedades[@]}" \
  /usr/local/lib/buoh-produccion/arrancar.sh \
  /var/lib/buoh-produccion/actual/node_modules/.bin/node apps/api/dist/cli/cuenta.js "$@"
