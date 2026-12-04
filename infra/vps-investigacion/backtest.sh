#!/bin/sh
# La orden de buoh-backtest (ADR-0024 §9; precisión del PR 5d1 de ADR-0023 §14). Lo instala
# preparar.sh en /usr/local/lib/buoh-motor/.
#
#   backtest.sh correr     corre encargo-cli.js de la versión del primer encargo
#   backtest.sh terminar   da su código a los encargos en curso sin resultado (ExecStopPost=)
#
# Cada encargo nombra la versión del motor de su búsqueda, y encargo-cli.js rechaza uno de otra.
# Como el motor deja un encargo a la vez, basta la del primero. Su contrato es su JCS, que termina
# con `,"version":"<commit>"}` porque `version` es su última clave. La versión tiene que ser una de
# las listas del actualizador; si no, o si no hay encargos, la actual, y encargo-cli.js le da a ese
# encargo su código. Lo que deja el motor es dato no confiable: de él solo se toma un commit de 40
# cifras hexadecimales que está en instaladas.json.
set -eu

raiz=/var/lib/buoh-actualizador
carpeta=/var/lib/buoh-motor/encargos
cache=/var/lib/buoh-motor/cache

es_commit() {
  printf '%s' "$1" | grep -Eqx '[0-9a-f]{40}'
}

actual=$(readlink "$raiz/actual")
actual=${actual#versiones/}
if ! es_commit "$actual"; then
  echo "backtest.sh: no hay una versión actual." >&2
  exit 1
fi

version=$actual
if [ "${1:-}" = correr ]; then
  # El primero que toma encargo-cli.js: `<SHA-256>.json`, en orden.
  primero=$(find "$carpeta/encargos" -mindepth 1 -maxdepth 1 -type f |
    grep -E '/[0-9a-f]{64}\.json$' | LC_ALL=C sort | head -n 1)
  if [ -n "$primero" ]; then
    # El motor puede quitarlo entre medias: entonces, la actual.
    cola=$(tail -c 54 "$primero" 2>/dev/null || true)
    candidata=${cola#,\"version\":\"}
    candidata=${candidata%\"\}}
    if [ "$cola" = ",\"version\":\"$candidata\"}" ] && es_commit "$candidata" &&
      grep -Fq "\"$candidata\"" "$raiz/instaladas.json"; then
      version=$candidata
    fi
  fi
fi

directorio=$raiz/versiones/$version
node=$directorio/node_modules/.bin/node
cli=$directorio/apps/backtest/dist/encargo-cli.js
case "${1:-}" in
  correr)
    exec "$node" "$cli" correr --carpeta "$carpeta" --cache "$cache" --version "$version"
    ;;
  terminar)
    exec "$node" "$cli" terminar --carpeta "$carpeta"
    ;;
  *)
    echo "uso: backtest.sh correr | terminar" >&2
    exit 2
    ;;
esac
