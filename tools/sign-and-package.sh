#!/usr/bin/env bash
# Sign the universal VST3 + CLAP bundles, build the installer package, and notarise it.
#
#   tools/sign-and-package.sh
#
# Requires in the login keychain, for a fully signed release:
#   "Developer ID Application: ..." (signs the bundles)
#   "Developer ID Installer: ..."   (signs the .pkg)
# and, to notarise, a stored notarytool profile (default name "yazata"):
#   xcrun notarytool store-credentials yazata --apple-id robgibbon@me.com \
#       --team-id <TEAMID> --password <app-specific-password>
#
# Without the certificates it still builds the installer, unsigned, and says so loudly. Users of
# an unsigned installer must approve it once in System Settings > Privacy & Security > Open Anyway.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
version="$(grep -m1 '^version' "$root/vst3/Cargo.toml" | cut -d'"' -f2)"
bundled="$root/vst3/target/bundled"
resources="$root/tools/pkg-resources"
dist="$root/dist"
profile="${NOTARY_PROFILE:-yazata}"
pkg="$dist/Yazata-Meter-$version.pkg"
zip="$dist/Yazata-Meter-$version-macOS.zip"

find_identity() {
    security find-identity -v 2>/dev/null | grep -F "$1" | head -1 | sed -E 's/^[[:space:]]*[0-9]+\)[[:space:]]+[0-9A-F]{40}[[:space:]]+"(.*)"/\1/' || true
}

app_identity="$(find_identity "Developer ID Application")"
installer_identity="$(find_identity "Developer ID Installer")"

mkdir -p "$dist"
rm -f "$dist/Yazata-Meter-$version-UNSIGNED.pkg"
stage="$(mktemp -d)"
work="$(mktemp -d)"
trap 'rm -rf "$stage" "$work"' EXIT

mkdir -p "$stage/Library/Audio/Plug-Ins/VST3" "$stage/Library/Audio/Plug-Ins/CLAP"
cp -R "$bundled/yazata-meter-vst3.vst3" "$stage/Library/Audio/Plug-Ins/VST3/"
cp -R "$bundled/yazata-meter-vst3.clap" "$stage/Library/Audio/Plug-Ins/CLAP/"

# nice-plug's bundler hardcodes 1.0.0 in the macOS Info.plist template; set the real version.
for plist in "$stage/Library/Audio/Plug-Ins/VST3/yazata-meter-vst3.vst3/Contents/Info.plist" \
             "$stage/Library/Audio/Plug-Ins/CLAP/yazata-meter-vst3.clap/Contents/Info.plist"; do
    plutil -replace CFBundleShortVersionString -string "$version" "$plist"
    plutil -replace CFBundleVersion -string "$version" "$plist"
done

signed=no
if [ -n "$app_identity" ]; then
    echo "== signing bundles with: $app_identity"
    xattr -cr "$stage/Library/Audio/Plug-Ins/VST3/yazata-meter-vst3.vst3" "$stage/Library/Audio/Plug-Ins/CLAP/yazata-meter-vst3.clap"
    for bundle in "$stage/Library/Audio/Plug-Ins/VST3/yazata-meter-vst3.vst3" "$stage/Library/Audio/Plug-Ins/CLAP/yazata-meter-vst3.clap"; do
        # Hardened runtime and a secure timestamp are required for notarisation.
        codesign --force --options runtime --timestamp --sign "$app_identity" "$bundle"
        codesign --verify --strict --verbose=2 "$bundle"
    done
    signed=yes
else
    echo "!! no 'Developer ID Application' identity — the bundles keep their ad-hoc signature"
fi

echo "== building the component package"
pkgbuild --root "$stage" --identifier "com.grobbie.yazatameter.pkg" --version "$version" \
    --install-location / "$work/component.pkg"

echo "== building the installer: $pkg"
sed "s/@VERSION@/$version/g" "$resources/distribution.xml" > "$work/distribution.xml"
if [ -n "$installer_identity" ] && [ "$signed" = yes ]; then
    productbuild --distribution "$work/distribution.xml" --resources "$resources" \
        --package-path "$work" --sign "$installer_identity" "$pkg"
    pkgutil --check-signature "$pkg" | head -6
else
    productbuild --distribution "$work/distribution.xml" --resources "$resources" \
        --package-path "$work" "$pkg"
    echo "!! UNSIGNED installer — users must approve it once in System Settings > Privacy & Security > Open Anyway"
fi

echo "== building the zip: $zip"
zipstage="$(mktemp -d)"
mkdir -p "$zipstage/Yazata-Meter-$version/Plug-Ins/VST3" "$zipstage/Yazata-Meter-$version/Plug-Ins/CLAP"
cp -R "$stage/Library/Audio/Plug-Ins/VST3/yazata-meter-vst3.vst3" "$zipstage/Yazata-Meter-$version/Plug-Ins/VST3/"
cp -R "$stage/Library/Audio/Plug-Ins/CLAP/yazata-meter-vst3.clap" "$zipstage/Yazata-Meter-$version/Plug-Ins/CLAP/"
cp "$resources/INSTALL.txt" "$zipstage/Yazata-Meter-$version/INSTALL.txt"
rm -f "$zip"
(cd "$zipstage" && zip -qr -X "$zip" "Yazata-Meter-$version")
rm -rf "$zipstage"

if [ "$signed" = yes ] && [ -n "$installer_identity" ]; then
    echo "== notarising (profile: $profile)"
    if xcrun notarytool submit "$pkg" --keychain-profile "$profile" --wait; then
        xcrun stapler staple "$pkg"
        spctl --assess --type install -vv "$pkg" || true
    else
        echo "!! notarisation did not run or did not pass — store credentials with:"
        echo "   xcrun notarytool store-credentials $profile --apple-id robgibbon@me.com --team-id <TEAMID>"
        exit 1
    fi
    echo "== done (signed, notarised): $pkg"
else
    echo "== done (UNSIGNED): $pkg"
fi
echo "== done: $pkg and $zip"
