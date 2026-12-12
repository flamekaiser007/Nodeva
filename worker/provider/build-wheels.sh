#!/usr/bin/env bash
set -euo pipefail
worker_dir="$(cd "$(dirname "$0")/.." && pwd)"
destination="$1"
arch="$2"
case "$arch" in x86_64|aarch64) ;; *) exit 2 ;; esac
python="${PYTHON:-python3}"
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
"$python" -m pip wheel --disable-pip-version-check --no-deps --wheel-dir "$scratch" "$worker_dir"
"$python" -m pip download --disable-pip-version-check --only-binary=:all: \
  --platform "manylinux_2_28_$arch" --platform "manylinux2014_$arch" \
  --implementation cp --python-version 3.12 --abi cp312 \
  --dest "$scratch" -r "$worker_dir/macos/requirements.txt"
"$python" -m zipfile -c "$destination" "$scratch"/*.whl
