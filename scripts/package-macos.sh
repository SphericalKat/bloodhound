#!/usr/bin/env bash
# Build Bloodhound.app, ad-hoc sign it, and produce a DMG, ZIP, and checksums.
#
# Usage:
#   ./scripts/package-macos.sh [VERSION] [--install]
#
# VERSION defaults to 0.1.0. Pass --install to copy the app into
# /Applications and link ~/.local/bin/bloodhound to the bundled binary.
set -euo pipefail

export PATH="$HOME/.blood/bin:$PATH"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

VERSION="0.1.0"
INSTALL=0
for arg in "$@"; do
    case "$arg" in
        --install) INSTALL=1 ;;
        -h|--help)
            sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'
            exit 0
            ;;
        -*)
            echo "error: unknown option: $arg" >&2
            exit 2
            ;;
        *)
            VERSION="$arg"
            ;;
    esac
done
VERSION="${VERSION#v}"
if [[ -z "$VERSION" ]]; then
    echo "error: version must not be empty" >&2
    exit 2
fi

if ! command -v blood >/dev/null 2>&1; then
    echo "error: blood was not found. Add \$HOME/.blood/bin to PATH." >&2
    exit 1
fi

ARCH="$(uname -m)"
case "$ARCH" in
    arm64|x86_64) ;;
    *)
        echo "error: unsupported architecture: $ARCH" >&2
        exit 1
        ;;
esac

APP="$ROOT/dist/Bloodhound.app"
CONTENTS="$APP/Contents"
MACOS_DIR="$CONTENTS/MacOS"
RESOURCES_DIR="$CONTENTS/Resources"
ICON="$RESOURCES_DIR/AppIcon.icns"
BUNDLE_BIN="$MACOS_DIR/Bloodhound"
ARTIFACT="Bloodhound-${VERSION}-macos-${ARCH}"
DMG="$ROOT/dist/${ARTIFACT}.dmg"
ZIP="$ROOT/dist/${ARTIFACT}.zip"
SHA="$ROOT/dist/${ARTIFACT}.sha256"

echo "==> Building bloodhound ${VERSION} (${ARCH})"
mkdir -p "$ROOT/dist"
blood build bloodhound.main -o dist/bloodhound

echo "==> Assembling Bloodhound.app"
rm -rf "$APP"
mkdir -p "$MACOS_DIR" "$RESOURCES_DIR"
cp "$ROOT/dist/bloodhound" "$BUNDLE_BIN"
chmod 755 "$BUNDLE_BIN"

echo "==> Generating app icon"
python3 "$ROOT/scripts/gen-icon.py" "$ICON"

