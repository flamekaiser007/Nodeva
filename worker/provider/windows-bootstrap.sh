#!/bin/bash
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

case "$1" in
  configure)
    cat > /etc/wsl.conf <<'CONF'
[boot]
systemd=true
[automount]
enabled=false
mountFsTab=false
[interop]
enabled=false
appendWindowsPath=false
CONF
    ;;
  provision)
    [[ "$(cat /proc/1/comm)" == systemd ]] || { echo 'The NODEVA WSL distribution must use systemd.' >&2; exit 1; }
    if findmnt -rn -t drvfs >/dev/null || findmnt -rn -t 9p -o OPTIONS | grep -q 'aname=drvfs'; then
      echo 'Windows filesystem mounts must be disabled before sharing.' >&2
      exit 1
    fi
    apt-get update -qq
    apt-get install -y -qq docker.io python3-venv sudo ca-certificates
    systemctl enable --now docker
    id nodeva >/dev/null 2>&1 || useradd --create-home --shell /bin/bash nodeva
    install -d -m 0700 -o nodeva -g nodeva /home/nodeva/.nodeva
    # This account is dedicated to the worker inside the guest. Its systemd
    # operations and Docker access never cross into the Windows host.
    printf '%s\n' 'nodeva ALL=(root) NOPASSWD: /usr/bin/docker, /usr/bin/systemctl, /usr/bin/systemd-run, /usr/bin/journalctl' > /etc/sudoers.d/nodeva
    chmod 0440 /etc/sudoers.d/nodeva
    ;;
  *) exit 2 ;;
esac
