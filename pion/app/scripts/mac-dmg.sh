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
RW_DMG="$WORK/rw.dmg"

# hdiutil's create, attach, detach, convert and verify (a few seconds) run one image at a time on a Mac: two at once
# (.github/release-desktop-both.sh makes still.fail's and monoid's beside each other) leave diskimagesiod answering
# EAGAIN or an eject unfinished. A flock on one file (fd 9) is held from create to verify alone, never over the
# signing and notarizing after it, and is let go by the kernel with the last process holding it: one killed leaves
# nothing to reclaim. Waited for SF_MAC_DMG_LOCK_WAIT_S (90) at most, then gone on without, as before there was one;
# SF_MAC_DMG_LOCK names another lock file (a test's own).
HDIUTIL_LOCK="${SF_MAC_DMG_LOCK:-${RUNNER_TEMP:-${TMPDIR:-/tmp}}/sf-mac-dmg-hdiutil.lock}"
HDIUTIL_LOCK_WAIT_S="${SF_MAC_DMG_LOCK_WAIT_S:-90}"
LOCKED=""
lock_hdiutil() {
  exec 9>>"$HDIUTIL_LOCK"
  if python3 -c '
import fcntl, signal, sys
wait, path = max(1, int(sys.argv[1])), sys.argv[2]
try:
    fcntl.flock(9, fcntl.LOCK_EX | fcntl.LOCK_NB)
    sys.exit(0)
except BlockingIOError:
    pass
try:
    holder = open(path).read().strip() or "another run"
except OSError:
    holder = "another run"
print(f"mac-dmg.sh: waiting up to {wait} s for {path} (held by {holder})", file=sys.stderr, flush=True)
def late(*_):
    sys.exit(1)
signal.signal(signal.SIGALRM, late)
signal.alarm(wait)
fcntl.flock(9, fcntl.LOCK_EX)
' "$HDIUTIL_LOCK_WAIT_S" "$HDIUTIL_LOCK"; then
    LOCKED=1
    printf '%s %s\n' "$$" "$VOLNAME" > "$HDIUTIL_LOCK"
  else
    echo "mac-dmg.sh: $HDIUTIL_LOCK still held after ${HDIUTIL_LOCK_WAIT_S} s; going on without it" >&2
    exec 9>&-
  fi
}
unlock_hdiutil() {
  if [ -n "$LOCKED" ]; then
    : > "$HDIUTIL_LOCK"
    LOCKED=""
  fi
  exec 9>&-
}

# The whole disk (/dev/diskN) hdiutil has rw.dmg attached as now, by its own table (not by the device or mount point
# attach said, which may since be another image's), empty when it is attached nowhere; status 2 when hdiutil info
# itself did not answer.
image_dev() {
  local info
  info="$(hdiutil info 2>/dev/null)" || return 2
  printf '%s\n' "$info" | awk -v p="/${WORK##*/}/rw.dmg" '
    /^image-path/ { ours = length($0) >= length(p) && substr($0, length($0) - length(p) + 1) == p; next }
    /^=+$/ { ours = 0; next }
    ours && $1 ~ /^\/dev\/disk[0-9]+/ { d = $1; sub(/s[0-9]+$/, "", d); print d; exit }'
}

# Detach rw.dmg by its device until hdiutil no longer has it. An eject that fails after the unmount (diskimagesiod
# busy) leaves the device attached and the mount point gone, so the mount point is never what is detached again, and
# an image found attached nowhere is detached, whatever hdiutil said. Every failure says hdiutil's own words.
detach_image() {
  local attempt dev target out force=""
  for attempt in 1 2 3 4 5 6; do
    if dev="$(image_dev)"; then
      [ -n "$dev" ] || return 0
      target=$dev
    else
      target=${ATTACH_DEV:-$MOUNT_POINT}
      [ -n "$target" ] && [ -e "$target" ] || return 0
    fi
    [ "$attempt" -lt 6 ] || force=-force
    if out="$(hdiutil detach "$target" ${force:+"$force"} 2>&1)"; then
      return 0
    fi
    echo "mac-dmg.sh: hdiutil detach $target${force:+ $force} failed (attempt $attempt/6): $out" >&2
    [ "$attempt" -eq 6 ] || sleep 1
  done
  dev="$(image_dev)" && [ -z "$dev" ]
}

ATTACHED=""
ATTACH_DEV=""
MOUNT_POINT=""
cleanup() {
  if [ -n "$ATTACHED" ]; then
    detach_image || echo "mac-dmg.sh: $RW_DMG left attached" >&2
  fi
  unlock_hdiutil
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
  # (its own name until whole: two runs beside each other on one directory never write into one file)
  tiffutil -cathidpicheck "$WORK/bg.png" "$WORK/bg@2x.png" -out "$BG_CACHE.tmp.$$" >/dev/null
  mv -f "$BG_CACHE.tmp.$$" "$BG_CACHE"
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
lock_hdiutil
retry_hdiutil create -quiet -ov -srcfolder "$STAGE" -volname "$VOLNAME" -fs HFS+ -size "${IMAGE_KB}k" -format UDRW "$RW_DMG"

# 4. Attach read-write (nobrowse, no Finder GUI needed), hide metadata, set custom volume icon bit, and write .DS_Store.
# The mount point stays /Volumes/<VOLNAME>: the background's alias names it (mac-dmg-layout.py).
ATTACHED=1
for attempt in 1 2 3; do
  if ATTACH_OUT="$(hdiutil attach -readwrite -noverify -noautoopen -nobrowse "$RW_DMG")"; then
    break
  fi
  # (a failed attach may still have attached it: detached before the next, which would find it busy)
  detach_image || true
  if [ "$attempt" -eq 3 ]; then
    echo "mac-dmg.sh: hdiutil attach failed 3 times" >&2
    exit 1
  fi
  echo "mac-dmg.sh: hdiutil attach failed (attempt $attempt/3); retrying in 2s" >&2
  sleep 2
done
ATTACH_DEV="$(printf '%s\n' "$ATTACH_OUT" | awk '$1 ~ /^\/dev\/disk[0-9]+/ { d = $1; sub(/s[0-9]+$/, "", d); print d; exit }')"
MOUNT_POINT="$(printf '%s\n' "$ATTACH_OUT" | awk -F'\t' '$1 ~ /^\/dev\/disk/ && $NF ~ /^\// { print $NF; exit }')"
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

detach_image || { echo "mac-dmg.sh: $RW_DMG is still attached after 6 detaches" >&2; exit 1; }
ATTACHED=""
MOUNT_POINT=""
ATTACH_DEV=""

# 5. Convert to compressed read-only UDZO image (zlib-level=6 balances speed and size) and verify integrity.
mkdir -p "$(dirname "$DMG_OUT")"
rm -f "$DMG_OUT"
retry_hdiutil convert "$RW_DMG" -format UDZO -imagekey zlib-level=6 -ov -o "$DMG_OUT" >/dev/null
retry_hdiutil verify "$DMG_OUT" >/dev/null
unlock_hdiutil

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
