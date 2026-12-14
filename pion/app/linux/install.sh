#!/bin/sh
# still.fail preview on Linux, installed for the person who runs this (nothing of the system's touched, no root):
# installs into an immutable versioned release slot `$XDG_DATA_HOME/fail.still.mbui/releases/<build>/` paired with
# the Pion stub launcher `$XDG_DATA_HOME/fail.still.mbui/stillfail-updater` (never deleting or overwriting the
# currently-running slot in place; previous slots are kept until Boot Commit confirms the new build healthy and
# automatically rolled back if startup fails).
#
# Run from the unpacked archive:
#   ./still.fail-mbui/install.sh
# It needs GTK 4.12 or later: Ubuntu 24.04, Debian 13, Fedora 40 and newer. Pages in messages and sites show where
# WebKitGTK 6.0 is installed (Ubuntu's and Debian's libwebkitgtk-6.0-4, Fedora's webkitgtk6.0); without it the app
# says it cannot show them. PDFs show where poppler's GLib library is installed (most desktops have it). Videos play
# where GStreamer is, its base and good plugins with a decoder of H.264, which most phones' videos are (gst-libav's or
# openh264's); one it cannot play the app says so of.
set -e
clear_quarantine_flag=
for arg in "$@"; do
  [ "$arg" = "--clear-quarantine" ] && clear_quarantine_flag="--clear-quarantine"
done
from=$(cd "$(dirname "$0")" && pwd)
data=${XDG_DATA_HOME:-$HOME/.local/share}
id=fail.still.mbui
root=$data/$id
app=$root/app
state_dir=$root/updater
releases=$root/releases

ver=$(tr -d ' \t\r\n' < "$from/VERSION")
build=${ver##*.}
case "$build" in
  ''|*[!0-9]*|0) echo "install.sh: invalid VERSION '$ver'" >&2; exit 1 ;;
esac
[ -x "$from/stillfail-updater" ] || { echo "install.sh: missing stillfail-updater in $from" >&2; exit 1; }
# Which core the archive's app runs (its CORE, beta.sh linux's; none: ts, as every archive from before): the Hermes
# core's with its core.hbc (ts, or dual, which carries both cores), or the Pion core's (STILLFAIL_CORE=pion) with none,
# either refused otherwise.
core=ts
[ ! -f "$from/CORE" ] || core=$(tr -d ' \t\r\n' < "$from/CORE")
case "$core" in
  ts | dual) [ -f "$from/core.hbc" ] || { echo "install.sh: missing core.hbc in $from" >&2; exit 1; }; hbc="$from/core.hbc" ;;
  pion) [ ! -e "$from/core.hbc" ] || { echo "install.sh: core.hbc in $from, whose app runs the Pion core" >&2; exit 1; }; hbc= ;;
  *) echo "install.sh: invalid CORE '$core'" >&2; exit 1 ;;
esac

mkdir -p "$releases" "$state_dir" "$data/applications" "$data/icons/hicolor/512x512/apps"

# Serialize concurrent installs so two installers never race on `releases/<build>` or `stage-slot`.
lock_dir="$state_dir/install.lock.d"
cleanup_lock() { [ -z "${lock_owned:-}" ] || rm -rf "$lock_dir"; }
if command -v flock >/dev/null 2>&1; then
  exec 9>"$state_dir/install.lock"
  flock -w 30 9 || { echo "install.sh: another installer is running" >&2; exit 1; }
else
  waited=0
  until mkdir "$lock_dir" 2>/dev/null; do
    holder=$(cat "$lock_dir/pid" 2>/dev/null || true)
    if [ -n "$holder" ] && ! kill -0 "$holder" 2>/dev/null; then
      rm -rf "$lock_dir"
      continue
    fi
    waited=$((waited + 1))
    [ "$waited" -lt 30 ] || { echo "install.sh: another installer is running" >&2; exit 1; }
    sleep 1
  done
  printf '%s\n' "$$" > "$lock_dir/pid"
  lock_owned=1
  trap cleanup_lock EXIT INT TERM
fi

