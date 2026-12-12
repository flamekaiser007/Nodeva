#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
arch="${NODEVA_LINUX_ARCH:-x86_64}"
case "$arch" in
  x86_64) checksum=7689effbf7725295236084c620d8f6c53e3a5a8d262f14c92fd2e19459e51f13 ;;
  *) echo "Unsupported Linux architecture: $arch" >&2; exit 1 ;;
esac
version=2.3.1
mkdir -p build dist
archive="$PWD/build/lima-$version-Linux-$arch.tar.gz"
if [[ ! -f "$archive" ]]; then
  curl -fsSL --retry 2 -o "$archive.partial" "https://github.com/lima-vm/lima/releases/download/v$version/lima-$version-Linux-$arch.tar.gz"
  mv "$archive.partial" "$archive"
fi
printf '%s  %s\n' "$checksum" "$archive" | shasum -a 256 -c -
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
bundle="$scratch/NODEVA-Provider"
mkdir -p "$bundle/lima"
tar -xzf "$archive" -C "$bundle/lima"
cp ../macos/{runtime.sh,guest.sh,nodeva-runtime.yaml} linux-launcher.sh "$bundle/"
mv "$bundle/linux-launcher.sh" "$bundle/NODEVA-Provider"
chmod +x "$bundle/NODEVA-Provider"
bash build-wheels.sh "$bundle/worker.whl.zip" "$arch"
tar -czf "dist/NODEVA-Provider-Linux-$arch.tar.gz" -C "$scratch" NODEVA-Provider
