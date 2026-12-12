#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p dist
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
bundle="$scratch/NODEVA-Provider"
mkdir -p "$bundle"
cp Provider.ps1 Start-NODEVA.cmd windows-bootstrap.sh ../macos/guest.sh "$bundle/"
bash build-wheels.sh "$bundle/worker.whl.zip" x86_64
"${PYTHON:-python3}" -m zipfile -c "$PWD/dist/NODEVA-Provider-Windows-x64.zip" "$bundle"
