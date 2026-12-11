#!/bin/bash
# Prepara el VPS del motor de investigación (ADR-0023 §8 y §9; ADR-0024 §9; PR 5d1 de ADR-0023
# §14). Lo ejecuta el propietario con sudo, desde un clon del repositorio sin cambios, en el commit
# que instala:
#
#   sudo infra/vps-investigacion/preparar.sh [--configuracion] [--credenciales]
#   sudo infra/vps-investigacion/preparar.sh --origen
#
# Instala los paquetes del sistema, uv y pnpm con su hash; cierra SSH a solo llaves, sin root;
# deja el cortafuegos con solo SSH y las actualizaciones de seguridad cada noche, con reinicio a las
# 04:00 UTC; crea los usuarios, las carpetas, la configuración y las tres credenciales del motor,
# cifradas con systemd-creds; instala las unidades de systemd y la regla de polkit; instala y prueba
# la versión de ese commit, y arranca el motor, buoh-backtest.path y el actualizador.
#
# Pide cada secreto en la terminal, sin mostrarlo ni pasarlo como argumento. Repetirlo no rompe
# nada: no vuelve a pedir la configuración ni las credenciales que ya existen, salvo con
# --configuracion o --credenciales, y desde otro commit destraba el actualizador con él. Con --origen
# solo cambia el origen de la API en la configuración, como en la mudanza de producción al VPS
# (ADR-0028 §12, paso 4), sin instalar nada más.
set -euo pipefail
umask 022

readonly UV_VERSION=0.13.9
readonly UV_SHA256=a7fbaff2b9a271d85c1bdb540941090fd1ce011797b4abeb48e4dcd39c2471d5
readonly PNPM_VERSION=12.14.0
readonly PNPM_SHA256=3910c3852136bed5bc1511b9137a45fd4357ed6b3970d9d08893641e9005867e
# El origen de la API (api_origin): https://<host>[:<puerto>], sin ruta, como check_origin en
# research/python/buoh_research/api_client.py, en minúsculas como lo compara. Lo pide el script: https://buoh-api.onrender.com en
# Render, o https://<IPv4 del VPS de producción> desde la mudanza (ADR-0028 §6 y §12).
readonly ORIGEN='^https://[a-z0-9.-]+(:[0-9]{1,5})?$'
readonly ACTUALIZADOR=/var/lib/buoh-actualizador
readonly MOTOR=/var/lib/buoh-motor
readonly CONFIG=/etc/buoh-motor
readonly CREDENCIALES=/etc/buoh-motor/credenciales
readonly LIB=/usr/local/lib/buoh-motor
readonly PNPM_DIR=/usr/local/lib/pnpm-$PNPM_VERSION

repositorio=$(cd "$(dirname "$0")/../.." && pwd)
readonly repositorio
temporal=$(mktemp -d)
readonly temporal
trap 'rm -rf "$temporal"' EXIT
commit=
pedir_configuracion=no
pedir_origen=no
pedir_credenciales=no

aviso() {
  printf 'preparar.sh: %s\n' "$*" >&2
}

fallo() {
  aviso "$*"
  exit 1
}

leer_secreto() {
  # $1: la pregunta; $2: la variable. Sin eco y sin pasar por la línea de comandos de ningún proceso.
  local valor
  IFS= read -r -s -p "$1: " valor
  printf '\n' >&2
  printf -v "$2" '%s' "$valor"
}

git_repo() {
  # El clon es del propietario y el script corre como root.
  git -c safe.directory="$repositorio" -C "$repositorio" "$@"
}

como_actualizador() {
  # Con un entorno limpio: el actualizador pasa su entorno a git, uv y pnpm.
  runuser -u buoh-actualizador -- env -i PATH=/usr/local/bin:/usr/bin:/bin LANG=C.UTF-8 \
    HOME="$ACTUALIZADOR/hogar" "$@"
}