# Preserve a working legacy flat `$root/app` install as an immutable rollback slot BEFORE staging the first
# versioned slot so a crashing first migration rolls back cleanly instead of deleting the only working build.
# Fail closed: if a working flat install is present and cannot be backed up into an executable rollback slot,
# abort before mutating state or touching `$root/app`.
prev_build_args=""
if [ -d "$app" ] && [ ! -f "$app/.updater-wrapper" ] && [ -x "$app/stillfail" ]; then
  legacy_ver=""
  [ -f "$app/VERSION" ] && legacy_ver=$(tr -d ' \t\r\n' < "$app/VERSION" 2>/dev/null || true)
  legacy_build=${legacy_ver##*.}
  case "$legacy_build" in
    ''|*[!0-9]*|0) legacy_build="" ;;
  esac
  if [ -z "$legacy_build" ] || [ "$legacy_build" -ge "$build" ]; then
    if [ "$build" -gt 1 ]; then
      legacy_build=1
    else
      legacy_build=""
    fi
  fi
  if [ -z "$legacy_build" ]; then
    echo "install.sh: cannot choose rollback slot for existing flat install (target build=$build); refusing destructive migration" >&2
    exit 1
  fi
  legacy_slot="$releases/$legacy_build"
  # Always refresh `$legacy_slot` from the complete, runnable flat `$app` before replacing `$app`,
  # even if a leftover `$legacy_slot` already exists (with or without `.updater-slot-verified`, it may be
  # missing sibling runtime files such as `core.hbc`).
  legacy_stage="$releases/$legacy_build.staging.$$"
  rm -rf "$legacy_stage"
  mkdir -p "$legacy_stage"
  if ! cp -a "$app"/. "$legacy_stage/" || ! chmod +x "$legacy_stage/stillfail" || ! printf 'build=%s\nsource=legacy-flat\n' "$legacy_build" > "$legacy_stage/.updater-slot-verified"; then
    rm -rf "$legacy_stage"
    echo "install.sh: failed to copy existing flat install into rollback slot $legacy_build; preserving $app" >&2
    exit 1
  fi
  if [ -e "$legacy_slot" ]; then
    rm -rf "$legacy_slot"
  fi
  if ! mv "$legacy_stage" "$legacy_slot"; then
    rm -rf "$legacy_stage"
    echo "install.sh: failed to promote rollback slot $legacy_build; preserving $app" >&2
    exit 1
  fi
  if [ ! -f "$legacy_slot/.updater-slot-verified" ] || [ ! -x "$legacy_slot/stillfail" ]; then
    echo "install.sh: rollback slot $legacy_build is not executable; refusing destructive migration" >&2
    exit 1
  fi
  prev_build_args="--prev-build $legacy_build"
fi

# Stage into a brand-new immutable slot directory (never touching any running slot!).
slot_stage="$releases/$build.staging.$$"
slot_final="$releases/$build"
rm -rf "$slot_stage"
mkdir -p "$slot_stage"
# (what is copied is what an update's delta is made from: scripts/release-deltas.ts LINUX_INSTALLED, changed with it)
cp "$from/stillfail" "$from/stillfail-updater" "$from"/lib*.so* ${hbc:+"$hbc"} "$from/VERSION" "$slot_stage/"
chmod +x "$slot_stage/stillfail" "$slot_stage/stillfail-updater"

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

