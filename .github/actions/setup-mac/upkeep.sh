#!/bin/sh
# Disk cleanup for persistent self-hosted runners on macos-ci (Mini1).
# Removes stale Pion CAS entries (via pionc's own lock/pin-aware prune), native cache versions over budget, old runner
# logs, timed-out temp directories (including /tmp/sft-*), old Xcode/Homebrew caches, and Shutdown iOS Simulator
# wallpaper caches. Shared versioned toolchains/checkouts/Hermes frameworks are not deleted from job-start upkeep so
# concurrent runners sharing HOME can never lose a read-only dependency mid-job.
# setup-mac runs it once an hour, or at most every 10 minutes below 25 GiB free.
# Mini1 ran out of space in a burst of merges (ENOSPC, 44253499545 and 44252522547, 2026-11-18).
#   upkeep.sh [checkout]      (default: the current directory; its scripts/native.ts trims the native cache)
set -u
checkout=${1:-.}

# Single-flight non-blocking kernel file lock (`lockf` on Darwin, `flock` on Linux):
# concurrent Mini1 runners starting on the same push skip immediately rather than running duplicate prunes
# simultaneously (the `du` breakdown runs after the lock, one per 30 minutes by its stamp). The kernel releases the lock
# automatically if the holder exits or is SIGKILLed, and never steals a live holder's lock regardless of age.
# UPKEEP_WAIT_SEC=<n> (disk-floor.sh's) waits up to n seconds for a running upkeep instead of skipping at once.
upkeep_dir="$HOME/stillfail-ci"
mkdir -p "$upkeep_dir" 2>/dev/null || true
if [ "${UPKEEP_LOCKED:-0}" != 1 ]; then
  upkeep_lock="${UPKEEP_LOCK_FILE:-$upkeep_dir/.upkeep.lock}"
  mkdir -p "$(dirname "$upkeep_lock")" 2>/dev/null || true
  if command -v lockf >/dev/null 2>&1; then
    UPKEEP_LOCKED=1 UPKEEP_DIAG_AFTER=1 lockf -s -k -t "${UPKEEP_WAIT_SEC:-0}" "$upkeep_lock" sh "$0" "$@"
    rc=$?
  elif command -v flock >/dev/null 2>&1; then
    if [ "${UPKEEP_WAIT_SEC:-0}" -gt 0 ]; then wait_flag="-w $UPKEEP_WAIT_SEC"; else wait_flag=-n; fi
    # shellcheck disable=SC2086
    UPKEEP_LOCKED=1 UPKEEP_DIAG_AFTER=1 flock $wait_flag -E 75 "$upkeep_lock" sh "$0" "$@"
    rc=$?
  else
    UPKEEP_LOCKED=1 sh "$0" "$@"
    rc=$?
  fi
  if [ "$rc" -eq 76 ]; then
    UPKEEP_LOCKED=1 UPKEEP_DIAG_ONLY=1 sh "$0" "$@"
    exit $?
  fi
  if [ "$rc" -eq 75 ]; then
    if [ "${UPKEEP_WAIT_SEC:-0}" -gt 0 ]; then echo "upkeep: skipped (still running after ${UPKEEP_WAIT_SEC} s)"; else echo "upkeep: skipped (already running)"; fi
    exit 0
  fi
  exit "$rc"
fi

