#!/bin/sh
# Deterministic tests for .github/actions/setup-mac/disk-floor.sh and .github/actions/disk-mark (df and upkeep.sh
# stood in for: MACOS_CI_FREE_KB, MACOS_CI_UPKEEP; upkeep.sh's lock is a real one, held by a process of the test's).
set -eu

repo=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
floor="$repo/.github/actions/setup-mac/disk-floor.sh"
tmp=$(mktemp -d "${TMPDIR:-/tmp}/test-setup-mac-disk-floor.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
gib=1048576
upkeep="$tmp/upkeep"
printf '#!/bin/sh\necho "UPKEEP_FORCE=$UPKEEP_FORCE $*" >> "%s/upkeep.log"\n' "$tmp" > "$upkeep"
chmod +x "$upkeep"
lock="$tmp/upkeep.lock"
export UPKEEP_LOCK_FILE="$lock"
run() { # free readings (KiB, one a line)...
  rm -f "$tmp/upkeep.log"; : > "$tmp/free"
  for k in "$@"; do echo "$k" >> "$tmp/free"; done
  set +e
  RUNNER_NAME=mini1-9 MACOS_CI_FREE_KB="$tmp/free" MACOS_CI_UPKEEP="${UPKEEP_CMD:-$upkeep}" sh "$floor" /checkout > "$tmp/out" 2>&1
  rc=$?
  set -e
}
# Holds upkeep.sh's lock as a running upkeep would, until let go (hold; ...; let_go): no sleeps, two fifos.
hold() {
  rm -f "$tmp/held" "$tmp/go"; mkfifo "$tmp/held" "$tmp/go"
  if command -v lockf >/dev/null 2>&1; then
    lockf -s -k "$lock" sh -c 'echo held > "$1"; read x < "$2"' _ "$tmp/held" "$tmp/go" &
  else
    flock "$lock" sh -c 'echo held > "$1"; read x < "$2"' _ "$tmp/held" "$tmp/go" &
  fi
  holder=$!
  read x < "$tmp/held"
}
let_go() { echo go > "$tmp/go"; wait "$holder"; }

# 1. Room enough: nothing run, nothing said.
run $((25 * gib))
[ "$rc" = 0 ] || fail "25 GiB free must pass"
[ ! -s "$tmp/out" ] || fail "nothing said with room enough: $(cat "$tmp/out")"
[ ! -e "$tmp/upkeep.log" ] || fail "no upkeep with room enough"

# 2. Under the floor, no upkeep running, upkeep makes room: forced upkeep of the checkout, then on.
run $((3 * gib)) $((3 * gib)) $((40 * gib))
[ "$rc" = 0 ] || fail "room made by upkeep must pass: $(cat "$tmp/out")"
grep -qx 'UPKEEP_FORCE=1 /checkout' "$tmp/upkeep.log" || fail "upkeep must run forced on the checkout: $(cat "$tmp/upkeep.log")"
grep -q '3.0 GiB free < 10 GiB on mini1-9' "$tmp/out" || fail "the reading before upkeep said"
! grep -q '::error' "$tmp/out" || fail "no error once upkeep made room"

# 3. Still under the floor after upkeep: the job stops here, saying the runner and the numbers.
run $((3 * gib)) $((3 * gib)) $((4 * gib))
[ "$rc" = 1 ] || fail "4 GiB after upkeep must fail the setting up (rc $rc)"
grep -q '^::error title=Runner disk low::runner disk low on mini1-9: 4.0 GiB free < 10 GiB after upkeep' "$tmp/out" || fail "error line: $(cat "$tmp/out")"

# 3b. setup-mac's own upkeep ran whole just now: judged at once, no second upkeep.
rm -f "$tmp/upkeep.log"; echo $((3 * gib)) > "$tmp/free"
DISK_FLOOR_UPKEEP_RAN=1 MACOS_CI_FREE_KB="$tmp/free" MACOS_CI_UPKEEP="$upkeep" sh "$floor" /checkout > "$tmp/out" 2>&1 && fail "3 GiB after upkeep ran must fail"
[ ! -e "$tmp/upkeep.log" ] || fail "no second upkeep once setup-mac's ran"
grep -q '::error title=Runner disk low::' "$tmp/out" || fail "judged at once: $(cat "$tmp/out")"

# 3c. Another runner's upkeep holds the lock and frees the room: wait for it, read again, pass with no upkeep of its own.
hold
rm -f "$tmp/upkeep.log"; printf '%s\n%s\n' $((3 * gib)) $((30 * gib)) > "$tmp/free"
RUNNER_NAME=mini1-9 MACOS_CI_FREE_KB="$tmp/free" MACOS_CI_UPKEEP="$upkeep" sh "$floor" /checkout > "$tmp/out" 2>&1 &
floor_pid=$!
# (it cannot end while the lock is held: it waits for it before reading again)
kill -0 "$floor_pid" 2>/dev/null || fail "disk-floor ended while another upkeep held the lock: $(cat "$tmp/out")"
let_go
wait "$floor_pid" || fail "room freed by the running upkeep must pass: $(cat "$tmp/out")"
[ ! -e "$tmp/upkeep.log" ] || fail "no upkeep of its own once the running one made room: $(cat "$tmp/upkeep.log")"
grep -q 'GiB free once the running upkeep ended' "$tmp/out" || fail "said: $(cat "$tmp/out")"

# 3d. The lock is held past the wait (MACOS_CI_UPKEEP_WAIT_SEC) and the disk stays short: upkeep.sh itself (the real
#     one, on a home of the test's) waits what is left and skips; the job stops, saying so.
mkdir -p "$tmp/home" "$tmp/t" "$tmp/s"
hold
rm -f "$tmp/upkeep.log"; echo $((3 * gib)) > "$tmp/free"
set +e
HOME="$tmp/home" TMPDIR="$tmp/t" UPKEEP_TMP_ROOT="$tmp/t" UPKEEP_SIM_VAR_TMP="$tmp/s" UPKEEP_SKIP_SIMCTL=1 \
  RUNNER_NAME=mini1-9 MACOS_CI_UPKEEP_WAIT_SEC=1 MACOS_CI_FREE_KB="$tmp/free" \
  MACOS_CI_UPKEEP="sh $repo/.github/actions/setup-mac/upkeep.sh" sh "$floor" /checkout > "$tmp/out" 2>&1
rc=$?
set -e
let_go
[ "$rc" = 1 ] || fail "lock held past the wait with 3 GiB must fail (rc $rc): $(cat "$tmp/out")"
grep -q '^upkeep: skipped (' "$tmp/out" || fail "upkeep.sh skipped behind the held lock: $(cat "$tmp/out")"
! grep -q 'disk after upkeep' "$tmp/out" || fail "upkeep must not run while another holds its lock"
grep -q '^::error title=Runner disk low::runner disk low on mini1-9: 3.0 GiB' "$tmp/out" || fail "error line: $(cat "$tmp/out")"

# 4. The floor is MACOS_CI_MIN_FREE_GIB's.
rm -f "$tmp/upkeep.log"; echo $((12 * gib)) > "$tmp/free"
MACOS_CI_MIN_FREE_GIB=20 MACOS_CI_FREE_KB="$tmp/free" MACOS_CI_UPKEEP="$upkeep" sh "$floor" /checkout > "$tmp/out" 2>&1 && fail "12 GiB under a 20 GiB floor must fail"
grep -q '12.0 GiB free < 20 GiB' "$tmp/out" || fail "floor 20 said: $(cat "$tmp/out")"

# 5. disk-mark: a line at start (its reading kept in the action's state), one at end with what changed since.
mark="$repo/.github/actions/disk-mark/mark.mjs"
: > "$tmp/state"
( cd "$tmp" && RUNNER_NAME=mini1-9 GITHUB_STATE="$tmp/state" node "$mark" ) > "$tmp/out"
grep -Eq '^disk at start on mini1-9: [0-9]+\.[0-9] GiB free of [0-9]+\.[0-9] GiB$' "$tmp/out" || fail "start line: $(cat "$tmp/out")"
grep -Eq '^free_kb=[0-9]+$' "$tmp/state" || fail "start reading kept: $(cat "$tmp/state")"
start=$(sed -n 's/^free_kb=//p' "$tmp/state")
( cd "$tmp" && RUNNER_NAME=mini1-9 STATE_free_kb=$((start + 5 * gib)) node "$mark" ) > "$tmp/out"
grep -Eq '^disk at end on mini1-9: .* \(-(4\.|5\.)[0-9] GiB since the start\)$' "$tmp/out" || fail "end line: $(cat "$tmp/out")"
( cd "$tmp" && PATH=/nonexistent STATE_free_kb=1 "$(command -v node)" "$mark" ) > "$tmp/out" || fail "disk-mark never fails the job"
grep -q '^disk-mark: no reading' "$tmp/out" || fail "no df said: $(cat "$tmp/out")"
: > "$tmp/state"
( cd "$tmp" && PATH=/nonexistent GITHUB_STATE="$tmp/state" "$(command -v node)" "$mark" ) > /dev/null || fail "disk-mark main never fails"
grep -qx 'free_kb=' "$tmp/state" || fail "a main with no reading still leaves the post its state: $(cat "$tmp/state")"

echo "setup-mac disk floor test ok"
