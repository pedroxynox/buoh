#!/bin/bash
# Prepara el VPS de producción (ADR-0028 §2 a §11; PR 1 y 2 de su §15). Lo ejecuta el propietario con
# sudo, desde un clon del repositorio sin cambios:
#
#   sudo infra/vps-produccion/preparar.sh [--credenciales] [--ensayo] [--render]
#   sudo infra/vps-produccion/preparar.sh --agente
#
# Instala PostgreSQL 18, pgBackRest y Caddy en su versión fijada, y pnpm con su hash; deja SSH con solo llaves, sin
# root y solo para el propietario y el usuario agente, con el aviso de cada entrada del agente; el
# cortafuegos con solo SSH, HTTP y HTTPS; las actualizaciones de seguridad cada noche, salvo las de
# PostgreSQL y Caddy, y el reinicio, si hace falta, los sábados a las 04:00 UTC. Crea los usuarios,
# las carpetas, la configuración y las credenciales, cifradas con systemd-creds; la base buoh, con
# su dueño, cerrada a internet; e instala las unidades de systemd y la regla de polkit del
# actualizador. Arranca solo PostgreSQL, Caddy, el actualizador, que arma el código desde main, y
# las vigilancias del sistema y de la entrada del agente: la captura, las operaciones, la API, la
# vigilancia de la web y las copias no arrancan hasta la mudanza (§12). Desde el PR 4 de ADR-0026
# §13 instala también el motor de señales, buoh-senales@, con su usuario, la contraseña de su rol y
# el token senales, sin arrancarlo: lo arranca el agente (runbook, «El motor de señales»).
#
# Pide cada secreto en la terminal, sin mostrarlo ni pasarlo como argumento. Repetirlo no rompe
# nada: no vuelve a pedir lo que ya existe, salvo las credenciales con --credenciales, también el
# token senales, el token del ensayo con --ensayo y la credencial dueña de Render con --render (§8 y
# §12; PR 3 de §15). Con
# --agente solo añade otra llave del agente, sin instalar nada más.
set -euo pipefail
umask 022

readonly CADDY_VERSION=2.11.9
# La huella de la llave con que firma su repositorio de paquetes (dl.cloudsmith.io/public/caddy).
readonly CADDY_LLAVE=65760C51EDEA2017CEA2CA15155B6D79CA56EA34
readonly CONFIG=/etc/buoh-produccion
readonly CREDENCIALES=/etc/buoh-produccion/credenciales
readonly LIB=/usr/local/lib/buoh-produccion
readonly PRODUCCION=/var/lib/buoh-produccion
readonly PG_CONFIG=/etc/postgresql/18/main
# pnpm, que instala Node 24.22.0 de devEngines con su hash (§4), como en el VPS del motor.
readonly PNPM_VERSION=12.14.0
readonly PNPM_SHA256=3910c3852136bed5bc1511b9137a45fd4357ed6b3970d9d08893641e9005867e
readonly PNPM_DIR=/usr/local/lib/pnpm-$PNPM_VERSION

aqui=$(cd "$(dirname "$0")" && pwd)
readonly aqui
repositorio=$(cd "$aqui/../.." && pwd)
readonly repositorio
temporal=$(mktemp -d)
readonly temporal
trap 'rm -rf "$temporal"' EXIT
pedir_credenciales=no
pedir_ensayo=no
pedir_render=no
pedir_agente=no
cambiado=no
caddy_cambiado=no
direccion_ip=

aviso() {
  printf 'preparar.sh: %s\n' "$*" >&2
}

fallo() {
  aviso "$*"
  exit 1
}

leer_secreto() {
  # $1: la pregunta; $2: la variable, que no puede llamarse como esta local. Sin eco y sin pasar por
  # la línea de comandos de ningún proceso.
  local leido_sin_eco
  IFS= read -r -s -p "$1: " leido_sin_eco
  printf '\n' >&2
  printf -v "$2" '%s' "$leido_sin_eco"
}

