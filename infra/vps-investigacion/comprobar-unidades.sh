#!/bin/bash
# Comprueba las unidades de systemd del VPS con `systemd-analyze verify` (ADR-0023 §13; PR 5d1 de
# su §14), en una raíz aparte con las unidades del sistema y los programas que nombran. Falla con
# cualquier aviso, como una directiva que esta versión de systemd no conoce. Lo corre CI, en el
# trabajo infra:vps.
set -euo pipefail

aqui=$(cd "$(dirname "$0")" && pwd)
raiz=$(mktemp -d)
trap 'rm -rf "$raiz"' EXIT

mkdir -p "$raiz/etc/systemd/system" "$raiz/usr/lib/systemd"
cp -a /usr/lib/systemd/system "$raiz/usr/lib/systemd/"
cp "$aqui"/systemd/* "$raiz/etc/systemd/system/"
# Los programas de cada ExecStart=, que verify comprueba que existen.
for programa in \
  /var/lib/buoh-actualizador/actual/research/python/.venv/bin/python \
  /usr/local/lib/buoh-motor/actualizador.sh \
  /usr/local/lib/buoh-motor/backtest.sh \
  /usr/local/bin/pnpm; do
  mkdir -p "$raiz$(dirname "$programa")"
  printf '#!/bin/sh\n' >"$raiz$programa"
  chmod 0755 "$raiz$programa"
done

unidades=()
for archivo in "$aqui"/systemd/*; do
  nombre=$(basename "$archivo")
  # Una plantilla se comprueba con una instancia: un commit.
  unidades+=("${nombre/@./@0123456789abcdef0123456789abcdef01234567.}")
done

estado=0
salida=$(cd "$raiz/etc/systemd/system" &&
  systemd-analyze verify --root="$raiz" --man=no "${unidades[@]}" 2>&1) || estado=$?
if [ "$estado" -ne 0 ] || [ -n "$salida" ]; then
  printf '%s\n' "$salida" >&2
  exit 1
fi
printf 'systemd-analyze verify: %d unidades sin avisos.\n' "${#unidades[@]}"
