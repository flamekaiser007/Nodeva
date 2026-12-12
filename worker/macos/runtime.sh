#!/bin/bash
set -euo pipefail
resources="$(cd "$(dirname "$0")" && pwd)"
driver=vz
default_state="$HOME/.nodeva-mac"
if [[ "$(uname -s)" == Linux ]]; then
  driver=qemu
  default_state="$HOME/.nodeva-linux"
fi
export LIMA_HOME="${NODEVA_PROVIDER_STATE_DIR:-${NODEVA_MAC_STATE_DIR:-$default_state}}"
export XDG_CACHE_HOME="$LIMA_HOME/cache"
lima="$resources/lima/bin/limactl"
instance="nodeva-runtime"

mkdir -p "$LIMA_HOME"
chmod 700 "$LIMA_HOME"
# Lima connects only to its own dedicated VM. It never uses the host's
# existing Docker context, agent, SSH socket, or container engine.
unset SSH_AUTH_SOCK DOCKER_HOST DOCKER_CONTEXT
guest() {
  "$lima" shell --workdir=/ "$instance" /bin/bash -s -- "$@" < "$resources/guest.sh"
}
running() {
  [[ "$("$lima" list --format '{{.Status}}' "$instance" 2>/dev/null)" == Running ]]
}
start_vm() {
  if running; then return; fi
  if [[ -f "$LIMA_HOME/$instance/lima.yaml" ]]; then
    "$lima" start --tty=false "$instance" >&2
  else
    if [[ "$driver" == qemu ]]; then
      "$lima" start --tty=false --name="$instance" --vm-type=qemu --set '.networkOpts.hostLoopback=null' "$resources/nodeva-runtime.yaml" >&2
    else
      "$lima" start --tty=false --name="$instance" "$resources/nodeva-runtime.yaml" >&2
    fi
  fi
}
case "${1:-}" in
  prepare)
    start_vm
    "$lima" shell --workdir=/ "$instance" /bin/bash -c 'umask 077; mkdir -p "$HOME/.nodeva"' >&2
    "$lima" copy --backend=scp "$resources/worker.whl.zip" "$instance:.nodeva/worker.whl.zip" >&2
    guest install >&2
    guest identity
    ;;
  start)
    [[ -f "$LIMA_HOME/$instance/lima.yaml" ]] || { echo 'Set up the runtime first.' >&2; exit 1; }
    start_vm
    guest "$@"
    ;;
  status)
    if running; then guest status; else echo "Runtime stopped."; fi
    ;;
  stop)
    if running; then
      guest stop
      "$lima" stop "$instance"
    fi
    ;;
  smoke) guest smoke ;;
  *) exit 2 ;;
esac
