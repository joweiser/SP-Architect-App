#!/usr/bin/env bash
# Assemble the TrimUI Brick Pro build: a zip to unpack at the root of the SD card.
#
#   npm run build
#   bash HARNESSES/trimui/package-trimui.sh
#
# Optional environment: VERSION, OUT_DIR, CACHE_DIR (downloads, reused).
# Runs on any Ubuntu/Debian PC; needs curl, unzip, zip, python3, binutils, dpkg
# and gpgv with the Ubuntu archive keyring. Nothing is compiled.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
HERE="$ROOT/HARNESSES/trimui"
VERSION="${VERSION:-1.0.0-beta.10}"
OUT_DIR="${OUT_DIR:-$HOME/SP-Architect-TRIMUI}"
CACHE_DIR="${CACHE_DIR:-$HOME/.cache/sp-architect-trimui}"
ELECTRON=38.8.6
ELECTRON_SHA256=add5aaa35ed57e60f84b780f6461064b912de55effd27ec11e338462243867a5

[ -d "$ROOT/dist" ] || { echo "missing $ROOT/dist (run npm run build)" >&2; exit 1; }
mkdir -p "$OUT_DIR" "$CACHE_DIR"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
APP="$WORK/Apps/SPArchitect"
mkdir -p "$APP/electron"

echo "-- Electron $ELECTRON arm64"
ZIP="$CACHE_DIR/electron-v$ELECTRON-linux-arm64.zip"
if ! echo "$ELECTRON_SHA256  $ZIP" | sha256sum -c --status 2>/dev/null; then
  curl -fL --retry 3 -o "$ZIP" \
    "https://github.com/electron/electron/releases/download/v$ELECTRON/$(basename "$ZIP")"
  echo "$ELECTRON_SHA256  $ZIP" | sha256sum -c -
fi
unzip -q "$ZIP" -d "$APP/electron"
# Unused here: the setuid sandbox, the Vulkan software renderer, most locales.
rm -f "$APP/electron/chrome-sandbox" "$APP/electron/resources/default_app.asar" \
  "$APP/electron"/libvk_swiftshader.so "$APP/electron"/libvulkan.so.1 "$APP/electron"/vk_swiftshader_icd.json
find "$APP/electron/locales" -type f ! -name 'en-US.pak' ! -name 'fr.pak' ! -name 'es.pak' -delete

echo "-- shared libraries"
python3 "$HERE/fetch-libs.py" "$APP/electron/electron" "$CACHE_DIR" "$APP"

echo "-- app payload"
PAYLOAD="$APP/electron/resources/app"
mkdir -p "$PAYLOAD"
cp -R "$ROOT/dist" "$ROOT/desktop/trimui" "$PAYLOAD/"
cp "$ROOT"/desktop/{main.js,preload.js,mk2-link.js,zip-temp.js} "$PAYLOAD/"
python3 - "$ROOT/desktop/package.json" "$PAYLOAD/package.json" "$VERSION" <<'PY'
import json, sys
data = json.load(open(sys.argv[1]))
data['version'] = sys.argv[3]
json.dump(data, open(sys.argv[2], 'w'), indent=2)
PY
cp "$HERE/launch.sh" "$HERE/config.json" "$HERE/fonts.conf" "$HERE/README.md" "$APP/"
cp "$ROOT/public/icon-192.png" "$APP/icon.png"
cp "$ROOT/LICENSE" "$ROOT/NOTICE" "$ROOT/THIRD-PARTY-NOTICES.txt" "$APP/licenses/"
chmod +x "$APP/launch.sh" "$APP/electron/electron"

OUT="$OUT_DIR/SP-Architect-TrimUI-Brick-Pro-$VERSION.zip"
rm -f "$OUT"
(cd "$WORK" && zip -qr -X "$OUT" Apps)
ls -lh "$OUT"
sha256sum "$OUT"