sys_tmp=${UPKEEP_TMP_ROOT:-/tmp}
tmp_primary=${TMPDIR:-/tmp}
# The low-disk breakdown: sizes of CI's own paths, once below 25 GiB free (at most every 30 minutes).
upkeep_diag() {
  free_kb=${UPKEEP_FREE_KB:-$(df -Pk / | awk 'NR==2 {print $4}')}
  diag_stamp="${UPKEEP_DIAG_STAMP:-$upkeep_dir/.upkeep-diag}"
  if [ "${UPKEEP_FORCE_DIAG:-0}" = 1 ] || { [ "${free_kb:-0}" -lt 26214400 ] && [ -z "$(find "$diag_stamp" -mmin -30 2>/dev/null)" ]; }; then
    touch "$diag_stamp" 2>/dev/null || true
    summary=""
    for d in \
      "$HOME/stillfail-ci" \
      "$HOME/Library/Caches/stillfail-native" \
      "$HOME/Library/Caches/stillfail-build" \
      "$HOME/.cache/pion" \
      "$HOME/.cache/pion-station-toolchain" \
      "$HOME/.cache/pion-ui-toolchain" \
      "$HOME/.cache/pion-ui-toolchain-mac" \
      "$HOME/.cargo" \
      "$HOME/.gradle" \
      "$HOME/Library/Developer/CoreSimulator" \
      "$HOME/Library/Developer/Xcode" \
      "$HOME/Library/pnpm" \
      "$HOME"/actions-runner*; do
      [ -d "$d" ] || continue
      mb=$(du -sm "$d" 2>/dev/null | awk '{print $1}')
      [ -n "$mb" ] && summary="${summary} ${d#"$HOME"/}=${mb}MB"
    done
    if [ -d "$tmp_primary" ]; then
      mb=$(du -sm "$tmp_primary" 2>/dev/null | awk '{print $1}')
      [ -n "$mb" ] && summary="${summary} TMPDIR=${mb}MB"
    fi
    if [ "${tmp_primary%/}" != "${sys_tmp%/}" ] && [ -d "$sys_tmp" ]; then
      mb=$(du -Hsm "$sys_tmp" 2>/dev/null | awk '{print $1}')
      [ -n "$mb" ] && summary="${summary} sys_tmp=${mb}MB"
    fi
    if [ -n "$summary" ]; then echo "upkeep low-disk breakdown:${summary}"; fi
    sub_summary=""
    for d in "$HOME/stillfail-ci"/* "$HOME/.cache/pion"/* "$HOME/Library/Caches"/*; do
      [ -d "$d" ] || continue
      case "$d" in
        "$HOME/Library/Caches/stillfail-native"|"$HOME/Library/Caches/stillfail-build") continue ;;
      esac
      mb=$(du -sm "$d" 2>/dev/null | awk '{print $1}')
      [ -n "$mb" ] && [ "$mb" -ge 100 ] && sub_summary="${sub_summary} ${d#"$HOME"/}=${mb}MB"
    done
    if [ -n "$sub_summary" ]; then echo "upkeep low-disk subdirs:${sub_summary}"; fi
    tmp_min_mb=${UPKEEP_TMP_DIAG_MIN_MB:-100}
    tmp_summary=""
    tmp_groups=""
    for pair in "TMPDIR:$tmp_primary" "sys_tmp:$sys_tmp"; do
      label=${pair%%:*}
      root=${pair#*:}
      [ "$label" = "sys_tmp" ] && [ "${tmp_primary%/}" = "${sys_tmp%/}" ] && continue
      [ -d "$root" ] || continue
      has_entry=$(find -H "$root" -mindepth 1 -maxdepth 1 2>/dev/null | head -n 1)
      [ -n "$has_entry" ] || continue
      scan=$(find -H "$root" -mindepth 1 -maxdepth 1 -print0 2>/dev/null \
        | xargs -0 du -sm 2>/dev/null \
        | awk -v lbl="$label" -v min="$tmp_min_mb" '
            function norm_group(name,   g, head, sep) {
              g = name
              while (match(g, /[-_.]([0-9a-fA-F]*[0-9][0-9a-fA-F]*|[0-9A-F][0-9A-F][0-9A-F][0-9A-F]+)$/)) {
                head = substr(g, 1, RSTART - 1)
                sep = substr(g, RSTART, 1)
                if (length(head) < 2) break
                g = head sep
                if (match(head, /[-_.]([0-9a-fA-F]*[0-9][0-9a-fA-F]*|[0-9A-F][0-9A-F][0-9A-F][0-9A-F]+)$/)) {
                  g = head
                } else {
                  break
                }
              }
              if (g !~ /[-_.]$/ && match(g, /[-_.][^-_.]+$/)) {
                head = substr(g, 1, RSTART - 1)
                sep = substr(g, RSTART, 1)
                if (length(head) >= 2) g = head sep
              }
              return g
            }
            {
              mb = $1 + 0
              sub(/^[0-9]+[[:space:]]+/, "")
              sub(/\/+$/, "")
              n = split($0, parts, "/")
              name = parts[n]
              gsub(/[[:space:]]+/, "_", name)
              if (mb >= min + 0) {
                printf "T\t%d\t%s/%s\n", mb, lbl, name
              }
              grp = norm_group(name)
              gsum[grp] += mb
              gcnt[grp] += 1
            }
            END {
              for (grp in gsum) {
                if (gcnt[grp] >= 2 && gsum[grp] >= min + 0) {
                  printf "G\t%d\t%s/%s*\t%d\n", gsum[grp], lbl, grp, gcnt[grp]
                }
              }
            }')
      top=$(printf '%s\n' "$scan" | awk -F '\t' '$1 == "T" { print $2 "\t" $3 }' \
        | sort -rn | head -n 10 \
        | awk -F '\t' '{ printf " %s=%sMB", $2, $1 }')
      grp=$(printf '%s\n' "$scan" | awk -F '\t' '$1 == "G" { print $2 "\t" $3 "\t" $4 }' \
        | sort -rn | head -n 10 \
        | awk -F '\t' '{ printf " %s=%sMB(n=%s)", $2, $1, $3 }')
      tmp_summary="${tmp_summary}${top}"
      tmp_groups="${tmp_groups}${grp}"
    done
    if [ -n "$tmp_summary" ]; then echo "upkeep low-disk tmp:${tmp_summary}"; fi
    # Diagnostic-only prefix grouping (verify non-test creators before adding any prefix to cleanup rules).
    if [ -n "$tmp_groups" ]; then echo "upkeep low-disk tmp-groups:${tmp_groups}"; fi
    sccache_bin="${UPKEEP_SCCACHE:-/opt/homebrew/bin/sccache}"
    sccache_running="${UPKEEP_SCCACHE_RUNNING:-}"
    if [ -z "$sccache_running" ]; then
      if pgrep -x sccache >/dev/null 2>&1; then sccache_running=1; else sccache_running=0; fi
    fi
    if [ -x "$sccache_bin" ] && [ "$sccache_running" = 1 ]; then
      sc_max=$(SCCACHE_DIR="$upkeep_dir/sccache" "$sccache_bin" --show-stats 2>/dev/null | awk '/Max cache size/ {print $4, $5; exit}' || true)
      [ -n "$sc_max" ] && echo "upkeep low-disk sccache: max=${sc_max}"
    fi
  fi
}
if [ "${UPKEEP_DIAG_ONLY:-0}" = 1 ]; then
  upkeep_diag
  exit 0
fi

# Re-check the 10m (below 25 GiB) / 60m cadence inside the lock before touching the stamp so
# two starters that both saw an expired stamp outside the lock never run duplicate prunes back-to-back.
upkeep_stamp="${UPKEEP_STAMP:-$upkeep_dir/.upkeep}"
if [ "${UPKEEP_FORCE:-0}" != 1 ]; then
  pre_free_kb=${UPKEEP_FREE_KB:-$(df -Pk / | awk 'NR==2 {print $4}')}
  cadence_min=60
  [ "${pre_free_kb:-0}" -lt 26214400 ] && cadence_min=10
  if [ -n "$(find "$upkeep_stamp" -mmin "-$cadence_min" 2>/dev/null)" ]; then
    echo "upkeep: skipped (ran within ${cadence_min}m)"
    exit 0
  fi
fi
touch "$upkeep_stamp" 2>/dev/null || true

echo "disk before upkeep: $(df -h / | awk 'NR==2 {print $4 " free of " $2}')"

# Old Cargo targets (target-*, check-*, linux-*): no job reads them now.
find "$HOME/stillfail-ci" -mindepth 1 -maxdepth 1 -type d \( -name 'target*' -o -name 'check-*' -o -name 'linux*' \) -mmin +240 -exec rm -rf {} + 2>/dev/null || true

# The station's reader's compiled MoonBit units, from before it was Pion's alone: gone.
rm -rf "$HOME/stillfail-ci/reader-mbc-store" "$HOME/stillfail-ci/reader-mbc-prepped" 2>/dev/null || true

# The native cache (scripts/native.ts). Delete the .tmp-<pid>-* directories of processes that are gone, after 30
# minutes. Then trim the versions over STILLFAIL_NATIVE_CACHE_MAX_BYTES (native.ts trim: only versions unused for 15
# minutes or more).
find "$HOME/Library/Caches/stillfail-native" -mindepth 2 -maxdepth 2 -type d -name '.tmp-*' -mmin +30 2>/dev/null |
  while IFS= read -r tmp; do
    pid=$(basename "$tmp" | sed -n 's/^\.tmp-\([0-9][0-9]*\)-.*/\1/p')
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then continue; fi
    rm -rf "$tmp" 2>/dev/null || true
  done
if [ -f "$checkout/scripts/native.ts" ]; then
  node="$(sh "$checkout/scripts/node-here.sh" 2>/dev/null)/node"
  if [ -x "$node" ]; then
    STILLFAIL_NATIVE_CACHE_MAX_BYTES=${STILLFAIL_NATIVE_CACHE_MAX_BYTES:-2147483648} "$node" "$checkout/scripts/native.ts" trim || true
  fi
fi

# Pion cache (~/.cache/pion/{cas,git}): delegate exclusively to pionc's own lock- and pin-aware `cache prune`
# with PION_CACHE_DIR unset so pionc prunes BOTH cas/ (incl. ssa_tmp) and the sibling git/ (incl. git/trash)
# under their `.gc.lock` protocol; never directly unlink files under cas/ or git/.
if [ -d "$HOME/.cache/pion" ]; then
  pionc_bin=""
  if [ -n "${UPKEEP_PIONC:-}" ] && [ -x "${UPKEEP_PIONC}" ]; then
    pionc_bin="$UPKEEP_PIONC"
  else
    host_lock="$checkout/pion/station-host/pion.lock"
    host_pin=""
    if [ -f "$host_lock" ]; then
      host_pin=$(awk '
        /^\[\[package\]\]$/ { in_net = 0; next }
        /^name = "net"$/ { in_net = 1; next }
        in_net && /^rev = "[^"]*"$/ { r = substr($0, 8); sub(/"$/, "", r); print r; exit }
      ' "$host_lock" 2>/dev/null || true)
    fi
    station_pin=""
    [ -f "$checkout/pion/station/TOOLCHAIN" ] && station_pin=$(tr -d ' \t\r\n' < "$checkout/pion/station/TOOLCHAIN" 2>/dev/null || true)
    app_pin=""
    [ -f "$checkout/pion/app/TOOLCHAIN" ] && app_pin=$(tr -d ' \t\r\n' < "$checkout/pion/app/TOOLCHAIN" 2>/dev/null || true)
    for pin in "$host_pin" "$station_pin" "$app_pin"; do
      [ -n "$pin" ] || continue
      for tc_root in "$HOME/.cache/pion-station-toolchain" "$HOME/.cache/pion-ui-toolchain-mac" "$HOME/.cache/pion-ui-toolchain"; do
        if [ -x "$tc_root/$pin/bin/pionc" ]; then
          pionc_bin="$tc_root/$pin/bin/pionc"
          break 2
        fi
      done
    done
    if [ -z "$pionc_bin" ]; then
      pionc_bin=$(ls -t "$HOME"/.cache/pion-station-toolchain/*/bin/pionc \
                        "$HOME"/.cache/pion-ui-toolchain-mac/*/bin/pionc \
                        "$HOME"/.cache/pion-ui-toolchain/*/bin/pionc 2>/dev/null | head -n 1 || true)
    fi
  fi
  if [ -n "$pionc_bin" ] && [ -x "$pionc_bin" ]; then
    env -u PION_CACHE_DIR \
      PION_CACHE_MAX_MB="${UPKEEP_PION_CACHE_MAX_MB:-1280}" \
      PION_GIT_CACHE_MAX_MB="${UPKEEP_PION_GIT_CACHE_MAX_MB:-512}" \
      "$pionc_bin" cache prune >/dev/null 2>&1 || true
  fi
fi

# Abandoned `mktemp -d "$cache.XXXXXX"` staging dirs from interrupted hermes_apple downloads (> 4 h old).
# Completed version dirs (hermes-apple-<ver>, hermesc-<ver>, station-ts) are left intact so concurrent jobs never see
# a missing or half-deleted framework.
build_cache="$HOME/Library/Caches/stillfail-build"
if [ -d "$build_cache" ]; then
  find "$build_cache" -mindepth 1 -maxdepth 1 -type d -name 'hermes-apple-*.*.*.??????' -mmin +240 2>/dev/null |
    while IFS= read -r stale_tmp; do
      [ -z "$(find "$stale_tmp" -mmin -60 -print 2>/dev/null | head -n 1)" ] || continue
      rm -rf "$stale_tmp" 2>/dev/null || true
    done
fi

# Delete Xcode builds, Homebrew downloads and simulator logs untouched for a day. Delete a directory only when nothing
# in it changed in the last hour: a build keeps its directory's mtime while files under it change.
for top in "$HOME/Library/Developer/Xcode/DerivedData" "$HOME/Library/Caches/Homebrew/downloads" "$HOME/Library/Logs/CoreSimulator"; do
  [ -d "$top" ] || continue
  find "$top" -mindepth 1 -maxdepth 1 -mtime +1 2>/dev/null |
    while IFS= read -r old; do
      [ -z "$(find "$old" -mmin -60 -print 2>/dev/null | head -n 1)" ] || continue
      rm -rf "$old" 2>/dev/null || true
    done
done

# Delete closed Worker_*.log files after 1 day and older runner diagnostic logs after 3 days.
for diag in "$HOME"/actions-runner*/_diag; do
  [ -d "$diag" ] || continue
  find "$diag" -maxdepth 1 -type f -name 'Worker_*.log' -mtime +1 -delete 2>/dev/null || true
  find "$diag" -maxdepth 2 -type f -mtime +3 -delete 2>/dev/null || true
done

# Delete temp directories left behind by CI tests or timed-out jobs.
# station/test/setup-env.mjs creates /tmp/sft-* directly (ignoring macOS $TMPDIR), and /tmp on Darwin is a symlink
# to private/tmp, so use `find -H` to follow only the command-line root symlink.
# Short-lived unit/integration/E2E test dirs are reclaimed after 30 m (with a 15 m inner-activity guard) so bursts
# of merges cannot accumulate gigabytes before cleanup; longer release/deploy/side dirs keep the 240 m / 60 m guard.
# Live station runtime dirs (sf-adb-*, sf-ssh-*, sf-file-*, stillfail-terminals, stillfail-zips, stillfail-device-chrome)
# are intentionally excluded.
rm_err_count=0
upkeep_rm_stale() {
  stale_dir=$1
  # Restore owner rwx on read-only/unsearchable test subdirs (0555/0000) top-down without following symlinks.
  find "$stale_dir" -type d ! -perm -0700 -exec chmod u+rwx {} \; 2>/dev/null || true
  rm_err=$(rm -rf "$stale_dir" 2>&1) || {
    if [ "$rm_err_count" -lt 5 ]; then
      rm_err_count=$((rm_err_count + 1))
      first_line=$(printf '%s\n' "$rm_err" | head -n 1)
      echo "upkeep rm failed ($stale_dir): $first_line"
    fi
  }
}
for tmp_root in "$tmp_primary" "$sys_tmp"; do
  [ -d "$tmp_root" ] || continue
  find -H "$tmp_root" -mindepth 1 -maxdepth 1 \( \
    -name 'sft-*' -o \
    -name 'sf-ci-*' -o \
    -name 'sf-empty-db-*' -o \
    -name 'sf-agy-*' -o \
    -name 'sf-hub-rig-*' -o \
    -name 'sf-afb-*' -o \
    -name 'sf-xmesh-*' -o \
    -name 'sf-prewarm-*' -o \
    -name 'fb66-warm-*' -o \
    -name 'pion-dirsync-*' -o \
    -name 'vault_boxed_e2e_*' -o \
    -name 'station-host-build-*' -o \
    -name 'host-upkeep-*' -o \
    -name 'host_connects_int_*' -o \
    -name 'host_connects_interop_*' -o \
    -name 'host-connects-w7b-*' -o \
    -name 'host_sessions_*' -o \
    -name 'host-sessions-*' -o \
    -name 'host_mesh_*' -o \
    -name 'launcher-test-*' -o \
    -name 'pion-comma-e2e-*' -o \
    -name 'stillfail-cold-start-web-*' -o \
    -name 'mbui-core-smoke.*' -o \
    -name 'mbui-chat-open.*' -o \
    -name 'mbui-ws-switch.*' -o \
    -name 'mbui-new-chat.*' -o \
    -name 'mbui-mermaid-smoke.*' -o \
    -name 'mbui-core-listen.*' -o \
    -name 'mbui-core-exit.*' -o \
    -name 'mbui-key.*' -o \
    -name 'test-setup-mac-upkeep.*' \
  \) -mmin +30 2>/dev/null |
    while IFS= read -r stale; do
      [ -n "$stale" ] || continue
      if [ -n "$(find "$stale" -mmin -15 2>/dev/null)" ]; then continue; fi
      upkeep_rm_stale "$stale"
    done
  find -H "$tmp_root" -mindepth 1 -maxdepth 1 \( \
    -name 'sf-dmg.*' -o \
    -name 'selfhost-side-*' -o \
    -name 'release-delta-old-*' -o \
    -name 'stillfail-native-*' -o \
    -name 'stillfail-prebuild-*' -o \
    -name 'stillfail-store-sync-*' -o \
    -name 'stillfail-ui.*' -o \
    -name 'stillfail-deploy.*' -o \
    -name 'stillfail-release.*' -o \
    -name 'download-artifact.*' \
  \) -mmin +240 2>/dev/null |
    while IFS= read -r stale; do
      [ -n "$stale" ] || continue
      if [ -n "$(find "$stale" -mmin -60 2>/dev/null)" ]; then continue; fi
      upkeep_rm_stale "$stale"
    done
  [ "${tmp_primary%/}" = "${sys_tmp%/}" ] && break
done

# Delete CoreSimulator temp directories whose simulator UUID no longer exists.
devs="$HOME/Library/Developer/CoreSimulator/Devices"
for simtmp in "${UPKEEP_SIM_VAR_TMP:-/private/var/tmp}"/com.apple.CoreSimulator.SimDevice.*; do
  [ -d "$simtmp" ] || continue
  [ -n "$(find "$simtmp" -maxdepth 0 -mmin +240 2>/dev/null)" ] || continue
  uuid=${simtmp##*.SimDevice.}
  if [ ! -d "$devs/$uuid" ]; then
    rm -rf "$simtmp" 2>/dev/null || true
  fi
done

# Delete unavailable simulator devices and PosterBoard wallpaper caches on Shutdown devices (state == 1).
# Skip without waiting if an iOS test holds ~/.mbui-ios-sim.lock.
lock=${MBUI_IOS_LOCK:-$HOME/.mbui-ios-sim.lock}
if [ "${UPKEEP_SKIP_SIMCTL:-0}" != 1 ] && mkdir "$lock" 2>/dev/null; then
  (
    trap 'rm -rf "$lock" 2>/dev/null || true' EXIT INT TERM
    printf 'setup-mac upkeep\npid %s\n' "$$" > "$lock/owner" 2>/dev/null || true
    xcrun simctl delete unavailable >/dev/null 2>&1 || true
    for dev in "$devs"/*; do
      [ -f "$dev/device.plist" ] || continue
      state=$(plutil -extract state raw -o - "$dev/device.plist" 2>/dev/null || true)
      [ "$state" = 1 ] || continue
      rm -rf "$dev/data/Library/Application Support/PRBPosterExtensionDataStore" \
             "$dev/data/Library/Application Support/com.apple.PosterKit/trash" 2>/dev/null || true
    done
  )
fi

echo "disk after upkeep: $(df -h / | awk 'NR==2 {print $4 " free of " $2}')"
# The low-disk breakdown runs after the lock is let go (its `du` scans take minutes on a full disk, and disk-floor.sh
# waits on the lock): the locked run ends 76 and the wrapper runs it alone.
if [ "${UPKEEP_DIAG_AFTER:-0}" = 1 ]; then exit 76; fi
upkeep_diag