echo "==> Writing Info.plist"
cat > "$CONTENTS/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleDevelopmentRegion</key>
    <string>en</string>
    <key>CFBundleDisplayName</key>
    <string>Bloodhound</string>
    <key>CFBundleExecutable</key>
    <string>Bloodhound</string>
    <key>CFBundleIconFile</key>
    <string>AppIcon</string>
    <key>CFBundleIdentifier</key>
    <string>dev.sphericalkat.bloodhound</string>
    <key>CFBundleInfoDictionaryVersion</key>
    <string>6.0</string>
    <key>CFBundleName</key>
    <string>Bloodhound</string>
    <key>CFBundlePackageType</key>
    <string>APPL</string>
    <key>CFBundleShortVersionString</key>
    <string>${VERSION}</string>
    <key>CFBundleVersion</key>
    <string>${VERSION}</string>
    <key>LSApplicationCategoryType</key>
    <string>public.app-category.developer-tools</string>
    <key>LSMinimumSystemVersion</key>
    <string>15.0</string>
    <key>NSHighResolutionCapable</key>
    <true/>
    <key>NSSupportsAutomaticGraphicsSwitching</key>
    <true/>
    <key>NSHumanReadableCopyright</key>
    <string>Copyright © 2026 SphericalKat</string>
    <key>CFBundleDocumentTypes</key>
    <array>
        <dict>
            <key>CFBundleTypeName</key>
            <string>SQLite Database</string>
            <key>CFBundleTypeRole</key>
            <string>Editor</string>
            <key>LSHandlerRank</key>
            <string>Alternate</string>
            <key>CFBundleTypeIconFile</key>
            <string>AppIcon</string>
            <key>CFBundleTypeExtensions</key>
            <array>
                <string>db</string>
                <string>sqlite</string>
                <string>sqlite3</string>
            </array>
        </dict>
        <dict>
            <key>CFBundleTypeName</key>
            <string>Parquet Data File</string>
            <key>CFBundleTypeRole</key>
            <string>Viewer</string>
            <key>LSHandlerRank</key>
            <string>Alternate</string>
            <key>CFBundleTypeIconFile</key>
            <string>AppIcon</string>
            <key>CFBundleTypeExtensions</key>
            <array>
                <string>parquet</string>
            </array>
        </dict>
        <dict>
            <key>CFBundleTypeName</key>
            <string>CSV Data File</string>
            <key>CFBundleTypeRole</key>
            <string>Viewer</string>
            <key>LSHandlerRank</key>
            <string>Alternate</string>
            <key>CFBundleTypeIconFile</key>
            <string>AppIcon</string>
            <key>CFBundleTypeExtensions</key>
            <array>
                <string>csv</string>
            </array>
        </dict>
        <dict>
            <key>CFBundleTypeName</key>
            <string>TSV Data File</string>
            <key>CFBundleTypeRole</key>
            <string>Viewer</string>
            <key>LSHandlerRank</key>
            <string>Alternate</string>
            <key>CFBundleTypeIconFile</key>
            <string>AppIcon</string>
            <key>CFBundleTypeExtensions</key>
            <array>
                <string>tsv</string>
            </array>
        </dict>
    </array>
</dict>
</plist>
PLIST

echo "==> Signing Bloodhound.app (ad-hoc)"
xattr -cr "$APP" 2>/dev/null || true
codesign --force --deep --sign - "$APP"
codesign --verify --deep --strict "$APP"
echo "ok: codesign verified"

echo "==> Packaging ${ARTIFACT}.dmg"
STAGE="$(mktemp -d "${TMPDIR:-/tmp}/bloodhound-dmg.XXXXXX")"
trap 'rm -rf "$STAGE"' EXIT
cp -R "$APP" "$STAGE/Bloodhound.app"
ln -s /Applications "$STAGE/Applications"
hdiutil create \
    -volname "Bloodhound" \
    -srcfolder "$STAGE" \
    -ov \
    -format UDZO \
    "$DMG" >/dev/null
rm -rf "$STAGE"
trap - EXIT

echo "==> Packaging ${ARTIFACT}.zip"
ditto -c -k --sequesterRsrc --keepParent "$APP" "$ZIP"

echo "==> Writing checksums"
(
    cd "$ROOT/dist"
    shasum -a 256 "${ARTIFACT}.dmg" "${ARTIFACT}.zip" > "${ARTIFACT}.sha256"
)

if [[ "$INSTALL" -eq 1 ]]; then
    echo "==> Installing /Applications/Bloodhound.app"
    rm -rf "/Applications/Bloodhound.app"
    ditto "$APP" "/Applications/Bloodhound.app"
    codesign --verify --deep --strict "/Applications/Bloodhound.app"

    echo "==> Linking ~/.local/bin/bloodhound"
    mkdir -p "$HOME/.local/bin"
    ln -sfn "/Applications/Bloodhound.app/Contents/MacOS/Bloodhound" "$HOME/.local/bin/bloodhound"
    echo "ok: installed $("/Applications/Bloodhound.app/Contents/MacOS/Bloodhound" --version)"
fi

echo ""
echo "Artifacts:"
ls -lh "$DMG" "$ZIP" "$SHA"
