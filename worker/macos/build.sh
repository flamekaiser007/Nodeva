#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
[[ "$(uname -s)" == Darwin && "$(uname -m)" == arm64 ]] || {
  echo "Build on an Apple Silicon Mac." >&2
  exit 1
}
python="${PYTHON:-python3}"
version=2.3.1
lima_archive="${NODEVA_LIMA_ARCHIVE:-$PWD/build/lima-$version.tar.gz}"
lima_checksum=79d2b6c357cfd1c4a93ead440d7f545c5b5e159d1c2090c4a2b418cfa4198bc1
mkdir -p build dist
if [[ ! -f "$lima_archive" ]]; then
  curl --fail --location --retry 2 --output "$lima_archive.partial" \
    "https://github.com/lima-vm/lima/releases/download/v$version/lima-$version-Darwin-arm64.tar.gz"
  mv "$lima_archive.partial" "$lima_archive"
fi
printf '%s  %s\n' "$lima_checksum" "$lima_archive" | shasum -a 256 -c -

staging="$(mktemp -d "$PWD/build/package.XXXXXXXX")"
trap 'rm -rf "$staging"' EXIT
app="$staging/NODEVA Provider.app"
resources="$app/Contents/Resources"
mkdir -p "$app/Contents/MacOS" "$resources/lima" "$staging/wheels"
tar -xzf "$lima_archive" -C "$resources/lima"
cp runtime.sh guest.sh nodeva-runtime.yaml "$resources/"
"$python" -m pip wheel --disable-pip-version-check --no-deps --wheel-dir "$staging/wheels" ..
"$python" -m pip download --disable-pip-version-check --only-binary=:all: \
  --platform manylinux_2_28_aarch64 --platform manylinux2014_aarch64 \
  --implementation cp --python-version 3.12 --abi cp312 \
  --dest "$staging/wheels" -r requirements.txt
(cd "$staging/wheels" && zip -q "$resources/worker.whl.zip" ./*.whl)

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
swiftc -target arm64-apple-macosx14.0 -module-cache-path "$staging/swift-cache" \
  Provider.swift -o "$app/Contents/MacOS/NODEVAProvider"
codesign --force --sign "${NODEVA_SIGN_IDENTITY:--}" "$app"
codesign --verify --deep --strict "$app"
ditto -c -k --keepParent "$app" "$PWD/dist/NODEVA-Provider-macOS-arm64.zip"
printf '%s\n' "$PWD/dist/NODEVA-Provider-macOS-arm64.zip"
