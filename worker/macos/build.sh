#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
[[ "$(uname -s)" == Darwin ]] || { echo "Build on macOS." >&2; exit 1; }
arch="${NODEVA_MAC_ARCH:-$(uname -m)}"
case "$arch" in
  arm64)
    guest_arch=aarch64
    lima_checksum=79d2b6c357cfd1c4a93ead440d7f545c5b5e159d1c2090c4a2b418cfa4198bc1 ;;
  x86_64)
    guest_arch=x86_64
    lima_checksum=56a2c9f6a78267d333ebd48da3e254898dc5dce81eb16757e8908404de909baf ;;
  *) echo "Unsupported Mac architecture: $arch" >&2; exit 1 ;;
esac
version=2.3.1
lima_archive="${NODEVA_LIMA_ARCHIVE:-$PWD/build/lima-$version-$arch.tar.gz}"
mkdir -p build dist
if [[ ! -f "$lima_archive" ]]; then
  curl --fail --location --retry 2 --output "$lima_archive.partial" \
    "https://github.com/lima-vm/lima/releases/download/v$version/lima-$version-Darwin-$arch.tar.gz"
  mv "$lima_archive.partial" "$lima_archive"
fi
printf '%s  %s\n' "$lima_checksum" "$lima_archive" | shasum -a 256 -c -

staging="$(mktemp -d "$PWD/build/package.XXXXXXXX")"
trap 'rm -rf "$staging"' EXIT
app="$staging/NODEVA Provider.app"
resources="$app/Contents/Resources"
mkdir -p "$app/Contents/MacOS" "$resources/lima"
tar -xzf "$lima_archive" -C "$resources/lima"
cp runtime.sh guest.sh nodeva-runtime.yaml "$resources/"
bash ../provider/build-wheels.sh "$resources/worker.whl.zip" "$guest_arch"

cat > "$app/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "https://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>com.nodeva.provider</string>
  <key>CFBundleName</key><string>NODEVA Provider</string>
  <key>CFBundleExecutable</key><string>NODEVAProvider</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>0.1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
</dict>
</plist>
PLIST
swiftc -target "$arch-apple-macosx14.0" -module-cache-path "$staging/swift-cache" \
  Provider.swift -o "$app/Contents/MacOS/NODEVAProvider"
codesign --force --sign "${NODEVA_SIGN_IDENTITY:--}" "$app"
codesign --verify --deep --strict "$app"
ditto -c -k --keepParent "$app" "$PWD/dist/NODEVA-Provider-macOS-$arch.zip"
printf '%s\n' "$PWD/dist/NODEVA-Provider-macOS-$arch.zip"