argumentos() {
  local argumento
  for argumento in "$@"; do
    case $argumento in
      --configuracion) pedir_configuracion=si ;;
      --credenciales) pedir_credenciales=si ;;
      --origen) pedir_origen=si ;;
      *) fallo "uso: sudo $0 [--configuracion] [--credenciales], o sudo $0 --origen" ;;
    esac
  done
  if [ "$pedir_origen" = si ] && [ "$#" -gt 1 ]; then
    fallo "--origen va solo: solo cambia el origen de la API."
  fi
}

comprobar() {
  [ "$(id -u)" -eq 0 ] || fallo "ejecútalo con sudo."
  # shellcheck source=/dev/null
  . /etc/os-release
  if [ "${ID:-}" != ubuntu ] || [ "${VERSION_ID:-}" != 26.04 ]; then
    fallo "es para Ubuntu 26.04 LTS."
  fi
  [ "$(uname -m)" = x86_64 ] || fallo "los hashes de uv y pnpm son los de x86_64."
  if [ -z "${SUDO_USER:-}" ] || [ "$SUDO_USER" = root ]; then
    fallo "ejecútalo con sudo desde tu usuario, no como root."
  fi
  local casa
  casa=$(getent passwd "$SUDO_USER" | cut -d: -f6)
  # Sin una llave, cerrar SSH a solo llaves dejaría fuera al propietario.
  grep -q '^ssh-ed25519 ' "$casa/.ssh/authorized_keys" 2>/dev/null ||
    fallo "falta tu llave SSH Ed25519 en $casa/.ssh/authorized_keys."
  [ -z "$(git_repo status --porcelain)" ] || fallo "el clon tiene cambios sin commit."
  commit=$(git_repo rev-parse HEAD)
  [[ $commit =~ ^[0-9a-f]{40}$ ]] || fallo "no se pudo leer el commit."
}

paquetes() {
  aviso "paquetes del sistema"
  apt-get update -q
  DEBIAN_FRONTEND=noninteractive apt-get install -y -q --no-install-recommends \
    ca-certificates curl git polkitd ufw unattended-upgrades
}

actualizaciones() {
  aviso "actualizaciones de seguridad cada noche, con reinicio a las 04:00 UTC"
  timedatectl set-timezone Etc/UTC
  cat >/etc/apt/apt.conf.d/20auto-upgrades <<'FIN'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
FIN
  cat >/etc/apt/apt.conf.d/52buoh-unattended-upgrades <<'FIN'
// buoh (ADR-0023 §8): reinicia a las 04:00 UTC si una actualización lo pide.
Unattended-Upgrade::Automatic-Reboot "true";
Unattended-Upgrade::Automatic-Reboot-Time "04:00";
FIN
  install -d -m 0755 /etc/systemd/system/apt-daily-upgrade.timer.d
  cat >/etc/systemd/system/apt-daily-upgrade.timer.d/50-buoh.conf <<'FIN'
# buoh (ADR-0023 §8): instala cada noche, antes del reinicio de las 04:00 UTC.
[Timer]
OnCalendar=
OnCalendar=*-*-* 03:00
RandomizedDelaySec=15min
FIN
}

ssh_con_llave() {
  aviso "SSH: solo con llave, sin contraseñas ni root"
  # Antes que 50-cloud-init.conf: sshd toma el primer valor de cada opción.
  cat >/etc/ssh/sshd_config.d/10-buoh.conf <<'FIN'
# buoh (ADR-0023 §8): solo con llave, sin contraseñas ni root.
PubkeyAuthentication yes
AuthenticationMethods publickey
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
FIN
  sshd -t
  if systemctl is-active --quiet ssh.service; then
    systemctl reload ssh.service
  fi
}

cortafuegos() {
  aviso "cortafuegos: solo entra SSH"
  ufw default deny incoming
  ufw default allow outgoing
  ufw allow 22/tcp
  ufw --force enable
}

usuario() {
  # $1: el usuario, con su grupo; $2: su carpeta, que no crea.
  if ! id "$1" >/dev/null 2>&1; then
    useradd --system --user-group --no-create-home --home-dir "$2" --shell /usr/sbin/nologin "$1"
  fi
}