instalar() {
  # Como install, y deja cambiado=si si el archivo de destino era otro: así una repetición solo
  # reinicia lo que cambió. $@: las opciones de install, el origen y el destino, en ese orden.
  local destino=${*: -1} origen=${*: -2:1}
  if ! cmp -s "$origen" "$destino"; then
    cambiado=si
  fi
  install "$@"
}

git_repo() {
  # El clon es del propietario y el script corre como root.
  git -c safe.directory="$repositorio" -C "$repositorio" "$@"
}

argumentos() {
  local argumento
  for argumento in "$@"; do
    case $argumento in
      --credenciales) pedir_credenciales=si ;;
      --ensayo) pedir_ensayo=si ;;
      --render) pedir_render=si ;;
      --agente) pedir_agente=si ;;
      *) fallo "uso: sudo $0 [--credenciales] [--ensayo] [--render], o sudo $0 --agente" ;;
    esac
  done
  if [ "$pedir_agente" = si ] && [ "$#" -gt 1 ]; then
    fallo "--agente va solo: solo añade una llave del agente."
  fi
}

comprobar() {
  [ "$(id -u)" -eq 0 ] || fallo "ejecútalo con sudo."
  # shellcheck source=/dev/null
  . /etc/os-release
  if [ "${ID:-}" != ubuntu ] || [ "${VERSION_ID:-}" != 26.04 ]; then
    fallo "es para Ubuntu 26.04 LTS."
  fi
  [ "$(uname -m)" = x86_64 ] || fallo "el paquete de Caddy fijado es el de x86_64."
  if [ -z "${SUDO_USER:-}" ] || [ "$SUDO_USER" = root ] || [ "$SUDO_USER" = agente ]; then
    fallo "ejecútalo con sudo desde tu usuario, no como root ni como agente."
  fi
  local casa
  casa=$(getent passwd "$SUDO_USER" | cut -d: -f6)
  # Sin una llave, cerrar SSH a solo llaves dejaría fuera al propietario.
  grep -q '^ssh-ed25519 ' "$casa/.ssh/authorized_keys" 2>/dev/null ||
    fallo "falta tu llave SSH Ed25519 en $casa/.ssh/authorized_keys."
  [ -z "$(git_repo status --porcelain)" ] || fallo "el clon tiene cambios sin commit."
}

paquetes() {
  aviso "paquetes del sistema: PostgreSQL 18, pgBackRest y lo demás"
  apt-get update -q
  # --no-upgrade: repetir el script no actualiza PostgreSQL fuera de su ventana (§11).
  DEBIAN_FRONTEND=noninteractive apt-get install -y -q --no-install-recommends --no-upgrade \
    ca-certificates curl git gnupg pgbackrest polkitd postgresql-18 python3 ssl-cert ufw \
    unattended-upgrades
}

descargar() {
  # $1: la URL; $2: su SHA-256; $3: el archivo.
  curl --proto '=https' --tlsv1.2 -fsSL -o "$3" "$1"
  printf '%s  %s\n' "$2" "$3" | sha256sum -c --quiet - || fallo "el hash de $1 no coincide."
}

instalar_pnpm() {
  if [ "$(/usr/local/bin/pnpm --version 2>/dev/null || true)" = "$PNPM_VERSION" ]; then
    return
  fi
  aviso "pnpm $PNPM_VERSION"
  descargar "https://github.com/pnpm/pnpm/releases/download/v$PNPM_VERSION/pnpm-linux-x64.tar.gz" \
    "$PNPM_SHA256" "$temporal/pnpm.tar.gz"
  rm -rf "$PNPM_DIR"
  install -d -m 0755 -o root -g root "$PNPM_DIR"
  tar -xzf "$temporal/pnpm.tar.gz" -C "$PNPM_DIR" --no-same-owner
  chmod -R u=rwX,go=rX "$PNPM_DIR"
  ln -sfn "$PNPM_DIR/pnpm" /usr/local/bin/pnpm
}

