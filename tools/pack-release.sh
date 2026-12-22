#!/usr/bin/env bash
#
# Builds the distributable, the way `ua-builder pack` does.
#
# Why this exists rather than `npx ua-builder pack`: pack takes a screenshot with a headless browser,
# and a release workflow has no browser. The screenshot in the repository is already the page on the
# mock engine, so the release build packs what is committed.
#
# The contents mirror what pack produced: the page and its built bundle, the wasm core, the font and
# its licence, the icon and screenshot the manifest names, and the SDK's own global. Sources, maps and
# build configs are left out.
#
# Usage: tools/pack-release.sh [output-name.lunaaddon]

set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
addon="$root/addon/yazata-meter"
out="${1:-$root/yazata-meter.lunaaddon}"

cd "$root/addon"
rm -f "$out"
zip -q -r "$out" yazata-meter \
  -x 'yazata-meter/src/*' \
  -x 'yazata-meter/tests/*' \
  -x 'yazata-meter/node_modules/*' \
  -x 'yazata-meter/*.map' \
  -x 'yazata-meter/dist/*.map' \
  -x 'yazata-meter/tsconfig.json' \
  -x 'yazata-meter/vite.config.ts' \
  -x 'yazata-meter/package-lock.json' \
  -x 'yazata-meter/.*' \
  -x 'yazata-meter/*.lunaaddon' \
  -x '*/__MACOSX/*' \
  -x '*/.DS_Store'

echo "packed $(du -h "$out" | cut -f1 | tr -d ' ') -> $out"
unzip -l "$out" | tail -3