usuarios() {
  aviso "usuarios"
  getent group buoh-vista >/dev/null || groupadd --system buoh-vista
  usuario buoh-motor "$MOTOR"
  usuario buoh-backtest /nonexistent
  usuario buoh-actualizador "$ACTUALIZADOR/hogar"
  usuario buoh-compilador /var/cache/buoh-compilador
  # La caché y los encargos de la vista y de la repetición, entre el motor y buoh-backtest
  # (ADR-0024 §9), y el grupo de las carpetas dist/, que el actualizador da a las de cada versión.
  usermod -a -G buoh-vista buoh-motor
  usermod -a -G buoh-vista buoh-backtest
  usermod -a -G buoh-compilador buoh-actualizador
}

carpetas() {
  aviso "carpetas"
  install -d -m 0755 -o root -g root "$LIB"
  install -d -m 0750 -o root -g buoh-motor "$CONFIG"
  install -d -m 0700 -o root -g root "$CREDENCIALES"
  install -d -m 0755 -o buoh-actualizador -g buoh-actualizador "$ACTUALIZADOR" "$ACTUALIZADOR/hogar"
  # Las versiones, con el grupo del usuario que compila: el actualizador lo da a las carpetas dist/.
  install -d -m 0755 -o buoh-actualizador -g buoh-compilador "$ACTUALIZADOR/versiones"
  install -d -m 0755 -o buoh-motor -g buoh-motor "$MOTOR"
  # El estado lo lee el actualizador, por las versiones en uso; no lleva credenciales.
  install -d -m 2750 -o buoh-motor -g buoh-actualizador "$MOTOR/estado"
  install -d -m 0700 -o buoh-motor -g buoh-motor "$MOTOR/trabajo"
  # buoh-backtest lee la caché y los encargos, mueve cada encargo a en-curso/ y escribe sus
  # resultados.
  install -d -m 2750 -o buoh-motor -g buoh-vista "$MOTOR/cache" "$MOTOR/encargos" \
    "$MOTOR/encargos/preparando"
  install -d -m 2770 -o buoh-motor -g buoh-vista "$MOTOR/encargos/encargos" \
    "$MOTOR/encargos/en-curso" "$MOTOR/encargos/resultados"
}

descargar() {
  # $1: la URL; $2: su SHA-256; $3: el archivo.
  curl --proto '=https' --tlsv1.2 -fsSL -o "$3" "$1"
  printf '%s  %s\n' "$2" "$3" | sha256sum -c --quiet - || fallo "el hash de $1 no coincide."
}

herramientas() {
  if [ "$(/usr/local/bin/uv --version 2>/dev/null || true)" != "uv $UV_VERSION" ]; then
    aviso "uv $UV_VERSION"
    descargar "https://github.com/astral-sh/uv/releases/download/$UV_VERSION/uv-x86_64-unknown-linux-gnu.tar.gz" \
      "$UV_SHA256" "$temporal/uv.tar.gz"
    tar -xzf "$temporal/uv.tar.gz" -C "$temporal"
    install -m 0755 -o root -g root "$temporal/uv-x86_64-unknown-linux-gnu/uv" \
      "$temporal/uv-x86_64-unknown-linux-gnu/uvx" /usr/local/bin/
  fi
  if [ "$(/usr/local/bin/pnpm --version 2>/dev/null || true)" != "$PNPM_VERSION" ]; then
    aviso "pnpm $PNPM_VERSION"
    descargar "https://github.com/pnpm/pnpm/releases/download/v$PNPM_VERSION/pnpm-linux-x64.tar.gz" \
      "$PNPM_SHA256" "$temporal/pnpm.tar.gz"
    rm -rf "$PNPM_DIR"
    install -d -m 0755 -o root -g root "$PNPM_DIR"
    tar -xzf "$temporal/pnpm.tar.gz" -C "$PNPM_DIR" --no-same-owner
    chmod -R u=rwX,go=rX "$PNPM_DIR"
    ln -sfn "$PNPM_DIR/pnpm" /usr/local/bin/pnpm
  fi
}

leer_origen() {
  # Deja en `origen` el origen de la API que escribe el propietario.
  read -r -p "Origen de la API (https://buoh-api.onrender.com, o https://<IPv4 del VPS de producción> desde la mudanza): " origen
  [[ $origen =~ $ORIGEN ]] || fallo "el origen es https://<host>[:<puerto>], sin ruta."
}

