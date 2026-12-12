#!/usr/bin/env bash
set -euo pipefail
cd "$HOME"
export PATH="$HOME/.local/bin:/usr/bin:/bin"

case "$1" in
  install)
    if sudo systemctl is-active --quiet nodeva-worker; then
      echo 'Stop sharing before updating the worker runtime.' >&2
      exit 1
    fi
    umask 077
    mkdir -p .nodeva .local/bin
    cat > .local/bin/docker <<'WRAPPER'
#!/bin/sh
exec sudo -n /usr/bin/docker "$@"
WRAPPER
    chmod 700 .local/bin/docker
    wheels="$(mktemp -d "$HOME/.nodeva/wheels.XXXXXXXX")"
    trap 'rm -rf "$wheels"' EXIT
    python3 -m zipfile -e .nodeva/worker.whl.zip "$wheels"
    python3 -m venv .nodeva/venv
    .nodeva/venv/bin/pip --disable-pip-version-check install --no-index --find-links "$wheels" --upgrade "$wheels"/nodeva_worker-*.whl
    docker image inspect alpine:3.20 >/dev/null 2>&1 || docker pull alpine:3.20
    ;;
  identity)
    exec .nodeva/venv/bin/nodeva-identity
    ;;
  start)
    [[ "$2" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ &&
       "$3" =~ ^[1-9][0-9]{0,9}$ && "$3" -le 2147483647 ]]
    if sudo systemctl is-active --quiet nodeva-worker; then
      echo "Stop the current worker before starting it again." >&2
      exit 1
    fi
    sudo systemctl reset-failed nodeva-worker 2>/dev/null || true
    exec sudo systemd-run --unit=nodeva-worker --collect --uid="$(id -u)" \
      --property="WorkingDirectory=$HOME" --setenv="HOME=$HOME" --setenv="PATH=$PATH" \
      .nodeva/venv/bin/nodeva-worker --node-id "$2" --price-paise-hr "$3" \
      --url wss://nodeva-2.onrender.com/worker
    ;;
  status)
    sudo systemctl is-active nodeva-worker || true
    exec sudo journalctl -u nodeva-worker -n 12 --no-pager -o cat
    ;;
  stop)
    if sudo systemctl is-active --quiet nodeva-worker; then
      sudo systemctl stop nodeva-worker
    fi
    # The managed VM is dedicated to NODEVA workloads.
    running="$(docker ps -q)"
    if [[ -n "$running" ]]; then
      while IFS= read -r container; do docker kill "$container"; done <<< "$running"
    fi
    ;;
  smoke)
    exec .nodeva/venv/bin/python -c '
from nodeva_worker.executor import JobSpec, run_job
result = run_job(JobSpec(image="alpine:3.20", command=["sh", "-c", "echo nodeva-cpu-ok"], timeout_seconds=30, memory_mb=256, cpus=1))
print(result)
assert result.exit_code == 0 and "nodeva-cpu-ok" in result.stdout
'
    ;;
  *) exit 2 ;;
esac
