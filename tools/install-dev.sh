#!/usr/bin/env bash
#
# Installs the built Add-On into LUNA's Add Ons folder as a plain directory.
#
# Why not a symlink into the project: LUNA scans the Add Ons folder and loads every manifest it
# finds. The project holds `node_modules`, and the SDK ships an examples project whose manifest
# declares UA's own developer Add Ons under `com.uaudio.builder.*` — LUNA then logs ~250
# "duplicate Add On id" warnings per launch ("com.uaudio.builder.import", "…files", "…browse", and
# so on) and may bind the wrong Add On for those ids. Packing first means LUNA sees only what ships.
#
# Usage: tools/install-dev.sh   (then reopen LUNA to rescans manifests)

set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
addons="/Library/Application Support/Universal Audio/LUNA/Add Ons"
target="$addons/Yazata's Meter"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

"$root/tools/pack-release.sh" "$tmp/yazata-meter.lunaaddon" >/dev/null
unzip -q "$tmp/yazata-meter.lunaaddon" -d "$tmp"

if [ -L "$target" ]; then
  unlink "$target"
elif [ -d "$target" ]; then
  rm -rf "$target"
fi
mv "$tmp/yazata-meter" "$target"
chmod +x "$target/yazata_meter_core.wasm" 2>/dev/null || true

echo "installed $(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$target/manifest.json") into $target"
echo "manifests visible to LUNA: $(find "$target" -name manifest.json | wc -l | tr -d ' ')"
