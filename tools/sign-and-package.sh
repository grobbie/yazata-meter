#!/usr/bin/env bash
# Sign the universal VST3 + CLAP bundles, build an installer package, and notarise it.
#
#   tools/sign-and-package.sh
#
# Requires in the login keychain:
#   "Developer ID Application: ..." (to sign the bundles)
#   "Developer ID Installer: ..."   (to sign the .pkg)
# and, to notarise, a stored notarytool profile (default name "yazata"):
#   xcrun notarytool store-credentials yazata --apple-id robgibbon@me.com \
#       --team-id <TEAMID> --password <app-specific-password>
#
# Without the certificates the script still builds an UNSIGNED package for inspection, and exits
# non-zero so it cannot be mistaken for a signed release.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
version="1.0.0"
bundled="$root/vst3/target/bundled"
dist="$root/dist"
profile="${NOTARY_PROFILE:-yazata}"
pkg="$dist/Yazata-Meter-$version.pkg"

find_identity() {
    security find-identity -v 2>/dev/null | grep -F "$1" | head -1 | sed -E 's/^[[:space:]]*[0-9]+[[:space:]]+([0-9A-F]{40})[[:space:]]+"(.*)"/\2/' || true
}

app_identity="$(find_identity "Developer ID Application")"
installer_identity="$(find_identity "Developer ID Installer")"

mkdir -p "$dist"
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT

mkdir -p "$stage/Library/Audio/Plug-Ins/VST3" "$stage/Library/Audio/Plug-Ins/CLAP"
cp -R "$bundled/yazata-meter-vst3.vst3" "$stage/Library/Audio/Plug-Ins/VST3/"
cp -R "$bundled/yazata-meter-vst3.clap" "$stage/Library/Audio/Plug-Ins/CLAP/"

if [ -n "$app_identity" ]; then
    echo "== signing bundles with: $app_identity"
    xattr -cr "$stage/Library/Audio/Plug-Ins/VST3/yazata-meter-vst3.vst3" "$stage/Library/Audio/Plug-Ins/CLAP/yazata-meter-vst3.clap"
    for bundle in "$stage/Library/Audio/Plug-Ins/VST3/yazata-meter-vst3.vst3" "$stage/Library/Audio/Plug-Ins/CLAP/yazata-meter-vst3.clap"; do
        # Hardened runtime and a secure timestamp are required for notarisation.
        codesign --force --options runtime --timestamp --sign "$app_identity" "$bundle"
        codesign --verify --strict --verbose=2 "$bundle"
    done
else
    echo "!! no 'Developer ID Application' identity in the keychain — the bundles stay UNSIGNED"
fi

if [ -n "$installer_identity" ] && [ -n "$app_identity" ]; then
    echo "== building signed installer: $pkg"
    pkgbuild --root "$stage" --identifier "com.grobbie.yazatameter.pkg" --version "$version" \
        --install-location / --sign "$installer_identity" "$pkg"
    pkgutil --check-signature "$pkg" | head -6
else
    pkg="${dist}/Yazata-Meter-${version}-UNSIGNED.pkg"
    echo "!! no 'Developer ID Installer' identity — building unsigned: $pkg"
    pkgbuild --root "$stage" --identifier "com.grobbie.yazatameter.pkg" --version "$version" \
        --install-location / "$pkg"
fi

if [ -n "$app_identity" ] && [ -n "$installer_identity" ]; then
    echo "== notarising (profile: $profile)"
    if xcrun notarytool submit "$pkg" --keychain-profile "$profile" --wait; then
        xcrun stapler staple "$pkg"
        spctl --assess --type install -vv "$pkg" || true
    else
        echo "!! notarisation did not run or did not pass — store credentials with:"
        echo "   xcrun notarytool store-credentials $profile --apple-id robgibbon@me.com --team-id <TEAMID> --password <app-specific-password>"
        exit 1
    fi
else
    echo "!! not signed/notarised: install the two Developer ID certificates and re-run"
    exit 1
fi

echo "== done: $pkg"
