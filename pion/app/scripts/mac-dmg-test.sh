#!/bin/bash
# mac-dmg.sh over a stand-in hdiutil, swift, tiffutil, ditto and codesign (no disk image, signing or Apple call; macOS
# or Linux): an eject that fails after the unmount, an image detached though hdiutil said it failed, an attach that
# failed yet attached, a run failing with its image attached, two runs at once (create to verify one at a time, each
# letting go before it signs), a holder killed, and one never letting go.
#   bash pion/app/scripts/mac-dmg-test.sh [mac-dmg.sh to test]
# Ordered by FIFOs, never by time; a run not done in WATCHDOG_S (60) fails as hung.
set -euo pipefail
D=$(cd "$(dirname "$0")" && pwd)
SUBJECT=${1:-$D/mac-dmg.sh}
T=$(mktemp -d "${TMPDIR:-/tmp}/mac-dmg-test.XXXXXX")
T=$(cd "$T" && pwd -P)
HOLDER=""
trap '[ -z "$HOLDER" ] || kill -9 "$HOLDER" 2>/dev/null; rm -rf "$T"' EXIT
fail() { echo "mac-dmg-test: $*" >&2; exit 1; }

mkdir -p "$T/scripts" "$T/bin" "$T/app/Test.app/Contents/Resources"
cp "$SUBJECT" "$T/scripts/mac-dmg.sh"
printf '// background\n' > "$T/scripts/mac-dmg-bg.swift"
cat > "$T/scripts/mac-dmg-layout.py" <<'EOF'
import os, sys
if os.environ.get("LAYOUT_FAIL") == "1":
    sys.exit("layout: failed")
mount = sys.argv[sys.argv.index("--mount") + 1]
open(os.path.join(mount, ".DS_Store"), "w").write("layout")
EOF
printf 'app\n' > "$T/app/Test.app/Contents/Info.plist"
printf 'icns\n' > "$T/app/Test.app/Contents/Resources/AppIcon.icns"

# Whether the hdiutil lock is held by an ancestor of the caller (held) or by none of them (free).
cat > "$T/bin/lockcheck.py" <<'EOF'
import fcntl, os, subprocess, sys
mode, path = sys.argv[1], sys.argv[2]
ancestors, pid = set(), os.getppid()
while pid > 1:
    ancestors.add(pid)
    pid = int(subprocess.run(["ps", "-o", "ppid=", "-p", str(pid)], capture_output=True, text=True).stdout.strip() or 1)
try:
    owner = int(open(path).read().split()[0])
except (OSError, IndexError, ValueError):
    owner = None
with open(path, "a") as f:
    try:
        fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
        locked = False
        fcntl.flock(f, fcntl.LOCK_UN)
    except BlockingIOError:
        locked = True
mine = locked and owner in ancestors
if (mode == "held") != mine:
    print(f"lock {mode}? locked={locked} owner={owner}")
    sys.exit(1)
EOF

# hdiutil: images attached are files in $STATE/images (path, device, mount point), devices taken by mkdir.
cat > "$T/bin/hdiutil" <<'EOF'
#!/bin/sh
cmd=$1; shift
echo "${ROLE:-x} $cmd $*" >> "$STATE/events"
case "$cmd" in create|attach|detach|convert|verify)
  if [ "${CHECK_LOCK:-0}" = 1 ] && ! why=$(python3 "$BIN/lockcheck.py" held "$LOCKFILE"); then
    echo "${ROLE:-x} hdiutil $cmd outside the lock: $why" >> "$STATE/violations"
  fi ;;
