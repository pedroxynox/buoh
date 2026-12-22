#!/bin/bash
# Arranca un proceso de buoh en el VPS de producción (ADR-0028 §4 y §8), con la orden que tenía en
# render-datos.yaml hasta el día 8 de la mudanza:
#
#   arrancar.sh <programa> [argumentos...]
#
# Cada credencial que la unidad carga con LoadCredentialEncrypted, con el nombre de la variable que
# lee el código (BUOH_…), pasa a esa variable. El commit de la versión, el nombre de la carpeta de
# trabajo ya resuelta (versiones/<commit>), pasa a BUOH_GIT_COMMIT, como RENDER_GIT_COMMIT en Render.
# Después, exec: el proceso recibe el SIGTERM de systemd. Nunca muestra un valor.
set -euo pipefail

if [ -n "${CREDENTIALS_DIRECTORY:-}" ]; then
  for archivo in "$CREDENTIALS_DIRECTORY"/*; do
    [ -f "$archivo" ] || continue
    nombre=${archivo##*/}
    if ! [[ $nombre =~ ^BUOH_[A-Z0-9_]+$ ]]; then
      printf 'arrancar.sh: la credencial %s no tiene el nombre de una variable BUOH_.\n' "$nombre" >&2
      exit 2
    fi
    valor=$(<"$archivo")
    export "$nombre=$valor"
  done
fi
unset valor

version=$(basename "$(pwd -P)")
if [[ $version =~ ^[0-9a-f]{40}$ ]]; then
  export BUOH_GIT_COMMIT=$version
fi

exec "$@"
