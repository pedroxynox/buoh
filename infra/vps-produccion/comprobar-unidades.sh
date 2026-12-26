#!/bin/bash
# Comprueba las unidades de systemd del VPS de producción con `systemd-analyze verify` (ADR-0028
# §4), en una raíz aparte con las unidades del sistema, los usuarios y los programas que nombran.
# Falla con cualquier aviso, como una directiva que esta versión de systemd no conoce. Lo corre CI,
# en el trabajo infra:vps; las demás pruebas de las unidades están en scripts/vps-produccion.test.mjs.
set -euo pipefail

aqui=$(cd "$(dirname "$0")" && pwd)
raiz=$(mktemp -d)
trap 'rm -rf "$raiz"' EXIT

mkdir -p "$raiz/etc/systemd/system" "$raiz/usr/lib/systemd"
cp -a /usr/lib/systemd/system "$raiz/usr/lib/systemd/"
cp "$aqui"/systemd/* "$raiz/etc/systemd/system/"
# La unidad de PostgreSQL de Ubuntu, que nombran After= y Requires=.
printf '[Unit]\nDescription=PostgreSQL\n[Service]\nType=oneshot\nExecStart=/bin/true\n' \
  >"$raiz/etc/systemd/system/postgresql.service"
# Los programas de cada ExecStart=, que verify comprueba que existen.
for programa in \
  /var/lib/buoh-produccion/actual/node_modules/.bin/node \
  /usr/local/lib/buoh-produccion/arrancar.sh \
  /usr/local/lib/buoh-produccion/vigilar.sh \
  /usr/local/lib/buoh-produccion/copias.sh \
  /usr/local/lib/buoh-produccion/mudanza.sh \
  /usr/bin/python3; do
  mkdir -p "$raiz$(dirname "$programa")"
  printf '#!/bin/sh\n' >"$raiz$programa"
  chmod 0755 "$raiz$programa"
done

unidades=()
for archivo in "$aqui"/systemd/*; do
  nombre=$(basename "$archivo")
  # Una plantilla se comprueba con una instancia: la de cada una en el VPS.
  case $nombre in
    buoh-ingesta@.service) unidades+=(buoh-ingesta@1.service) ;;
    buoh-senales@.service) unidades+=(buoh-senales@1.service) ;;
    buoh-copias@.service) unidades+=(buoh-copias@full.service) ;;
    buoh-actualizar@.service) unidades+=(buoh-actualizar@revisar.service) ;;
    buoh-cerrojo@.service) unidades+=(buoh-cerrojo@render.service) ;;
    buoh-vigilar-operaciones@.service)
      unidades+=(buoh-vigilar-operaciones@exito.service buoh-vigilar-operaciones@fallo.service)
      ;;
    *) unidades+=("$nombre") ;;
  esac
done

estado=0
salida=$(cd "$raiz/etc/systemd/system" &&
  systemd-analyze verify --root="$raiz" --man=no "${unidades[@]}" 2>&1) || estado=$?
if [ "$estado" -ne 0 ] || [ -n "$salida" ]; then
  printf '%s\n' "$salida" >&2
  exit 1
fi
printf 'systemd-analyze verify: %d unidades sin avisos.\n' "${#unidades[@]}"