instalar_caddy() {
  if [ "$(dpkg-query -W -f '${Version}' caddy 2>/dev/null || true)" = "$CADDY_VERSION" ]; then
    return
  fi
  aviso "Caddy $CADDY_VERSION, de su repositorio de paquetes firmado"
  curl --proto '=https' --tlsv1.2 -fsSL -o "$temporal/caddy.asc" \
    https://dl.cloudsmith.io/public/caddy/stable/gpg.key
  local huella
  huella=$(gpg --show-keys --with-colons "$temporal/caddy.asc" 2>/dev/null |
    awk -F: '$1 == "fpr" { print $10; exit }')
  [ "$huella" = "$CADDY_LLAVE" ] || fallo "la llave del repositorio de Caddy no es la esperada."
  gpg --dearmor <"$temporal/caddy.asc" >"$temporal/caddy.gpg"
  install -m 0644 -o root -g root "$temporal/caddy.gpg" \
    /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  printf '%s\n' 'deb [signed-by=/usr/share/keyrings/caddy-stable-archive-keyring.gpg] https://dl.cloudsmith.io/public/caddy/stable/deb/debian any-version main' \
    >/etc/apt/sources.list.d/caddy-stable.list
  apt-get update -q
  apt-mark unhold caddy >/dev/null 2>&1 || true
  DEBIAN_FRONTEND=noninteractive apt-get install -y -q --no-install-recommends \
    --allow-downgrades "caddy=$CADDY_VERSION"
  # El agente la cambia en una ventana, con un PR que cambia CADDY_VERSION (§11).
  apt-mark hold caddy >/dev/null
}

actualizaciones() {
  aviso "actualizaciones de seguridad cada noche, salvo PostgreSQL y Caddy"
  timedatectl set-timezone Etc/UTC
  cat >/etc/apt/apt.conf.d/20auto-upgrades <<'FIN'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
FIN
  install -m 0644 -o root -g root "$aqui/sistema/unattended-upgrades.conf" \
    /etc/apt/apt.conf.d/52buoh-unattended-upgrades
  install -d -m 0755 /etc/systemd/system/apt-daily-upgrade.timer.d
  cat >/etc/systemd/system/apt-daily-upgrade.timer.d/50-buoh.conf <<'FIN'
# buoh (ADR-0028 §11): instala cada noche a las 03:00 UTC.
[Timer]
OnCalendar=
OnCalendar=*-*-* 03:00
RandomizedDelaySec=15min
FIN
}

usuario() {
  # $1: el usuario de sistema, con su grupo y sin inicio de sesión.
  if ! id "$1" >/dev/null 2>&1; then
    useradd --system --user-group --no-create-home --home-dir /nonexistent \
      --shell /usr/sbin/nologin "$1"
  fi
}

usuarios() {
  aviso "usuarios"
  usuario buoh-ingesta
  usuario buoh-operaciones
  usuario buoh-api
  usuario buoh-senales
  usuario buoh-vigilancia
  usuario buoh-actualizador
  usuario buoh-cerrojo
  if ! id agente >/dev/null 2>&1; then
    useradd --create-home --shell /bin/bash agente
  fi
  # Sin contraseña: solo entra con su llave. Lee los registros sin sudo (§7).
  usermod -p '*' agente
  usermod -a -G adm,systemd-journal agente
  local sudoers=$temporal/50-buoh-agente
  cat >"$sudoers" <<'FIN'
# buoh (ADR-0028 §7): el agente es administrador, como decidió el propietario el 2026-12-09, sin
# contraseña porque no puede escribirla. Usa sudo solo cuando la tarea lo pide.
agente ALL=(ALL:ALL) NOPASSWD: ALL
FIN
  visudo -cqf "$sudoers" || fallo "la regla de sudo del agente no vale."
  install -m 0440 -o root -g root "$sudoers" /etc/sudoers.d/50-buoh-agente
}