esac
last() { for a do :; done; printf '%s' "$a"; }
entry_of() {  # image path, device or mount point -> entry file
  for e in "$STATE"/images/*; do
    [ -f "$e" ] || continue
    if [ "$(sed -n 1p "$e")" = "$1" ] || [ "$(sed -n 2p "$e")" = "$1" ] || [ "$(sed -n 3p "$e")" = "$1" ]; then echo "$e"; return 0; fi
  done
  return 1
}
case "$cmd" in
  create) : > "$(last "$@")" ;;
  attach)
    img=$(last "$@")
    ! entry_of "$img" >/dev/null || { echo "hdiutil: attach failed - Resource busy" >&2; exit 16; }
    n=7; while ! mkdir "$STATE/dev-$n" 2>/dev/null; do n=$((n + 1)); done
    mnt="$VOLUMES/$(basename "$(dirname "$img")")"
    mkdir -p "$mnt"
    printf '%s\n%s\n%s\n' "$img" "/dev/disk$n" "$mnt" > "$STATE/images/disk$n"
    if [ "${ATTACH_PARTIAL:-0}" = 1 ] && [ ! -e "$STATE/attach-partial" ]; then
      : > "$STATE/attach-partial"; echo "hdiutil: attach failed - Resource temporarily unavailable" >&2; exit 35
    fi
    [ "${ROLE:-}" != a ] || read -r _ < "$SYNC/a-attached"
    printf '/dev/disk%s          \tGUID_partition_scheme          \t\n/dev/disk%ss1        \tApple_HFS                      \t%s\n' "$n" "$n" "$mnt" ;;
  info)
    printf 'framework       : 710\ndriver          : 710\n'
    for e in "$STATE"/images/*; do
      [ -f "$e" ] || continue
      dev=$(sed -n 2p "$e"); mnt=$(sed -n 3p "$e"); [ -d "$mnt" ] || mnt=
      printf '================================================\nimage-path      : %s\nimage-alias     : %s\n%s\tGUID_partition_scheme\t\n%ss1\tApple_HFS\t%s\n' \
        "$(sed -n 1p "$e")" "$(sed -n 1p "$e")" "$dev" "$dev" "$mnt"
    done ;;
  detach)
    target=$1
    e=$(entry_of "$target") || { echo "hdiutil: detach failed - No such file or directory" >&2; exit 1; }
    mnt=$(sed -n 3p "$e")
    case "$target" in /dev/*) ;; *) [ -d "$mnt" ] || { echo "hdiutil: detach failed - No such file or directory" >&2; exit 1; } ;; esac
    if [ "${DETACH_FLAKY:-0}" = 1 ] && [ ! -e "$e.flaked" ]; then
      : > "$e.flaked"; rm -rf "$mnt"
      echo "hdiutil: couldn't eject \"$(basename "$(sed -n 2p "$e")")\" - Resource busy" >&2; exit 16
    fi
    rm -rf "$mnt"; rm -f "$e" "$e.flaked"
    if [ "${DETACH_GONE:-0}" = 1 ] && [ ! -e "$STATE/gone" ]; then
      : > "$STATE/gone"; echo "hdiutil: detach failed - No such file or directory" >&2; exit 1
    fi
    echo "\"$target\" ejected." ;;
  convert)
    ! entry_of "$1" >/dev/null || { echo "hdiutil: convert failed - Resource temporarily unavailable" >&2; exit 35; }
    while [ "$#" -gt 0 ]; do [ "$1" != -o ] || { shift; printf 'udzo\n' > "$1"; }; shift; done ;;
  verify)
    [ "${ROLE:-}" != a ] || read -r _ < "$SYNC/b-waiting"
    [ "${ROLE:-}" != b ] || echo verified > "$SYNC/b-verified" ;;
  *) echo "hdiutil: $cmd unknown" >&2; exit 2 ;;
esac
EOF
cat > "$T/bin/codesign" <<'EOF'
#!/bin/sh
echo "${ROLE:-x} codesign $*" >> "$STATE/events"
case "$1" in --force)
  if [ "${CHECK_LOCK:-0}" = 1 ] && ! why=$(python3 "$BIN/lockcheck.py" free "$LOCKFILE"); then
    echo "${ROLE:-x} codesign inside the lock: $why" >> "$STATE/violations"
  fi
  [ "${ROLE:-}" != a ] || read -r _ < "$SYNC/b-verified" ;;
esac
EOF
cat > "$T/bin/ditto" <<'EOF'
#!/bin/sh
cp -R "$1" "$2"
[ "${ROLE:-}" != b ] || echo arrived > "$SYNC/a-attached"
EOF
cat > "$T/bin/swift" <<'EOF'
#!/bin/sh
printf 'png\n' > "$2"; printf 'png2\n' > "$3"
EOF
cat > "$T/bin/tiffutil" <<'EOF'
#!/bin/sh
while [ "$#" -gt 0 ]; do [ "$1" != -out ] || { shift; printf 'tiff\n' > "$1"; }; shift; done
EOF
for tool in chflags xattr; do printf '#!/bin/sh\n' > "$T/bin/$tool"; done
chmod +x "$T/bin"/*

# start NAME [ENV=VALUE...]: mac-dmg.sh in the background in a case of its own (PID in $PID, stderr in $T/NAME/err
# or ERR); finish NAME PID: its status in $T/NAME/status. SHARED_STATE, SHARED_VOLUMES and LOCKFILE share them.
start() {
  local name=$1; shift
  local at="$T/$name"
  mkdir -p "$at/state/images" "$at/Volumes" "$at/out"
  env PATH="$T/bin:$PATH" BIN="$T/bin" STATE="${SHARED_STATE:-$at/state}" VOLUMES="${SHARED_VOLUMES:-$at/Volumes}" \
    SYNC="$T/sync" LOCKFILE="${LOCKFILE:-$at/hdiutil.lock}" SF_MAC_DMG_LOCK="${LOCKFILE:-$at/hdiutil.lock}" \
    TMPDIR="$at" MAC_SIGN_IDENTITY= "$@" \
    bash "$T/scripts/mac-dmg.sh" "$T/app/Test.app" "$at/out/Test.dmg" "Test $name" > "$at/out.log" 2> "${ERR:-$at/err}" &
  PID=$!
}
finish() {
  local status=0 dog
  # (a watchdog alone: every case ends by its own FIFOs long before it)
  ( sleep "${WATCHDOG_S:-60}"; kill -9 "$2" ) 2>/dev/null &
  dog=$!
  wait "$2" || status=$?
  pkill -P "$dog" 2>/dev/null || true
  kill "$dog" 2>/dev/null || true
  wait "$dog" 2>/dev/null || true
  echo "$status" > "$T/$1/status"
}
run() { local name=$1; shift; start "$name" "$@"; finish "$name" "$PID"; }
status() { cat "$T/$1/status"; }
attached() { ls "${2:-$T/$1/state}/images" | grep -c . || true; }
ok() {  # NAME: exited 0, a DMG made, nothing left attached
  [ "$(status "$1")" = 0 ] || fail "$1: exit $(status "$1"): $(cat "$T/$1/err")"
  [ -s "$T/$1/out/Test.dmg" ] || fail "$1: no DMG"
  [ "$(attached "$1")" = 0 ] || fail "$1: an image left attached"
  [ ! -e "$T/$1/state/violations" ] || fail "$1: $(cat "$T/$1/state/violations")"
}
mkdir -p "$T/sync"

# An eject failing after the unmount: the device detached again, never the mount point it no longer has.
run flaky DETACH_FLAKY=1 CHECK_LOCK=1
ok flaky
grep -q "hdiutil detach /dev/disk7 failed (attempt 1/6): hdiutil: couldn't eject \"disk7\" - Resource busy" "$T/flaky/err" \
  || fail "flaky: hdiutil's own words not said: $(cat "$T/flaky/err")"
grep -q 'No such file or directory' "$T/flaky/err" && fail "flaky: detached by a mount point gone: $(cat "$T/flaky/err")"
[ "$(grep -c ' detach ' "$T/flaky/state/events")" = 2 ] || fail "flaky: not detached twice: $(cat "$T/flaky/state/events")"

# hdiutil saying a detach failed that did detach: done, not tried again.
run gone DETACH_GONE=1 CHECK_LOCK=1
ok gone
[ "$(grep -c ' detach ' "$T/gone/state/events")" = 1 ] || fail "gone: detached again: $(cat "$T/gone/state/events")"

# An attach failing that attached: detached before the next attach.
run partial ATTACH_PARTIAL=1 CHECK_LOCK=1
ok partial
grep -q 'attach failed (attempt 1/3)' "$T/partial/err" || fail "partial: no second attach: $(cat "$T/partial/err")"

# A run failing with its image attached detaches it and lets the lock go.
run broken LAYOUT_FAIL=1
[ "$(status broken)" != 0 ] || fail "broken: a failed layout succeeded"
[ "$(attached broken)" = 0 ] || fail "broken: its image left attached"
python3 "$T/bin/lockcheck.py" free "$T/broken/hdiutil.lock" > /dev/null || fail "broken: the lock still held"

# Two at once on one lock and one hdiutil: a holds it from create to verify while b waits on it; a signs only once b
# has verified (so a let it go before signing).
mkfifo "$T/sync/a-attached" "$T/sync/b-waiting" "$T/sync/b-verified"
mkdir -p "$T/pair/state/images" "$T/pair/Volumes"
export SHARED_STATE="$T/pair/state" SHARED_VOLUMES="$T/pair/Volumes" LOCKFILE="$T/pair/hdiutil.lock"
mkdir -p "$T/a" "$T/b"
mkfifo "$T/b/errpipe"
# (b's stderr read as it comes: its saying it waits on the lock is what lets a's verify end)
( while IFS= read -r line; do
    printf '%s\n' "$line" >> "$T/b/err.seen"
    case $line in *"waiting up to"*) echo waiting > "$T/sync/b-waiting" ;; esac
  done < "$T/b/errpipe" ) &
watcher=$!
start a ROLE=a CHECK_LOCK=1
pid_a=$PID
ERR="$T/b/errpipe" start b ROLE=b CHECK_LOCK=1
pid_b=$PID
finish a "$pid_a"
finish b "$pid_b"
wait "$watcher" 2>/dev/null || true
cp "$T/b/err.seen" "$T/b/err" 2>/dev/null || : > "$T/b/err"
cp -R "$SHARED_STATE" "$T/a/state"; cp -R "$SHARED_STATE" "$T/b/state"
unset SHARED_STATE SHARED_VOLUMES LOCKFILE
ok a
ok b
grep -q 'waiting up to 90 s' "$T/b/err" || fail "pair: b never waited on the lock: $(cat "$T/b/err")"
events=$T/pair/state/events
last_a_verify=$(grep -n '^a verify' "$events" | tail -1 | cut -d: -f1)
first_b_create=$(grep -n '^b create' "$events" | head -1 | cut -d: -f1)
[ "$last_a_verify" -lt "$first_b_create" ] || fail "pair: b's create before a's verify: $(cat "$events")"
# (a's signing waits on b's verify: had a kept the lock into signing, b could never have verified, and both hang)
grep -q '^a codesign --force' "$events" || fail "pair: a never signed: $(cat "$events")"

# A holder killed with the lock held leaves nothing to wait for.
mkdir -p "$T/killed"
python3 -c '
import fcntl, os, signal, sys
pid = os.fork()
if pid == 0:
    f = open(sys.argv[1], "a"); fcntl.flock(f, fcntl.LOCK_EX)
    open(sys.argv[1], "w").write(f"{os.getpid()} killed\n")
    os.kill(os.getpid(), signal.SIGKILL)
_, status = os.waitpid(pid, 0)
sys.exit(0 if os.WIFSIGNALED(status) else 1)' "$T/killed/hdiutil.lock" || fail "killed: the holder not killed"
grep -q killed "$T/killed/hdiutil.lock" || fail "killed: the holder never held it"
run killed CHECK_LOCK=1
ok killed
grep -q 'waiting up to' "$T/killed/err" && fail "killed: waited on a dead holder: $(cat "$T/killed/err")"

# One never letting go: past SF_MAC_DMG_LOCK_WAIT_S, made without it.
mkdir -p "$T/stuck"
mkfifo "$T/stuck/holder"
python3 -c '
import fcntl, os, signal, sys
f = open(sys.argv[1], "a"); fcntl.flock(f, fcntl.LOCK_EX)
open(sys.argv[1], "w").write(f"{os.getpid()} stuck\n")
print("held", flush=True)
signal.pause()' "$T/stuck/hdiutil.lock" > "$T/stuck/holder" &
HOLDER=$!
read -r _ < "$T/stuck/holder"
run stuck SF_MAC_DMG_LOCK_WAIT_S=1
ok stuck
grep -q "held by $HOLDER stuck" "$T/stuck/err" || fail "stuck: the holder not named: $(cat "$T/stuck/err")"
grep -q 'still held after 1 s; going on without it' "$T/stuck/err" || fail "stuck: $(cat "$T/stuck/err")"

kill "$HOLDER"
wait "$HOLDER" 2>/dev/null || true
HOLDER=""
echo "mac-dmg-test: ok"