slot_identical=0
if [ -d "$slot_final" ] && [ -f "$slot_final/.updater-slot-verified" ]; then
  # Same-build reinstall: reuse `$slot_final` in place ONLY when EVERY runtime file in `$slot_stage`
  # (stillfail, stillfail-updater, lib*.so*, core.hbc where its core has one, VERSION) is present and byte-identical in `$slot_final`
  # AND `.updater-slot-verified` matches; otherwise promote `$slot_stage` atomically under `updater.lock` to repair.
  new_sha=$(sha256_of "$slot_stage/stillfail")
  if [ -n "$new_sha" ] && grep -q "sha256=$new_sha" "$slot_final/.updater-slot-verified" 2>/dev/null; then
    slot_identical=1
    for sf in "$slot_stage"/*; do
      bn=$(basename "$sf")
      if [ ! -f "$slot_final/$bn" ] || ! cmp -s "$sf" "$slot_final/$bn"; then
        slot_identical=0
        break
      fi
    done
  fi
fi

# Register and atomically promote `$slot_stage` -> `$slot_final` under `updater.lock` (using `$from/stillfail-updater`
# outside `$slot_stage`), eliminating any GC race between directory promotion and `state.json` persistence.
if [ "$slot_identical" = 1 ]; then
  rm -rf "$slot_stage"
  # shellcheck disable=SC2086
  "$from/stillfail-updater" stage-slot --root "$root" --state-dir "$state_dir" --build "$build" $prev_build_args --exe stillfail $clear_quarantine_flag
else
  # shellcheck disable=SC2086
  if ! "$from/stillfail-updater" stage-slot --root "$root" --state-dir "$state_dir" --build "$build" $prev_build_args --promote-from "$slot_stage" --exe stillfail $clear_quarantine_flag; then
    rm -rf "$slot_stage"
    exit 1
  fi
fi

# Atomically install root `stillfail-updater` binary (POSIX rename preserves any running old inode).
updater_tmp="$root/stillfail-updater.new.$$"
cp "$from/stillfail-updater" "$updater_tmp"
chmod 755 "$updater_tmp"
mv -f "$updater_tmp" "$root/stillfail-updater"

# its machine's builds' feed (x64's linux/mbui, arm64's linux-arm64/mbui: pion/app/scripts/beta.sh linux)
feed=linux/mbui
case $(uname -m) in aarch64 | arm64) feed=linux-arm64/mbui ;; esac

# Seamless migration from legacy flat `$root/app/stillfail`: move legacy dir aside only AFTER the new slot and
# updater are verified, and place a thin compatibility wrapper script at `$root/app/stillfail` that exports the
# app's identity environment (`MBUI_APP_ID`, `MBUI_APP_NAME`, `MBUI_UPDATE_FEED`, `MBUI_BETA`) so CLI and login
# autostart launches commit update health identically to the `.desktop` launcher.
legacy_moved=""
if [ -d "$app" ] && [ ! -f "$app/.updater-wrapper" ]; then
  legacy_moved="$root/.legacy-app.$$"
  rm -rf "$legacy_moved"
  mv "$app" "$legacy_moved"
fi
mkdir -p "$app"
wrapper_tmp="$app/stillfail.new.$$"
cat > "$wrapper_tmp" <<WRAP
#!/bin/sh
export MBUI_APP_ID="\${MBUI_APP_ID:-$id}"
export MBUI_APP_NAME="\${MBUI_APP_NAME:-still.fail preview}"
export MBUI_UPDATE_FEED="\${MBUI_UPDATE_FEED:-$feed}"
export MBUI_BETA="\${MBUI_BETA:-1}"
exec "$root/stillfail-updater" launch-slot --root "$root" --state-dir "$state_dir" --exe stillfail --initial-build "$build" -- "\$@"
WRAP
chmod 755 "$wrapper_tmp"
mv -f "$wrapper_tmp" "$app/stillfail"
printf '1\n' > "$app/.updater-wrapper"
[ -z "$legacy_moved" ] || rm -rf "$legacy_moved"

cp "$from/icon.png" "$data/icons/hicolor/512x512/apps/$id.png"
desktop_tmp="$data/applications/$id.desktop.new.$$"
cat > "$desktop_tmp" <<ENTRY
[Desktop Entry]
Type=Application
Name=still.fail preview
Comment=still.fail preview
Exec=env MBUI_APP_ID=$id "MBUI_APP_NAME=still.fail preview" MBUI_UPDATE_FEED=$feed MBUI_BETA=1 "$root/stillfail-updater" launch-slot --root "$root" --state-dir "$state_dir" --exe stillfail --initial-build "$build" --
Icon=$id
Terminal=false
Categories=Network;Chat;Development;
StartupWMClass=$id
ENTRY
mv -f "$desktop_tmp" "$data/applications/$id.desktop"
# Self-heal any legacy autostart entry that pointed directly into a versioned slot under `$releases/`.
autostart_file="${XDG_CONFIG_HOME:-$HOME/.config}/autostart/$id.desktop"
if [ -f "$autostart_file" ] && grep -q "$releases/" "$autostart_file" 2>/dev/null; then
  as_tmp="$autostart_file.new.$$"
  sed "s|Exec=.*|Exec=\"$app/stillfail\"|" "$autostart_file" > "$as_tmp" && mv -f "$as_tmp" "$autostart_file" || rm -f "$as_tmp"
fi
command -v update-desktop-database > /dev/null && update-desktop-database -q "$data/applications" || true
command -v gtk-update-icon-cache > /dev/null && gtk-update-icon-cache -q -t "$data/icons/hicolor" 2> /dev/null || true
echo "still.fail preview $ver installed: $slot_final (in your applications as still.fail preview)"
{ ldconfig -p || /sbin/ldconfig -p; } 2> /dev/null | grep -q "libwebkitgtk-6.0.so.4" ||
  echo "Pages in messages and sites need WebKitGTK 6.0: install libwebkitgtk-6.0-4 (Ubuntu, Debian) or webkitgtk6.0 (Fedora)"
{ ldconfig -p || /sbin/ldconfig -p; } 2> /dev/null | grep -q "libpoppler-glib.so.8" ||
  echo "PDFs need poppler: install libpoppler-glib8t64 (Ubuntu, Debian) or poppler-glib (Fedora)"
# (GStreamer's plugins where the system keeps them: Debian's and Ubuntu's /usr/lib/<arch>/, Fedora's /usr/lib64/)
plugins=$(ls /usr/lib*/gstreamer-1.0 /usr/lib/*/gstreamer-1.0 2> /dev/null || true)
{ echo "$plugins" | grep -q "libgstplayback.so" && echo "$plugins" | grep -qE "libgst(libav|openh264)[.]so"; } ||
  echo "Videos need GStreamer with an H.264 decoder: install gstreamer1.0-plugins-good and gstreamer1.0-libav (Ubuntu, Debian) or gstreamer1-plugins-good and gstreamer1-plugin-openh264 (Fedora)"