llave_agente() {
  # La primera vez, o con --agente, añade una llave: la anterior sigue hasta que el propietario la
  # quita, después de comprobar que la nueva entra (ADR-0028 §7; runbook, «La llave del agente»).
  local archivo=/home/agente/.ssh/authorized_keys linea
  if [ -s "$archivo" ] && [ "$pedir_agente" = no ]; then
    return
  fi
  aviso "la llave del agente: la línea de su archivo .pub, que creaste en tu PC sin frase de paso"
  IFS= read -r -p "Llave pública del agente (ssh-ed25519 …): " linea
  [[ $linea =~ ^ssh-ed25519\ [A-Za-z0-9+/]{68}(\ [^[:cntrl:]]*)?$ ]] ||
    fallo "la llave es una línea ssh-ed25519 de un archivo .pub."
  install -d -m 0700 -o agente -g agente /home/agente/.ssh
  touch "$archivo"
  if ! grep -qxF "$linea" "$archivo"; then
    cat "$archivo" >"$archivo.parcial"
    printf '%s\n' "$linea" >>"$archivo.parcial"
    chown agente:agente "$archivo.parcial"
    chmod 0600 "$archivo.parcial"
    mv -f "$archivo.parcial" "$archivo"
  fi
  aviso "  $(grep -c '^ssh-ed25519 ' "$archivo") llave(s) del agente en $archivo"
}

ssh_con_llave() {
  aviso "SSH: solo con llave, sin contraseñas ni root, para $SUDO_USER y agente"
  # Antes que 50-cloud-init.conf: sshd toma el primer valor de cada opción.
  cat >/etc/ssh/sshd_config.d/10-buoh.conf <<FIN
# buoh (ADR-0028 §7): solo con llave, sin contraseñas ni root, y solo el propietario y el agente.
PubkeyAuthentication yes
AuthenticationMethods publickey
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
UsePAM yes
AllowUsers $SUDO_USER agente
FIN
  sshd -t
  # Las penalizaciones por origen de OpenSSH frenan los intentos repetidos: vienen encendidas desde
  # OpenSSH 9.8, y el script comprueba que siguen así.
  local penalizaciones
  penalizaciones=$(sshd -T 2>/dev/null | awk '$1 == "persourcepenalties" { $1 = ""; print }')
  if [ -z "$penalizaciones" ] || [ "$penalizaciones" = " no" ]; then
    fallo "PerSourcePenalties está apagado en sshd."
  fi
  aviso "  PerSourcePenalties:$penalizaciones"
  # La entrada del agente avisa al propietario antes de abrir la sesión (§7 y §10).
  local linea='session required pam_exec.so quiet /usr/local/lib/buoh-produccion/vigilar.sh entrada'
  grep -qxF "$linea" /etc/pam.d/sshd || printf '# buoh (ADR-0028 §7)\n%s\n' "$linea" >>/etc/pam.d/sshd
  if systemctl is-active --quiet ssh.service; then
    systemctl reload ssh.service
  fi
}

cortafuegos() {
  aviso "cortafuegos: solo entran SSH, HTTP y HTTPS"
  ufw default deny incoming
  ufw default allow outgoing
  ufw allow 22/tcp
  ufw allow 80/tcp
  ufw allow 443/tcp
  ufw --force enable
}

carpetas() {
  aviso "carpetas"
  install -d -m 0755 -o root -g root "$LIB" "$CONFIG"
  install -d -m 0700 -o root -g root "$CREDENCIALES"
  # Las versiones del código y el enlace actual, que escribe el actualizador y leen los demás.
  install -d -m 0755 -o buoh-actualizador -g buoh-actualizador "$PRODUCCION" "$PRODUCCION/versiones"
  install -d -m 0700 -o buoh-actualizador -g buoh-actualizador "$PRODUCCION/hogar"
}

