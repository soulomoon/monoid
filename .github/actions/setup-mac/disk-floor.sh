#!/bin/sh
# A self-hosted Mac's job stops here, in its setting up, when the disk has less than MACOS_CI_MIN_FREE_GIB (10) GiB
# free even after upkeep: said once, with the runner's name and the numbers, instead of the job's build or link
# failing later on ENOSPC. A failure here is the job's setting up (`Run ./.github/actions/setup-mac`,
# scripts/gate-rerun-check.mjs's INFRA_STEP), so its pull request's rerun is let through once the disk has room.
# On 2026-12-10 Mini1's five runners filled the last of 228 GiB and main's Mac jobs failed in their links and
# archivers (`ld: write() failed, errno=28`), the reruns refused as the change's own.
#
# A push starts several Mac jobs at once, and only one of them runs upkeep.sh (its lock); the others must not judge
# the disk while it is still freeing room. So:
#   - setup-mac's own upkeep ran whole just now (DISK_FLOOR_UPKEEP_RAN=1): judge at once, no second run;
#   - else wait for the running upkeep to let its lock go, read again, and only if still short run upkeep forced
#     (waiting for the lock too), then judge.
# All the waiting shares MACOS_CI_UPKEEP_WAIT_SEC (60) seconds: setup-mac's jobs have 3-5 minutes, and a forced
# upkeep took 5 s with 54 GiB free on Mini1 (its low-disk `du` breakdown runs after the lock is let go, upkeep.sh).
#   disk-floor.sh [checkout]
# (tests: MACOS_CI_FREE_KB, a file of readings one a line, the last one kept, stands in for df; MACOS_CI_UPKEEP for
# upkeep.sh; UPKEEP_LOCK_FILE for its lock)
set -u
checkout=${1:-.}
min_gib=${MACOS_CI_MIN_FREE_GIB:-10}
budget=${MACOS_CI_UPKEEP_WAIT_SEC:-60}
lock=${UPKEEP_LOCK_FILE:-$HOME/stillfail-ci/.upkeep.lock}
runner=${RUNNER_NAME:-this runner}
free_kb() {
  if [ -n "${MACOS_CI_FREE_KB:-}" ]; then
    first=$(head -n 1 "$MACOS_CI_FREE_KB")
    rest=$(tail -n +2 "$MACOS_CI_FREE_KB")
    [ -z "$rest" ] || printf '%s\n' "$rest" > "$MACOS_CI_FREE_KB"
    echo "$first"
    return
  fi
  vol=/System/Volumes/Data
  [ -d "$vol" ] || vol=/
  df -Pk "$vol" | awk 'NR==2 {print $4}'
}
gib() { awk -v k="$1" 'BEGIN {printf "%.1f", k / 1048576}'; }
# Waits up to $1 s for upkeep.sh's lock (taken and let go at once); 75 when still held.
wait_lock() {
  [ -e "$lock" ] || return 0
  if command -v lockf >/dev/null 2>&1; then
    lockf -s -k -t "$1" "$lock" true
  elif command -v flock >/dev/null 2>&1; then
    flock -w "$1" -E 75 "$lock" true
  fi
}
min_kb=$((min_gib * 1048576))
deadline=$(( $(date +%s) + budget ))
left() { l=$((deadline - $(date +%s))); [ "$l" -gt 0 ] && echo "$l" || echo 0; }
free=$(free_kb)
[ "${free:-0}" -ge "$min_kb" ] && exit 0
if [ "${DISK_FLOOR_UPKEEP_RAN:-0}" != 1 ]; then
  echo "disk-floor: $(gib "${free:-0}") GiB free < ${min_gib} GiB on $runner: waiting for upkeep (at most ${budget} s)"
  wait_lock "$(left)"
  free=$(free_kb)
  [ "${free:-0}" -ge "$min_kb" ] && { echo "disk-floor: $(gib "$free") GiB free once the running upkeep ended"; exit 0; }
  UPKEEP_FORCE=1 UPKEEP_WAIT_SEC=$(left) ${MACOS_CI_UPKEEP:-sh "$checkout/.github/actions/setup-mac/upkeep.sh"} "$checkout" || true
  free=$(free_kb)
  [ "${free:-0}" -ge "$min_kb" ] && exit 0
fi
echo "::error title=Runner disk low::runner disk low on $runner: $(gib "${free:-0}") GiB free < ${min_gib} GiB after upkeep. The job stops before it builds; its rerun goes through once the machine has room (on main, vars.MINI1 = 'off' moves check-mac, station-host-macos* and desktop-build to macos-26)."
exit 1
