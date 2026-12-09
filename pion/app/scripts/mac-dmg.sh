#!/bin/bash
# Build, layout, compress, sign, and (when Developer ID signed) notarize + best-effort staple
# a macOS drag-to-Applications .dmg from an already-signed .app bundle.
# Zero AppleScript / Finder GUI dependency so headless CI runners never hang.
#
# Usage: mac-dmg.sh <path/to/App.app> <path/to/output.dmg> [VolumeName]
set -euo pipefail

D="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SF_SRC="${SF_SRC:-$(cd "$D/../../.." && pwd)}"

APP_PATH="${1:?usage: mac-dmg.sh <App.app> <output.dmg> [VolumeName]}"
DMG_OUT="${2:?usage: mac-dmg.sh <App.app> <output.dmg> [VolumeName]}"
VOLNAME="${3:-$(basename "$APP_PATH" .app)}"

[ -d "$APP_PATH" ] || { echo "mac-dmg.sh: app bundle not found: $APP_PATH" >&2; exit 1; }
APP_BASENAME="$(basename "$APP_PATH")"

retry_hdiutil() {
  local attempt
  for attempt in 1 2 3; do
    if hdiutil "$@"; then
      return 0
    fi
    if [ "$attempt" -lt 3 ]; then
      echo "mac-dmg.sh: hdiutil $1 failed (attempt $attempt/3); retrying in 2s" >&2
      sleep 2
    fi
  done
  return 1
}

WORK="$(mktemp -d "${TMPDIR:-/tmp}/sf-dmg.XXXXXX")"
MOUNT_POINT=""
cleanup() {
  if [ -n "$MOUNT_POINT" ] && [ -d "$MOUNT_POINT" ]; then
    hdiutil detach "$MOUNT_POINT" -force >/dev/null 2>&1 || true
  fi
  rm -rf "$WORK"
}
trap cleanup EXIT

STAGE="$WORK/stage"
mkdir -p "$STAGE/.background"

# 1. Render HiDPI background TIFF (cached by mac-dmg-bg.swift hash beside DMG_OUT to avoid recompiling Swift on warm hosts).
BG_HASH="$(shasum -a 256 "$D/mac-dmg-bg.swift" | cut -c1-12)"
BG_CACHE="$(dirname "$DMG_OUT")/dmg-bg-$BG_HASH.tiff"
if [ ! -f "$BG_CACHE" ]; then
  swift "$D/mac-dmg-bg.swift" "$WORK/bg.png" "$WORK/bg@2x.png"
  mkdir -p "$(dirname "$BG_CACHE")"
  tiffutil -cathidpicheck "$WORK/bg.png" "$WORK/bg@2x.png" -out "$BG_CACHE.tmp" >/dev/null
  mv -f "$BG_CACHE.tmp" "$BG_CACHE"
fi
cp "$BG_CACHE" "$STAGE/.background/background.tiff"

# 2. Stage signed .app bundle, /Applications symlink, and volume icon.
ditto "$APP_PATH" "$STAGE/$APP_BASENAME"
ln -s /Applications "$STAGE/Applications"
if [ -f "$APP_PATH/Contents/Resources/AppIcon.icns" ]; then
  cp "$APP_PATH/Contents/Resources/AppIcon.icns" "$STAGE/.VolumeIcon.icns"
fi

# 3. Create writable HFS+ disk image sized with generous headroom for .DS_Store and HFS+ catalog.
STAGE_KB="$(du -sk "$STAGE" | awk '{print $1}')"
IMAGE_KB=$(( STAGE_KB + STAGE_KB / 4 + 32768 ))
RW_DMG="$WORK/rw.dmg"
retry_hdiutil create -quiet -ov -srcfolder "$STAGE" -volname "$VOLNAME" -fs HFS+ -size "${IMAGE_KB}k" -format UDRW "$RW_DMG"

# 4. Attach read-write (nobrowse, no Finder GUI needed), hide metadata, set custom volume icon bit, and write .DS_Store.
ATTACH_OUT="$(retry_hdiutil attach -readwrite -noverify -noautoopen -nobrowse "$RW_DMG")"
MOUNT_POINT="$(printf '%s\n' "$ATTACH_OUT" | awk -F'\t' '/\/Volumes\// { print $NF; exit }')"
[ -n "$MOUNT_POINT" ] && [ -d "$MOUNT_POINT" ] || {
  echo "mac-dmg.sh: failed to determine mount point from hdiutil attach" >&2
  printf '%s\n' "$ATTACH_OUT" >&2
  exit 1
}

chflags hidden "$MOUNT_POINT/.background" 2>/dev/null || true
if [ -f "$MOUNT_POINT/.VolumeIcon.icns" ]; then
  chflags hidden "$MOUNT_POINT/.VolumeIcon.icns" 2>/dev/null || true
  # Set kHasCustomIcon (0x0400) in the volume root's 32-byte FinderInfo xattr (bytes 8..9).
  xattr -wx com.apple.FinderInfo \
    "0000000000000000040000000000000000000000000000000000000000000000" \
    "$MOUNT_POINT" 2>/dev/null || true
fi

python3 "$D/mac-dmg-layout.py" \
  --mount "$MOUNT_POINT" \
  --volname "$VOLNAME" \
  --app "$APP_BASENAME" \
  --bg-rel ".background/background.tiff"

# Prevent Spotlight/fsevents clutter inside the read-only image.
rm -rf "$MOUNT_POINT/.fseventsd" "$MOUNT_POINT/.Trashes" 2>/dev/null || true
sync

for attempt in 1 2 3 4 5; do
  if hdiutil detach "$MOUNT_POINT" >/dev/null 2>&1; then
    MOUNT_POINT=""
    break
  fi
  sleep 1
done
if [ -n "$MOUNT_POINT" ]; then
  hdiutil detach "$MOUNT_POINT" -force >/dev/null
  MOUNT_POINT=""
fi

# 5. Convert to compressed read-only UDZO image (zlib-level=6 balances speed and size) and verify integrity.
mkdir -p "$(dirname "$DMG_OUT")"
rm -f "$DMG_OUT"
retry_hdiutil convert "$RW_DMG" -format UDZO -imagekey zlib-level=6 -ov -o "$DMG_OUT" >/dev/null
hdiutil verify "$DMG_OUT" >/dev/null

# 6. Sign DMG (Developer ID + timestamp when releasing, else ad-hoc) and single-pass notarize + best-effort staple.
SIGN_HOW=(--timestamp=none)
case "${MAC_SIGN_IDENTITY:-}" in
  "Developer ID Application:"*) SIGN_HOW=(--timestamp) ;;
esac
codesign --force --sign "${MAC_SIGN_IDENTITY:--}" "${SIGN_HOW[@]}" "$DMG_OUT"
codesign --verify --verbose=2 "$DMG_OUT" 2>&1 | sed 's/^/dmg-codesign: /'

case "${MAC_SIGN_IDENTITY:-}" in
  "Developer ID Application:"*)
    python3 "$SF_SRC/.github/mac_signing.py" notarize "$DMG_OUT" --best-effort-staple
    ;;
esac

echo "mac-dmg.sh: $(basename "$DMG_OUT") $(wc -c < "$DMG_OUT" | tr -d ' ') bytes"