cambiar_origen() {
  # Solo el api_origin de motor.json: lo demás queda igual. El motor lo lee al arrancar, así que se
  # reinicia: una búsqueda en curso sigue desde su último punto de control (ADR-0023).
  local archivo=$CONFIG/motor.json origen
  [ -f "$archivo" ] || fallo "--origen es para un VPS ya preparado."
  leer_origen
  ORIGEN_NUEVO=$origen python3 -c '
import json, os, sys
ruta = sys.argv[1]
with open(ruta, encoding="utf-8") as archivo:
    documento = json.load(archivo)
documento["api_origin"] = os.environ["ORIGEN_NUEVO"]
with open(ruta + ".parcial", "w", encoding="utf-8") as archivo:
    archivo.write(json.dumps(documento, separators=(",", ":"), sort_keys=True) + "\n")
' "$archivo"
  chown root:buoh-motor "$archivo.parcial"
  chmod 0640 "$archivo.parcial"
  mv -f "$archivo.parcial" "$archivo"
  systemctl restart buoh-motor.service
  aviso "el origen de la API es ahora $origen, y el motor se reinició con él."
}

configuracion() {
  local archivo=$CONFIG/motor.json cuenta endpoint origen
  if [ -f "$archivo" ] && [ "$pedir_configuracion" = no ]; then
    return
  fi
  aviso "configuración del motor"
  read -r -p "Cuenta de la credencial del motor (el UUID que dio «cuenta motor crear»): " cuenta
  [[ $cuenta =~ ^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$ ]] ||
    fallo "la cuenta es un UUID v7, en minúsculas."
  # El endpoint de R2 no abre nada, pero nombra la cuenta de Cloudflare: no se muestra.
  leer_secreto "Endpoint de R2 (https://…r2.cloudflarestorage.com)" endpoint
  [[ $endpoint =~ ^https://[A-Za-z0-9.-]+$ ]] ||
    fallo "el endpoint es https://<host>, sin ruta."
  leer_origen
  (
    umask 027
    printf '{"account_id":"%s","api_origin":"%s","cache_dir":"%s","jobs_dir":"%s","processes":%s,"r2_endpoint":"%s","state_dir":"%s","versions_dir":"%s","work_dir":"%s"}\n' \
      "$cuenta" "$origen" "$MOTOR/cache" "$MOTOR/encargos" "$(nproc)" "$endpoint" \
      "$MOTOR/estado" "$ACTUALIZADOR" "$MOTOR/trabajo" >"$archivo.parcial"
  )
  chown root:buoh-motor "$archivo.parcial"
  chmod 0640 "$archivo.parcial"
  mv -f "$archivo.parcial" "$archivo"
}

cifrar() {
  # $1: el nombre de la credencial; el valor llega por la entrada estándar.
  (
    umask 077
    systemd-creds encrypt --with-key=auto --name="$1" - "$CREDENCIALES/$1.cred"
  )
}

token_r2() {
  # $1: el nombre de la credencial; $2: el token de Cloudflare. Deja su identificador en
  # `identificador`.
  local secreto
  leer_secreto "$2, Access Key ID" identificador
  leer_secreto "$2, Secret Access Key" secreto
  [[ $identificador =~ ^[A-Za-z0-9]{16,128}$ ]] ||
    fallo "el Access Key ID de $2 no tiene su forma."
  [[ $secreto =~ ^[A-Za-z0-9]{16,128}$ ]] ||
    fallo "la Secret Access Key de $2 no tiene su forma."
  printf '{"access_key_id":"%s","secret_access_key":"%s"}' "$identificador" "$secreto" |
    cifrar "$1"
}

credenciales() {
  local nombre faltan=no token identificador lectura
  for nombre in api-motor r2-motor-lectura r2-motor-investigacion; do
    [ -f "$CREDENCIALES/$nombre.cred" ] || faltan=si
  done
  if [ "$faltan" = no ] && [ "$pedir_credenciales" = no ]; then
    return
  fi
  aviso "credenciales del motor, cifradas con systemd-creds"
  if systemd-creds has-tpm2 >/dev/null 2>&1; then
    aviso "con el TPM del VPS"
  else
    aviso "sin TPM: la clave del cifrado queda en este disco y solo la lee root (ADR-0023 §8)"
  fi
  leer_secreto "Credencial del motor (buoh_motor_…)" token
  [[ $token =~ ^buoh_motor_[A-Za-z0-9_-]{43}$ ]] ||
    fallo "la credencial del motor es buoh_motor_ y 43 caracteres."
  printf '%s' "$token" | cifrar api-motor
  token=
  token_r2 r2-motor-lectura motor-lectura
  lectura=$identificador
  token_r2 r2-motor-investigacion motor-investigacion
  [ "$lectura" != "$identificador" ] || fallo "cada bucket tiene su propio token de R2."
}

unidades() {
  aviso "unidades de systemd y regla de polkit"
  local aqui
  aqui=$(dirname "$0")
  install -m 0755 -o root -g root "$aqui/actualizador.sh" "$aqui/backtest.sh" "$LIB/"
  install -m 0644 -o root -g root "$aqui"/systemd/* /etc/systemd/system/
  install -m 0644 -o root -g root "$aqui/polkit/50-buoh-motor.rules" /etc/polkit-1/rules.d/
  systemctl daemon-reload
  systemctl try-reload-or-restart polkit.service
}

version() {
  aviso "versión $commit"
  # Sin otra orden del actualizador entre medias: arrancar los vuelve a poner en marcha.
  systemctl stop buoh-motor-actualizar.timer buoh-motor-actualizar.service \
    buoh-motor-probar.service 2>/dev/null || true
  if [ ! -x "$ACTUALIZADOR/actual/research/python/.venv/bin/python" ]; then
    # La primera vez, el actualizador corre desde el árbol de este commit.
    rm -rf "$ACTUALIZADOR/arranque"
    como_actualizador mkdir "$ACTUALIZADOR/arranque"
    git -c safe.directory="$repositorio" -C "$repositorio" archive --format=tar "$commit" |
      como_actualizador tar -x -C "$ACTUALIZADOR/arranque"
    (
      cd "$ACTUALIZADOR/arranque/research/python"
      como_actualizador env UV_PYTHON_INSTALL_DIR="$ACTUALIZADOR/python" \
        UV_CACHE_DIR="$ACTUALIZADOR/cache/uv" UV_PYTHON_PREFERENCE=only-managed \
        UV_PROJECT_ENVIRONMENT="$ACTUALIZADOR/arranque/research/python/.venv" \
        uv sync --locked --no-build --no-dev
    )
  fi
  como_actualizador "$LIB/actualizador.sh" instalar --raiz "$ACTUALIZADOR" --commit "$commit" ||
    fallo "no se pudo armar la versión (el motivo está arriba)."
  aviso "pruebas de la versión, sin red (unos 15 minutos)"
  systemctl start buoh-motor-probar.service ||
    fallo "las pruebas fallaron: journalctl -u buoh-motor-probar -u 'buoh-motor-compilar@*'."
  [ "$(readlink "$ACTUALIZADOR/actual")" = "versiones/$commit" ] ||
    fallo "la versión no quedó lista: journalctl -u buoh-motor-probar -u 'buoh-motor-compilar@*'."
  rm -rf "$ACTUALIZADOR/arranque"
}

arrancar() {
  aviso "arranque del motor, de buoh-backtest.path y del actualizador"
  systemctl enable --now buoh-motor-actualizar.timer buoh-backtest.path
  systemctl enable buoh-motor.service
  systemctl restart buoh-motor.service
  aviso "listo, con la versión $commit. Estado: systemctl status buoh-motor"
}

argumentos "$@"
comprobar
if [ "$pedir_origen" = si ]; then
  cambiar_origen
  exit 0
fi
paquetes
actualizaciones
ssh_con_llave
cortafuegos
usuarios
carpetas
herramientas
configuracion
credenciales
unidades
version
arrancar