direccion() {
  local archivo=$CONFIG/direccion.env
  if [ -f "$archivo" ]; then
    # shellcheck source=/dev/null
    direccion_ip=$(. "$archivo" && printf '%s' "$BUOH_IP")
    return
  fi
  aviso "la dirección pública"
  read -r -p "IPv4 pública del VPS (la del panel de OVHcloud): " direccion_ip
  [[ $direccion_ip =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || fallo "la dirección es una IPv4."
  ip -4 -o addr show scope global | awk '{ print $4 }' | cut -d/ -f1 | grep -qxF "$direccion_ip" ||
    fallo "$direccion_ip no es una dirección de este VPS."
  printf 'BUOH_IP=%s\n' "$direccion_ip" >"$archivo"
  # El origen público de la API (§6). Cambiarlo cierra las sesiones abiertas una vez.
  printf 'BUOH_API_ORIGIN=https://%s\n' "$direccion_ip" >"$CONFIG/api.env"
  chmod 0644 "$archivo" "$CONFIG/api.env"
}

cifrar() {
  # $1: el nombre de la credencial; el valor llega por la entrada estándar. Sin nombre dentro, para
  # que cada unidad la cargue con el de la variable que la lee (arrancar.sh).
  (
    umask 077
    systemd-creds encrypt --with-key=auto --name= - "$CREDENCIALES/$1.cred"
  )
}

generar() {
  # $1: el nombre de la credencial: 32 bytes al azar, en base64url sin relleno (43 caracteres).
  head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n' | cifrar "$1"
}

pedir() {
  # $1: la credencial; $2: la pregunta; $3: la expresión que valida el valor.
  local valor
  leer_secreto "$2" valor
  [[ $valor =~ $3 ]] || fallo "$2: no tiene su forma."
  printf '%s' "$valor" | cifrar "$1"
}

token_r2() {
  # $1: el token de Cloudflare (ingesta, operaciones…). Deja su identificador en `identificador`.
  local secreto
  leer_secreto "Token $1 de R2, Access Key ID" identificador
  leer_secreto "Token $1 de R2, Secret Access Key" secreto
  [[ $identificador =~ ^[A-Za-z0-9]{16,128}$ ]] || fallo "el Access Key ID de $1 no tiene su forma."
  [[ $secreto =~ ^[A-Za-z0-9]{16,128}$ ]] || fallo "la Secret Access Key de $1 no tiene su forma."
  printf '%s' "$identificador" | cifrar "r2-$1-id"
  printf '%s' "$secreto" | cifrar "r2-$1-secreto"
}

readonly CLAVE='^[A-Za-z0-9+/]{43}=$'
readonly HEALTHCHECKS='^https://hc-ping\.com/[0-9a-f-]{36}$'
readonly POSTGRES=(buoh ingesta api api-lectura salud agente publicacion lotes)
readonly TOKENS=(ingesta operaciones salud lotes api api-investigacion copias)
readonly VIGILANCIAS=(operaciones salud web copias sistema agente actualizador)

vigilancias() {
  # $1: si, para pedirlas todas; no, solo las que faltan, como la del actualizador en un VPS que se
  # preparó con el PR 1.
  local nombre primera=si
  for nombre in "${VIGILANCIAS[@]}"; do
    if [ "$1" = si ] || [ ! -f "$CREDENCIALES/hc-$nombre.cred" ]; then
      if [ "$primera" = si ]; then
        aviso "Healthchecks.io: la dirección de cada vigilancia (https://hc-ping.com/…)"
        primera=no
      fi
      pedir "hc-$nombre" "Vigilancia $nombre" "$HEALTHCHECKS"
    fi
  done
}

credenciales() {
  local nombre faltan=no identificador vistos=() visto clave confirmacion requeridas=()
  requeridas+=("${POSTGRES[@]/#/postgres-}" r2-endpoint copias-clave api-password-pepper)
  requeridas+=(api-totp-key api-token-key api-motor-ips)
  for nombre in "${TOKENS[@]}"; do
    requeridas+=("r2-$nombre-id" "r2-$nombre-secreto")
  done
  for nombre in "${requeridas[@]}"; do
    [ -f "$CREDENCIALES/$nombre.cred" ] || faltan=si
  done
  if [ "$faltan" = no ] && [ "$pedir_credenciales" = no ]; then
    vigilancias no
    return
  fi
  aviso "credenciales, cifradas con systemd-creds"
  if systemd-creds has-tpm2 >/dev/null 2>&1; then
    aviso "con el TPM del VPS"
  else
    aviso "sin TPM: la clave del cifrado queda en este disco y solo la lee root (ADR-0023 §8)"
  fi
  # Las contraseñas de los roles de PostgreSQL, nuevas (§8), solo si faltan: --credenciales no las
  # cambia. Las pone a cada rol buoh-operaciones; la de buoh, este script.
  for nombre in "${POSTGRES[@]}"; do
    [ -f "$CREDENCIALES/postgres-$nombre.cred" ] || generar "postgres-$nombre"
  done
  aviso "R2: el endpoint y los tokens nuevos del runbook («Los tokens de R2»)"
  pedir r2-endpoint "Endpoint de R2 (https://…r2.cloudflarestorage.com)" '^https://[A-Za-z0-9.-]+$'
  for nombre in "${TOKENS[@]}"; do
    token_r2 "$nombre"
    for visto in "${vistos[@]}"; do
      [ "$visto" != "$identificador" ] || fallo "cada uso tiene su propio token de R2."
    done
    vistos+=("$identificador")
  done
  aviso "Render: copia cada valor de la página Environment de buoh-api"
  pedir api-password-pepper BUOH_API_PASSWORD_PEPPER "$CLAVE"
  pedir api-totp-key BUOH_API_TOTP_KEY "$CLAVE"
  pedir api-token-key BUOH_API_TOKEN_KEY "$CLAVE"
  pedir api-motor-ips BUOH_API_MOTOR_IPS '^[0-9A-Fa-f:.]+(,[0-9A-Fa-f:.]+)*$'
  vigilancias si
  if [ ! -f "$CREDENCIALES/copias-clave.cred" ]; then
    # La clave de cifrado de las copias (§8): sin ella, las copias no se pueden leer. Se muestra una
    # sola vez, en tu terminal, para que la guardes fuera del VPS.
    clave=$(head -c 48 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n')
    printf '\nClave de las copias (guárdala ahora, con la frase de tu llave SSH):\n%s\n\n' \
      "$clave" >/dev/tty
    IFS= read -r -p "Escribe «guardada» cuando la tengas fuera del VPS: " confirmacion
    [ "$confirmacion" = guardada ] || fallo "sin la clave guardada fuera, una copia no se podría leer."
    printf '%s' "$clave" | cifrar copias-clave
    clave=
    clear >/dev/tty 2>/dev/null || true
  fi
}

senales() {
  # El motor de señales (ADR-0026 §10; PR 4 de su §13), aparte de credenciales, para que un VPS ya
  # preparado solo pida lo suyo: la contraseña de buoh_senales, que genera si falta y le pone
  # buoh-operaciones, y el token senales de R2, si falta o con --credenciales.
  local nombre visto identificador
  [ -f "$CREDENCIALES/postgres-senales.cred" ] || generar postgres-senales
  if [ -f "$CREDENCIALES/r2-senales-id.cred" ] && [ "$pedir_credenciales" = no ]; then
    return
  fi
  aviso "el token senales de R2: Object Read only, solo para buoh-captura (runbook, «El motor de señales»)"
  token_r2 senales
  for nombre in "${TOKENS[@]}"; do
    [ -f "$CREDENCIALES/r2-$nombre-id.cred" ] || continue
    visto=$(systemd-creds decrypt --name= "$CREDENCIALES/r2-$nombre-id.cred" -)
    if [ "$visto" = "$identificador" ]; then
      # Sin él, la repetición siguiente lo vuelve a pedir.
      rm -f "$CREDENCIALES/r2-senales-id.cred" "$CREDENCIALES/r2-senales-secreto.cred"
      fallo "cada uso tiene su propio token de R2."
    fi
  done
  visto=
}

ensayo() {
  if [ "$pedir_ensayo" = no ]; then
    return
  fi
  aviso "el token ensayo de R2, solo para buoh-ensayo (§12)"
  token_r2 ensayo
}

render() {
  if [ "$pedir_render" = no ]; then
    return
  fi
  # La credencial dueña de Render, temporal: copia la base y retiene el cerrojo en la mudanza (§8 y
  # §12). Se borra el día 8 (§13).
  aviso "la credencial dueña de Render, solo para la mudanza (§12)"
  pedir render-dueno "External Database URL de buoh-postgres en Render (postgresql://…)" \
    '^postgres(ql)?://[A-Za-z0-9_]+:[A-Za-z0-9]+@[A-Za-z0-9.-]+(:[0-9]+)?/[A-Za-z0-9_]+$'
}

verificador_scram() {
  # El verificador SCRAM-SHA-256 de la contraseña que llega por la entrada estándar, como lo guarda
  # PostgreSQL: así la contraseña no viaja en claro hasta el servidor, como en buoh-operaciones
  # (ADR-0018 §8). Las comillas simples son a propósito: el programa es Python, no lo expande bash.
  # shellcheck disable=SC2016
  python3 -c '
import base64, hashlib, hmac, os, sys
clave = sys.stdin.buffer.read()
sal = os.urandom(16)
salada = hashlib.pbkdf2_hmac("sha256", clave, sal, 4096)
cliente = hmac.new(salada, b"Client Key", "sha256").digest()
servidor = hmac.new(salada, b"Server Key", "sha256").digest()
b64 = lambda datos: base64.b64encode(datos).decode()
print(f"SCRAM-SHA-256$4096:{b64(sal)}${b64(hashlib.sha256(cliente).digest())}:{b64(servidor)}", end="")
'
}

postgresql() {
  aviso "PostgreSQL 18: cerrada a internet, con TLS y la base buoh"
  cambiado=no
  instalar -m 0644 -o postgres -g postgres "$aqui/sistema/postgresql.conf" "$PG_CONFIG/conf.d/50-buoh.conf"
  instalar -m 0640 -o postgres -g postgres "$aqui/sistema/pg_hba.conf" "$PG_CONFIG/pg_hba.conf"
  install -d -m 0755 /etc/systemd/system/postgresql@18-main.service.d
  instalar -m 0644 -o root -g root "$aqui/sistema/postgresql-servicio.conf" \
    /etc/systemd/system/postgresql@18-main.service.d/50-buoh.conf
  install -d -m 0755 /etc/pgbackrest
  install -m 0640 -o root -g postgres "$aqui/sistema/pgbackrest.conf" /etc/pgbackrest/pgbackrest.conf
  systemctl daemon-reload
  # Solo si cambió su configuración: después de la mudanza, reiniciar corta la captura y la web.
  if [ "$cambiado" = si ] || ! systemctl is-active --quiet postgresql@18-main.service; then
    systemctl restart postgresql@18-main.service
  fi
  local verificador
  verificador=$(systemd-creds decrypt --name= "$CREDENCIALES/postgres-buoh.cred" - | verificador_scram)
  # Por la entrada estándar: el verificador no pasa por la línea de comandos de psql.
  runuser -u postgres -- psql -X -q -v ON_ERROR_STOP=1 -d postgres <<FIN
-- buoh, la credencial dueña, como la de Render: crea los demás roles y no es superusuario (§5).
DO \$\$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'buoh') THEN
    CREATE ROLE buoh LOGIN CREATEROLE;
  END IF;
END \$\$;
ALTER ROLE buoh PASSWORD '$verificador';
SELECT 'CREATE DATABASE buoh OWNER buoh' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'buoh')
\gexec
FIN
}

registros() {
  cambiado=no
  install -d -m 0755 /etc/systemd/journald.conf.d
  instalar -m 0644 -o root -g root "$aqui/sistema/journald.conf" /etc/systemd/journald.conf.d/50-buoh.conf
  if [ "$cambiado" = si ]; then
    systemctl restart systemd-journald.service
  fi
}

unidades() {
  aviso "scripts, unidades de systemd y Caddy"
  install -m 0755 -o root -g root "$aqui/arrancar.sh" "$aqui/vigilar.sh" "$aqui/copias.sh" \
    "$aqui/mudanza.sh" "$aqui/cuenta.sh" "$LIB/"
  install -m 0644 -o root -g root "$aqui/vigilar-operaciones.mjs" "$aqui/actualizador.py" \
    "$aqui/sistema/postgresql-copias.conf" "$LIB/"
  # La vigilancia de las operaciones pasó a plantilla, con una instancia para el éxito y otra para el
  # fallo (PR 5 de ADR-0028 §15): la unidad anterior ya no la nombra nadie.
  rm -f /etc/systemd/system/buoh-vigilar-operaciones.service
  install -m 0644 -o root -g root "$aqui"/systemd/* /etc/systemd/system/
  install -m 0644 -o root -g root "$aqui/polkit/50-buoh-produccion.rules" /etc/polkit-1/rules.d/
  systemctl try-reload-or-restart polkit.service
  cambiado=no
  instalar -m 0644 -o root -g root "$aqui/caddy/Caddyfile" /etc/caddy/Caddyfile
  instalar -m 0644 -o root -g root "$aqui/caddy/buoh-api.caddy" /etc/caddy/buoh-api.caddy
  install -d -m 0755 /etc/systemd/system/caddy.service.d
  instalar -m 0644 -o root -g root "$aqui/sistema/caddy.conf" /etc/systemd/system/caddy.service.d/50-buoh.conf
  caddy_cambiado=$cambiado
  systemctl daemon-reload
  BUOH_IP=$direccion_ip caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null ||
    fallo "el Caddyfile no vale."
}

arrancar() {
  aviso "arranque de Caddy, del actualizador y de las vigilancias del sistema y de la entrada del agente"
  systemctl enable caddy.service
  # Solo si cambió su configuración: reiniciar Caddy deja la web unos segundos sin responder.
  if [ "$caddy_cambiado" = si ] || ! systemctl is-active --quiet caddy.service; then
    systemctl restart caddy.service
  fi
  systemctl enable --now buoh-vigilar-sistema.timer buoh-vigilar-agente.timer buoh-reiniciar.timer
  systemctl enable --now buoh-actualizar.timer
  aviso "listo con el commit $(git_repo rev-parse HEAD)."
  aviso "Para Kiro, el secreto BUOH_AGENTE_VPS_HUELLA es esta línea:"
  printf '%s %s\n' "$direccion_ip" "$(cut -d' ' -f1,2 /etc/ssh/ssh_host_ed25519_key.pub)"
}

argumentos "$@"
comprobar
if [ "$pedir_agente" = si ]; then
  # Desde un clon que puede ser viejo: no vuelve a instalar sus unidades ni su versión de Caddy.
  id agente >/dev/null 2>&1 || fallo "--agente es para un VPS ya preparado."
  llave_agente
  exit 0
fi
paquetes
instalar_caddy
instalar_pnpm
actualizaciones
usuarios
carpetas
llave_agente
direccion
credenciales
senales
ensayo
render
unidades
ssh_con_llave
cortafuegos
postgresql
registros
arrancar
