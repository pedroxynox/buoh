#!/bin/sh
# La orden de buoh-motor-actualizar y de buoh-motor-probar (ADR-0023 §9; PR 5d1 de su §14): el
# actualizador de la versión actual o, antes de la primera, el de arranque que deja preparar.sh.
# Lo instala preparar.sh en /usr/local/lib/buoh-motor/.
set -eu

raiz=/var/lib/buoh-actualizador
codigo=$raiz/actual
if [ ! -x "$codigo/research/python/.venv/bin/python" ]; then
  codigo=$raiz/arranque
fi
# El motor es un proyecto virtual de uv: su código se importa desde su carpeta.
cd "$codigo/research/python"
exec "$codigo/research/python/.venv/bin/python" -m buoh_research.updater "$@"
