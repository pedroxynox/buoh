#!/bin/bash
# Las vigilancias del VPS de producción que no dependen de buoh (ADR-0028 §7, §10 y §11). Cada una
# manda su señal a Healthchecks.io, que escribe al propietario si recibe un fallo o deja de recibir
# señales. La dirección de cada vigilancia es secreta: llega como credencial y va a curl por su
# entrada estándar, nunca como argumento.
#
#   vigilar.sh web        la web responde en https://<IPv4>/api/salud, con su certificado
#   vigilar.sh sistema    el disco, la hora, un reinicio pendiente y, si están encendidos, el cerrojo
#                         y el motor de señales
#   vigilar.sh entrada    PAM, al abrir una sesión de SSH: avisa si es la del agente
#   vigilar.sh salida     sin ninguna sesión del agente, vuelve a poner bien su vigilancia
#   vigilar.sh reiniciar  reinicia si una actualización lo pide (buoh-reiniciar.timer)
set -euo pipefail

readonly CREDENCIALES=/etc/buoh-produccion/credenciales
# El uso del disco a partir del cual avisa, en %, y los días que puede esperar un reinicio pendiente:
# el reinicio de los sábados (buoh-reiniciar.timer) lo hace antes.
readonly DISCO_MAXIMO=70
readonly REINICIO_DIAS=7

aviso() {
  printf 'vigilar.sh: %s\n' "$*" >&2
}

senal() {
  # $1: la dirección de la vigilancia; $2: vacío, «/fail» o «/start»; $3: el motivo, sin secretos.
  # La URL va a curl por un archivo de configuración en su entrada estándar.
  printf 'url = "%s%s"\n' "$1" "$2" |
    curl --config - --proto '=https' --tlsv1.2 -fsS -m 10 --retry 3 --retry-max-time 30 \
      --data-raw "${3:-}" -o /dev/null
}

direccion() {
  # $1: el nombre de la credencial. La de la unidad, o, desde PAM, la cifrada, que solo root lee.
  local valor
  if [ -n "${CREDENTIALS_DIRECTORY:-}" ] && [ -f "$CREDENTIALS_DIRECTORY/$1" ]; then
    valor=$(<"$CREDENTIALS_DIRECTORY/$1")
  else
    valor=$(systemd-creds decrypt --name= "$CREDENCIALES/$1.cred" -)
  fi
  [[ $valor =~ ^https://hc-ping\.com/[0-9a-f-]{36}$ ]] || {
    aviso "la dirección de $1 no tiene su forma."
    return 1
  }
  printf '%s' "$valor"
}

web() {
  local url
  url=$(direccion hc-web)
  [[ ${BUOH_IP:-} =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || {
    aviso "falta BUOH_IP."
    exit 1
  }
  if curl --proto '=https' --tlsv1.2 -fsS -m 20 -o /dev/null "https://$BUOH_IP/api/salud"; then
    senal "$url" "" "web: /api/salud responde"
  else
    senal "$url" /fail "web: /api/salud no responde o el certificado no vale"
  fi
}

sistema() {
  local url uso motivos=() edad
  url=$(direccion hc-sistema)
  uso=$(df --output=pcent / | tail -1 | tr -dc '0-9')
  if [ "$uso" -gt "$DISCO_MAXIMO" ]; then
    motivos+=("disco al ${uso} %")
  fi
  if [ "$(timedatectl show -p NTPSynchronized --value)" != yes ]; then
    motivos+=("hora sin sincronizar")
  fi
  if [ -e /run/reboot-required ]; then
    edad=$((($(date +%s) - $(stat -c %Y /run/reboot-required)) / 86400))
    if [ "$edad" -ge "$REINICIO_DIAS" ]; then
      motivos+=("reinicio pendiente desde hace $edad días")
    fi
  fi
  # El cerrojo de la mudanza, desde que se enciende hasta el día 8 (ADR-0028 §10 y §12): en marcha
  # y con todos sus bloqueos, según su estado de hace menos de un minuto.
  local instancia estado
  for instancia in render vps; do
    systemctl is-enabled --quiet "buoh-cerrojo@$instancia.service" 2>/dev/null || continue
    estado=/run/buoh-cerrojo-$instancia/estado
    if ! systemctl is-active --quiet "buoh-cerrojo@$instancia.service" || [ ! -f "$estado" ] ||
      [ "$(($(date +%s) - $(stat -c %Y "$estado")))" -gt 60 ] ||
      ! grep -Eq '^retiene ([0-9]+) de \1$' "$estado"; then
      motivos+=("el cerrojo ($instancia) no retiene sus bloqueos")
    fi
  done
  # El motor de señales (ADR-0026 §5; PR 4 de su §13), desde que se activa buoh-senales@1 para el
  # arranque: en marcha una de sus dos instancias, que se turnan en cada despliegue. Uno que se
  # reinicia sin parar está en «activating», que no cuenta.
  if systemctl is-enabled --quiet buoh-senales@1.service 2>/dev/null &&
    ! systemctl is-active --quiet buoh-senales@1.service buoh-senales@2.service; then
    motivos+=("el motor de señales no está en marcha")
  fi
  if [ "${#motivos[@]}" -eq 0 ]; then
    senal "$url" "" "sistema: disco al ${uso} %"
  else
    senal "$url" /fail "sistema: $(IFS=';' && printf '%s' "${motivos[*]}")"
  fi
}

entrada() {
  # PAM (pam_exec, en /etc/pam.d/sshd) da PAM_USER y PAM_TYPE. Solo la entrada del agente avisa, y
  # si el aviso no sale, la sesión no se abre: el propietario siempre recibe el correo antes.
  if [ "${PAM_USER:-}" != agente ] || [ "${PAM_TYPE:-}" != open_session ]; then
    exit 0
  fi
  local url
  url=$(direccion hc-agente)
  # Healthchecks.io solo escribe cuando una vigilancia cambia de estado: la señal de bien, antes,
  # hace que cada entrada mande su correo, también con otra sesión del agente abierta.
  senal "$url" "" "entrada del agente: un momento en bien, para que el fallo siguiente avise"
  senal "$url" /fail "entrada del agente desde ${PAM_RHOST:-?}"
}

salida() {
  local url usuarios estado
  url=$(direccion hc-agente)
  # Si logind no responde, no se sabe: no manda nada, y la vigilancia sigue como estaba.
  usuarios=$(loginctl list-users --no-legend) || {
    aviso "loginctl no responde."
    exit 1
  }
  if ! awk '{ print $2 }' <<<"$usuarios" | grep -qx agente; then
    senal "$url" "" "sin sesiones del agente"
    return
  fi
  estado=$(loginctl show-user agente -p State --value) || {
    aviso "loginctl no responde."
    exit 1
  }
  case $estado in
    active | online) aviso "el agente tiene una sesión abierta." ;;
    *) senal "$url" "" "sin sesiones del agente ($estado)" ;;
  esac
}

reiniciar() {
  if [ -e /run/reboot-required ]; then
    aviso "una actualización pide reiniciar: reinicio."
    systemctl reboot
  fi
}

case ${1:-} in
  web) web ;;
  sistema) sistema ;;
  entrada) entrada ;;
  salida) salida ;;
  reiniciar) reiniciar ;;
  *)
    aviso "uso: $0 web|sistema|entrada|salida|reiniciar"
    exit 2
    ;;
esac
