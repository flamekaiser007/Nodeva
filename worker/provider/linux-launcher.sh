#!/usr/bin/env bash
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
[[ "$(uname -s)-$(uname -m)" == Linux-x86_64 ]] || { echo 'This preview requires 64-bit Intel or AMD Linux.' >&2; exit 1; }
runtime() { bash "$here/runtime.sh" "$@"; }
check_kvm_access() {
  if [[ -c /dev/kvm && ( ! -r /dev/kvm || ! -w /dev/kvm ) ]]; then
    echo 'QEMU needs access to /dev/kvm. Ask your administrator for access (typically by joining the kvm group), then sign out and back in.' >&2
    return 1
  fi
}
install_runtime_tools() {
  if command -v qemu-system-x86_64 >/dev/null && command -v qemu-img >/dev/null &&
     command -v ssh >/dev/null && command -v scp >/dev/null && command -v ssh-keygen >/dev/null; then
    return
  fi
  if ! command -v apt-get >/dev/null || ! command -v sudo >/dev/null; then
    echo 'Automatic virtualization setup is available on Ubuntu and Debian. This distribution needs QEMU and OpenSSH client tools.' >&2
    return 1
  fi
  echo 'NODEVA needs QEMU and OpenSSH client tools to run and manage its private VM.' >&2
  read -r -p 'Install these system packages with sudo? [y/N] ' response
  [[ "$response" == [yY] ]] || return 1
  sudo apt-get update >&2 &&
    sudo apt-get install -y qemu-system-x86 qemu-utils ovmf openssh-client >&2
}
prepare() {
  install_runtime_tools || return
  check_kvm_access || return
  runtime prepare
}
launch_worker() {
  [[ "$1" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ &&
     "$2" =~ ^[1-9][0-9]{0,9}$ && "$2" -le 2147483647 ]] || {
    echo 'Enter the Node ID and positive hourly price in paise from My Machines.' >&2
    return 1
  }
  check_kvm_access || return
  runtime start "$1" "$2"
}
if (( $# )); then
  case "$1" in
    prepare) prepare ;;
    start) [[ $# == 3 ]] && launch_worker "$2" "$3" ;;
    status|stop|smoke) runtime "$1" ;;
    *) echo 'Usage: NODEVA-Provider [prepare|start NODE_ID PRICE_PAISE|status|stop|smoke]' >&2; exit 2 ;;
  esac
  exit
fi
while true; do
  printf '\nNODEVA Provider\n1. Set up and show public identity\n2. Start sharing\n3. Check status\n4. Stop sharing\n5. Exit\n'
  read -r -p 'Choose an option: ' option || exit 0
  case "$option" in
    1) if prepare; then
         echo 'Enroll the public identity at https://nodeva-frontend.onrender.com/discover?view=share'
       else
         echo 'Setup failed. Review the output and try again.'
       fi ;;
    2) read -r -p 'Node ID: ' node
       read -r -p 'Price in paise/hour: ' price
       launch_worker "$node" "$price" || echo 'Could not start sharing.' ;;
    3) runtime status || echo 'Could not check the runtime.' ;;
    4) read -r -p 'Stop sharing and end any remaining jobs? [y/N] ' response
       if [[ "$response" == [yY] ]]; then runtime stop || echo 'Could not stop the runtime.'; fi ;;
    5) exit 0 ;;
  esac
done
