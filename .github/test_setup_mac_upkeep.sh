#!/bin/sh
# Deterministic tests for .github/actions/setup-mac/upkeep.sh.
set -eu

repo=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
upkeep="$repo/.github/actions/setup-mac/upkeep.sh"
tmp=$(mktemp -d "${TMPDIR:-/tmp}/test-setup-mac-upkeep.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

fake_home="$tmp/home"
fake_checkout="$tmp/checkout"
fake_tmpdir="$tmp/tmpdir"
fake_systmp_real="$tmp/private-tmp"
fake_systmp_link="$tmp/tmp-link"
fake_simtmp="$tmp/simtmp"
mkdir -p "$fake_home" "$fake_checkout" "$fake_tmpdir" "$fake_systmp_real" "$fake_simtmp"
ln -s "$fake_systmp_real" "$fake_systmp_link"

# 1. Pion cache (~/.cache/pion/{cas,git}): upkeep delegates exclusively to `pionc cache prune`
#    with PION_CACHE_DIR unset (so pionc prunes both cas/ and sibling git/) and never unlinks lock files or objects directly.
mkdir -p "$fake_home/.cache/pion/cas/obj" "$fake_home/.cache/pion/cas/pins" \
         "$fake_home/.cache/pion/cas/ssa_tmp" "$fake_home/.cache/pion/cas/ws_stage" \
         "$fake_home/.cache/pion/git/trash"
: > "$fake_home/.cache/pion/cas/index.tsv.lock"
: > "$fake_home/.cache/pion/cas/obj/pinned.o"
: > "$fake_home/.cache/pion/cas/ssa_tmp/.gc.lock"
: > "$fake_home/.cache/pion/cas/ws_stage/.gc.lock"
: > "$fake_home/.cache/pion/git/trash/.gc.lock"
touch -t 202001010000 \
  "$fake_home/.cache/pion/cas/index.tsv.lock" \
  "$fake_home/.cache/pion/cas/obj/pinned.o" \
  "$fake_home/.cache/pion/cas/ssa_tmp/.gc.lock" \
  "$fake_home/.cache/pion/cas/ws_stage/.gc.lock" \
  "$fake_home/.cache/pion/git/trash/.gc.lock"
prune_log="$tmp/pionc-prune.log"
fake_pionc="$tmp/fake-pionc"
cat > "$fake_pionc" <<EOF
#!/bin/sh
printf '%s|%s|%s|%s\n' "\${PION_CACHE_DIR-<unset>}" "\${PION_CACHE_MAX_MB:-}" "\${PION_GIT_CACHE_MAX_MB:-}" "\$*" >> "$prune_log"
EOF
chmod +x "$fake_pionc"

# 2. Shared versioned toolchains, git checkouts/sparse, and completed Hermes frameworks are untouched by job-start upkeep
#    even when old (and even if TMPDIR is unwritable), preventing cross-runner TOCTOU deletion.
sha_old="3333333333333333333333333333333333333333"
rev_old="cccccccccccccccccccccccccccccccccccccccc"
mkdir -p "$fake_home/.cache/pion-station-toolchain/$sha_old" \
         "$fake_home/.cache/pion/git/checkouts/$rev_old" \
         "$fake_home/.cache/pion/git/sparse/$rev_old" \
         "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4/destroot/include/hermes" \
         "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4/destroot/Library/Frameworks/macosx/hermes.framework/Versions/A" \
         "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4.ab12cd" \
         "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4.ef3456" \
         "$fake_home/Library/Caches/stillfail-build/station-ts/node"
: > "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4/destroot/include/hermes/hermes.h"
ln -s A "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4/destroot/Library/Frameworks/macosx/hermes.framework/Versions/Current"
: > "$fake_home/Library/Caches/stillfail-build/station-ts/node/old.bin"
touch -h -t 202001010000 "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4/destroot/Library/Frameworks/macosx/hermes.framework/Versions/Current"
touch -t 202001010000 \
  "$fake_home/.cache/pion-station-toolchain/$sha_old" \
  "$fake_home/.cache/pion/git/checkouts/$rev_old" \
  "$fake_home/.cache/pion/git/sparse/$rev_old" \
  "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4/destroot/include/hermes/hermes.h" \
  "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4" \
  "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4.ab12cd" \
  "$fake_home/Library/Caches/stillfail-build/station-ts/node/old.bin"

# 3. Timed-out /tmp/sft-* behind a Darwin-style symlink root (UPKEEP_TMP_ROOT -> private-tmp) and $TMPDIR temp dirs.
#    Live station runtime dirs (sf-adb-*, sf-ssh-*, stillfail-terminals) and any dir with recent inner activity (< 60m)
#    must NEVER be deleted even when their top-level mtime is old.
mkdir -p "$fake_systmp_real/sft-old" "$fake_systmp_real/sft-fresh" \
         "$fake_tmpdir/selfhost-side-old" "$fake_tmpdir/selfhost-side-fresh" \
         "$fake_tmpdir/sf-empty-db-old" "$fake_tmpdir/sf-empty-db-fresh" \
         "$fake_tmpdir/sf-dmg.old123" "$fake_tmpdir/sf-dmg.fresh1" \
         "$fake_tmpdir/station-host-build-darwin-arm64.old" "$fake_tmpdir/station-host-build-darwin-arm64.fresh" \
         "$fake_tmpdir/host-upkeep-old" "$fake_tmpdir/host-upkeep-fresh" \
         "$fake_tmpdir/host-upkeep-active/sub" \
         "$fake_tmpdir/launcher-test-old" "$fake_tmpdir/launcher-test-fresh" \
         "$fake_tmpdir/sf-adb-live" "$fake_tmpdir/sf-ssh-live" "$fake_tmpdir/stillfail-terminals/run"
: > "$fake_tmpdir/host-upkeep-active/sub/live.txt"
: > "$fake_tmpdir/sf-adb-live/s"
: > "$fake_tmpdir/sf-ssh-live/agent"
: > "$fake_tmpdir/stillfail-terminals/run/pty"
touch -t 202001010000 \
  "$fake_systmp_real/sft-old" \
  "$fake_tmpdir/selfhost-side-old" \
  "$fake_tmpdir/sf-empty-db-old" \
  "$fake_tmpdir/sf-dmg.old123" \
  "$fake_tmpdir/station-host-build-darwin-arm64.old" \
  "$fake_tmpdir/host-upkeep-old" \
  "$fake_tmpdir/host-upkeep-active" \
  "$fake_tmpdir/launcher-test-old" \
  "$fake_tmpdir/sf-adb-live/s" "$fake_tmpdir/sf-adb-live" \
  "$fake_tmpdir/sf-ssh-live/agent" "$fake_tmpdir/sf-ssh-live" \
  "$fake_tmpdir/stillfail-terminals/run/pty" "$fake_tmpdir/stillfail-terminals/run" "$fake_tmpdir/stillfail-terminals"

HOME="$fake_home" \
TMPDIR="$fake_tmpdir" \
PION_CACHE_DIR="$tmp/poisoned-pion-cache-dir" \
UPKEEP_TMP_ROOT="$fake_systmp_link" \
UPKEEP_SIM_VAR_TMP="$fake_simtmp" \
UPKEEP_SKIP_SIMCTL=1 \
UPKEEP_FORCE=1 \
UPKEEP_PIONC="$fake_pionc" \
  sh "$upkeep" "$fake_checkout" >/dev/null

[ -f "$fake_home/.cache/pion/cas/index.tsv.lock" ] || fail "upkeep must never delete Pion CAS index.tsv.lock"
[ -f "$fake_home/.cache/pion/cas/obj/pinned.o" ] || fail "upkeep must never directly delete Pion CAS objects"
[ -f "$fake_home/.cache/pion/cas/ssa_tmp/.gc.lock" ] || fail "upkeep must never delete ssa_tmp/.gc.lock"
[ -f "$fake_home/.cache/pion/cas/ws_stage/.gc.lock" ] || fail "upkeep must never delete ws_stage/.gc.lock"
[ -f "$fake_home/.cache/pion/git/trash/.gc.lock" ] || fail "upkeep must never delete git/trash/.gc.lock"
grep -qxF "<unset>|1280|512|cache prune" "$prune_log" || fail "upkeep must unset PION_CACHE_DIR and pass PION_CACHE_MAX_MB + PION_GIT_CACHE_MAX_MB to pionc cache prune"

[ -d "$fake_home/.cache/pion-station-toolchain/$sha_old" ] || fail "shared Pion toolchain dir must stay untouched during job-start upkeep"
[ -d "$fake_home/.cache/pion/git/checkouts/$rev_old" ] || fail "shared Pion git checkout dir must stay untouched during job-start upkeep"
[ -d "$fake_home/.cache/pion/git/sparse/$rev_old" ] || fail "shared Pion git sparse dir must stay untouched during job-start upkeep"

# 4. Lockfile-based pionc discovery: picks rev of `name = "net"` from pion/station-host/pion.lock over a newer non-target toolchain.
sha_lock="4444444444444444444444444444444444444444"
sha_newer="5555555555555555555555555555555555555555"
mkdir -p "$fake_checkout/pion/station-host" \
         "$fake_home/.cache/pion-station-toolchain/$sha_lock/bin" \
         "$fake_home/.cache/pion-station-toolchain/$sha_newer/bin"
cat > "$fake_checkout/pion/station-host/pion.lock" <<EOF
[[package]]
name = "net"
rev = "$sha_lock"
EOF
lock_log="$tmp/lock-pionc.log"
wrong_log="$tmp/wrong-pionc.log"
cat > "$fake_home/.cache/pion-station-toolchain/$sha_lock/bin/pionc" <<EOF
#!/bin/sh
printf 'lock:%s|%s|%s|%s\n' "\${PION_CACHE_DIR-<unset>}" "\${PION_CACHE_MAX_MB:-}" "\${PION_GIT_CACHE_MAX_MB:-}" "\$*" >> "$lock_log"
EOF
cat > "$fake_home/.cache/pion-station-toolchain/$sha_newer/bin/pionc" <<EOF
#!/bin/sh
printf 'wrong:%s|%s|%s|%s\n' "\${PION_CACHE_DIR-<unset>}" "\${PION_CACHE_MAX_MB:-}" "\${PION_GIT_CACHE_MAX_MB:-}" "\$*" >> "$wrong_log"
EOF
chmod +x "$fake_home/.cache/pion-station-toolchain/$sha_lock/bin/pionc" \
         "$fake_home/.cache/pion-station-toolchain/$sha_newer/bin/pionc"
touch -t 202001010000 "$fake_home/.cache/pion-station-toolchain/$sha_lock/bin/pionc"
HOME="$fake_home" \
TMPDIR="$fake_tmpdir" \
PION_CACHE_DIR="$tmp/poisoned-pion-cache-dir" \
UPKEEP_TMP_ROOT="$fake_systmp_link" \
UPKEEP_SIM_VAR_TMP="$fake_simtmp" \
UPKEEP_SKIP_SIMCTL=1 \
UPKEEP_FORCE=1 \
  sh "$upkeep" "$fake_checkout" >/dev/null
grep -qxF "lock:<unset>|1280|512|cache prune" "$lock_log" || fail "upkeep must discover pionc from pion/station-host/pion.lock with PION_CACHE_DIR unset"
[ ! -e "$wrong_log" ] || fail "upkeep fell back to newer non-target pionc instead of pion.lock rev"
[ -f "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4/destroot/include/hermes/hermes.h" ] || fail "completed Hermes framework must remain intact"
[ -f "$fake_home/Library/Caches/stillfail-build/station-ts/node/old.bin" ] || fail "station-ts build cache must remain intact"
[ ! -e "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4.ab12cd" ] || fail "old abandoned hermes-apple mktemp dir should be removed"
[ -d "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4.ef3456" ] || fail "fresh hermes-apple mktemp dir should be kept"

[ ! -e "$fake_systmp_real/sft-old" ] || fail "old sft-* behind symlinked /tmp root should be removed"
[ -e "$fake_systmp_real/sft-fresh" ] || fail "fresh sft-* should be kept"
[ ! -e "$fake_tmpdir/selfhost-side-old" ] || fail "old selfhost-side-* should be removed"
[ -e "$fake_tmpdir/selfhost-side-fresh" ] || fail "fresh selfhost-side-* should be kept"
[ ! -e "$fake_tmpdir/sf-empty-db-old" ] || fail "old sf-empty-db-* should be removed"
[ -e "$fake_tmpdir/sf-empty-db-fresh" ] || fail "fresh sf-empty-db-* should be kept"
[ ! -e "$fake_tmpdir/sf-dmg.old123" ] || fail "old sf-dmg.* should be removed"
[ -e "$fake_tmpdir/sf-dmg.fresh1" ] || fail "fresh sf-dmg.* should be kept"
[ ! -e "$fake_tmpdir/station-host-build-darwin-arm64.old" ] || fail "old station-host-build-* should be removed"
[ -e "$fake_tmpdir/station-host-build-darwin-arm64.fresh" ] || fail "fresh station-host-build-* should be kept"
[ ! -e "$fake_tmpdir/host-upkeep-old" ] || fail "old host-upkeep-* should be removed"
[ -e "$fake_tmpdir/host-upkeep-fresh" ] || fail "fresh host-upkeep-* should be kept"
[ -f "$fake_tmpdir/host-upkeep-active/sub/live.txt" ] || fail "dir with old top-level mtime but fresh inner file must be kept"
[ ! -e "$fake_tmpdir/launcher-test-old" ] || fail "old launcher-test-* should be removed"
[ -e "$fake_tmpdir/launcher-test-fresh" ] || fail "fresh launcher-test-* should be kept"
[ -f "$fake_tmpdir/sf-adb-live/s" ] || fail "live station sf-adb-* must never be removed by upkeep"
[ -f "$fake_tmpdir/sf-ssh-live/agent" ] || fail "live station sf-ssh-* must never be removed by upkeep"
[ -f "$fake_tmpdir/stillfail-terminals/run/pty" ] || fail "live station stillfail-terminals must never be removed by upkeep"

# 5a. Kernel file lock (lockf/flock): a live holder is NEVER stolen even if the lockfile mtime is 20+ minutes old.
#     Contender uses non-blocking fake_pionc and holder is always released before asserting, so a lock regression fails fast without hanging.
lock_file="$fake_home/stillfail-ci/.upkeep.lock"
entered_fifo="$tmp/holder.entered"
release_fifo="$tmp/holder.release"
mkfifo "$entered_fifo" "$release_fifo"
blocking_log="$tmp/blocking-pionc.log"
blocking_pionc="$tmp/blocking-pionc"
cat > "$blocking_pionc" <<EOF
#!/bin/sh
printf 'run\n' >> "$blocking_log"
printf 'entered\n' > "$entered_fifo"
read _ < "$release_fifo"
EOF
chmod +x "$blocking_pionc"
: > "$blocking_log"
: > "$prune_log"
HOME="$fake_home" TMPDIR="$fake_tmpdir" UPKEEP_TMP_ROOT="$fake_systmp_link" UPKEEP_SIM_VAR_TMP="$fake_simtmp" \
  UPKEEP_SKIP_SIMCTL=1 UPKEEP_FORCE=1 UPKEEP_PIONC="$blocking_pionc" \
  sh "$upkeep" "$fake_checkout" >/dev/null &
holder_pid=$!
read entered_msg < "$entered_fifo"
[ "$entered_msg" = "entered" ] || fail "holder did not enter blocking pionc"
# Backdate the lockfile mtime to 2020 while the holder is still alive: contender must STILL skip.
touch -t 202001010000 "$lock_file"
out_contend=$(HOME="$fake_home" TMPDIR="$fake_tmpdir" UPKEEP_TMP_ROOT="$fake_systmp_link" UPKEEP_SIM_VAR_TMP="$fake_simtmp" \
  UPKEEP_SKIP_SIMCTL=1 UPKEEP_FORCE=1 UPKEEP_PIONC="$fake_pionc" \
  sh "$upkeep" "$fake_checkout")
printf 'go\n' > "$release_fifo"
wait "$holder_pid"
echo "$out_contend" | grep -q "upkeep: skipped (already running)" || fail "contender must skip while live holder runs even with old lockfile mtime: $out_contend"
[ ! -s "$prune_log" ] || fail "contender must not invoke pionc cache prune while holder holds lock"
[ "$(wc -l < "$blocking_log" | tr -d ' ')" = "1" ] || fail "blocking pionc must run exactly once"

# 5b. In-lock cadence check: two starters that both saw an expired stamp outside the lock run upkeep at most once.
rm -f "$fake_home/stillfail-ci/.upkeep"
: > "$prune_log"
HOME="$fake_home" TMPDIR="$fake_tmpdir" UPKEEP_TMP_ROOT="$fake_systmp_link" UPKEEP_SIM_VAR_TMP="$fake_simtmp" \
  UPKEEP_SKIP_SIMCTL=1 UPKEEP_FREE_KB=10000000 UPKEEP_PIONC="$fake_pionc" \
  sh "$upkeep" "$fake_checkout" >/dev/null
[ "$(wc -l < "$prune_log" | tr -d ' ')" = "1" ] || fail "first starter must run pionc cache prune once"
out_second=$(HOME="$fake_home" TMPDIR="$fake_tmpdir" UPKEEP_TMP_ROOT="$fake_systmp_link" UPKEEP_SIM_VAR_TMP="$fake_simtmp" \
  UPKEEP_SKIP_SIMCTL=1 UPKEEP_FREE_KB=10000000 UPKEEP_PIONC="$fake_pionc" \
  sh "$upkeep" "$fake_checkout")
echo "$out_second" | grep -q "upkeep: skipped (ran within 10m)" || fail "second low-disk starter must skip under 10m in-lock cadence: $out_second"
[ "$(wc -l < "$prune_log" | tr -d ' ')" = "1" ] || fail "second starter must not invoke a duplicate pionc cache prune"
out_second_hi=$(HOME="$fake_home" TMPDIR="$fake_tmpdir" UPKEEP_TMP_ROOT="$fake_systmp_link" UPKEEP_SIM_VAR_TMP="$fake_simtmp" \
  UPKEEP_SKIP_SIMCTL=1 UPKEEP_FREE_KB=40000000 UPKEEP_PIONC="$fake_pionc" \
  sh "$upkeep" "$fake_checkout")
echo "$out_second_hi" | grep -q "upkeep: skipped (ran within 60m)" || fail "second above-25GiB starter must skip under 60m in-lock cadence: $out_second_hi"

# 6. Low-disk diagnostic du breakdown fires once below 25 GiB, skips while .upkeep-diag is < 30m old, and honors UPKEEP_FORCE_DIAG=1.
rm -f "$fake_home/stillfail-ci/.upkeep-diag"
out_diag1=$(HOME="$fake_home" TMPDIR="$fake_tmpdir" UPKEEP_TMP_ROOT="$fake_systmp_link" UPKEEP_SIM_VAR_TMP="$fake_simtmp" UPKEEP_SKIP_SIMCTL=1 UPKEEP_FORCE=1 UPKEEP_PIONC="$fake_pionc" UPKEEP_FREE_KB=10000000 sh "$upkeep" "$fake_checkout")
echo "$out_diag1" | grep -q "upkeep low-disk breakdown:" || fail "first low-disk run must emit breakdown"
echo "$out_diag1" | grep -q "TMPDIR=" || fail "low-disk breakdown must include TMPDIR size: $out_diag1"
echo "$out_diag1" | grep -q "sys_tmp=" || fail "low-disk breakdown must include sys_tmp size: $out_diag1"
[ -f "$fake_home/stillfail-ci/.upkeep-diag" ] || fail "low-disk diagnostic run must touch .upkeep-diag stamp"
out_diag2=$(HOME="$fake_home" TMPDIR="$fake_tmpdir" UPKEEP_TMP_ROOT="$fake_systmp_link" UPKEEP_SIM_VAR_TMP="$fake_simtmp" UPKEEP_SKIP_SIMCTL=1 UPKEEP_FORCE=1 UPKEEP_PIONC="$fake_pionc" UPKEEP_FREE_KB=10000000 sh "$upkeep" "$fake_checkout")
if echo "$out_diag2" | grep -q "upkeep low-disk breakdown:"; then fail "fresh .upkeep-diag must suppress repeated low-disk du breakdown"; fi
out_diag3=$(HOME="$fake_home" TMPDIR="$fake_tmpdir" UPKEEP_TMP_ROOT="$fake_systmp_link" UPKEEP_SIM_VAR_TMP="$fake_simtmp" UPKEEP_SKIP_SIMCTL=1 UPKEEP_FORCE=1 UPKEEP_PIONC="$fake_pionc" UPKEEP_FREE_KB=10000000 UPKEEP_FORCE_DIAG=1 sh "$upkeep" "$fake_checkout")
echo "$out_diag3" | grep -q "upkeep low-disk breakdown:" || fail "UPKEEP_FORCE_DIAG=1 must override .upkeep-diag rate limit"

# 7. Low-disk sccache diagnostic: read-only --show-stats reports live max size when running, and never stops/starts sccache.
sc_log="$tmp/sccache.log"
fake_sccache="$tmp/fake-sccache"
cat > "$fake_sccache" <<EOF
#!/bin/sh
printf '%s\n' "\$*" >> "$sc_log"
printf 'Max cache size                  4 GiB\n'
EOF
chmod +x "$fake_sccache"
: > "$sc_log"
out_sc_diag=$(HOME="$fake_home" TMPDIR="$fake_tmpdir" UPKEEP_TMP_ROOT="$fake_systmp_link" UPKEEP_SIM_VAR_TMP="$fake_simtmp" \
  UPKEEP_SKIP_SIMCTL=1 UPKEEP_FORCE=1 UPKEEP_FREE_KB=10000000 UPKEEP_FORCE_DIAG=1 UPKEEP_PIONC="$fake_pionc" \
  UPKEEP_SCCACHE="$fake_sccache" UPKEEP_SCCACHE_RUNNING=1 \
  sh "$upkeep" "$fake_checkout")
echo "$out_sc_diag" | grep -q "upkeep low-disk sccache: max=4 GiB" || fail "low-disk diag must report live sccache max size: $out_sc_diag"
grep -qxF -- "--show-stats" "$sc_log" || fail "upkeep must only query sccache --show-stats: $(cat "$sc_log")"
if grep -q -- "--stop-server\|--start-server" "$sc_log"; then fail "upkeep must never stop or start sccache during job-start upkeep: $(cat "$sc_log")"; fi

# 8. Low-disk tmp breakdown reports top entries >= UPKEEP_TMP_DIAG_MIN_MB in both TMPDIR and sys_tmp (including spaces),
#    prefix-grouped sums (`tmp-groups:`) catch multi-dir leaks whose individual dirs are below the threshold,
#    and empty dirs are skipped safely.
mkdir -p "$fake_tmpdir/big dir" "$fake_systmp_real/sys-big" "$tmp/empty-tmp" \
         "$fake_systmp_real/tiny_leak_1001" "$fake_systmp_real/tiny_leak_1002" "$fake_systmp_real/tiny_leak_1003"
dd if=/dev/zero of="$fake_tmpdir/big dir/payload.bin" bs=1048576 count=3 2>/dev/null
dd if=/dev/zero of="$fake_systmp_real/sys-big/payload.bin" bs=1048576 count=3 2>/dev/null
dd if=/dev/zero of="$fake_systmp_real/tiny_leak_1001/p.bin" bs=1048576 count=1 2>/dev/null
dd if=/dev/zero of="$fake_systmp_real/tiny_leak_1002/p.bin" bs=1048576 count=1 2>/dev/null
dd if=/dev/zero of="$fake_systmp_real/tiny_leak_1003/p.bin" bs=1048576 count=1 2>/dev/null
out_tmp_diag=$(HOME="$fake_home" TMPDIR="$fake_tmpdir" UPKEEP_TMP_ROOT="$fake_systmp_link" UPKEEP_SIM_VAR_TMP="$fake_simtmp" \
  UPKEEP_SKIP_SIMCTL=1 UPKEEP_FORCE=1 UPKEEP_FREE_KB=10000000 UPKEEP_FORCE_DIAG=1 UPKEEP_PIONC="$fake_pionc" \
  UPKEEP_TMP_DIAG_MIN_MB=2 sh "$upkeep" "$fake_checkout")
echo "$out_tmp_diag" | grep -q "upkeep low-disk tmp:.*TMPDIR/big_dir=" || fail "low-disk tmp diag must report TMPDIR big entry with spaces escaped: $out_tmp_diag"
echo "$out_tmp_diag" | grep -q "upkeep low-disk tmp:.*sys_tmp/sys-big=" || fail "low-disk tmp diag must report sys_tmp big entry: $out_tmp_diag"
echo "$out_tmp_diag" | grep -q "upkeep low-disk tmp-groups:.*sys_tmp/tiny_leak_\*=.*(n=3)" || fail "low-disk tmp-groups diag must aggregate sub-threshold prefix leaks: $out_tmp_diag"
out_empty_tmp=$(HOME="$fake_home" TMPDIR="$tmp/empty-tmp" UPKEEP_TMP_ROOT="$tmp/empty-tmp" UPKEEP_SIM_VAR_TMP="$fake_simtmp" \
  UPKEEP_SKIP_SIMCTL=1 UPKEEP_FORCE=1 UPKEEP_FREE_KB=10000000 UPKEEP_FORCE_DIAG=1 UPKEEP_PIONC="$fake_pionc" \
  UPKEEP_TMP_DIAG_MIN_MB=1 sh "$upkeep" "$fake_checkout")
if echo "$out_empty_tmp" | grep -q "upkeep low-disk tmp"; then fail "empty TMPDIR must not emit low-disk tmp lines or measure CWD: $out_empty_tmp"; fi

# 9. Short-lived test temp dirs (> 30m, no inner activity in 15m) are reclaimed faster than longer release/side dirs (240m),
#    including read-only 0555 and nested 0000 subdirectories without chmodding external symlink targets.
ts_45m=$(date -v-45M +%Y%m%d%H%M.%S 2>/dev/null || date -d '45 minutes ago' +%Y%m%d%H%M.%S)
ext_ro="$tmp/ext-readonly"
mkdir -p "$ext_ro" \
         "$fake_tmpdir/host_connects_int_45m_1/ro_git" \
         "$fake_tmpdir/host_connects_int_45m_1/zero_outer/zero_inner" \
         "$fake_tmpdir/host_connects_int_45m_active/sub" \
         "$fake_tmpdir/host-sessions-summary-differ-1" \
         "$fake_tmpdir/sf-afb-kvb-1" \
         "$fake_tmpdir/fb66-warm-a-1" \
         "$fake_tmpdir/selfhost-side-45m" \
         "$fake_systmp_real/sf-ci-abc123" \
         "$fake_systmp_real/pion-dirsync-r-p2-1" \
         "$fake_systmp_real/sf-xmesh-a-1" \
         "$fake_systmp_real/sf-prewarm-sc-1" \
         "$fake_systmp_real/vault_boxed_e2e_1"
: > "$ext_ro/keep.txt"
: > "$fake_tmpdir/host_connects_int_45m_1/ro_git/HEAD"
: > "$fake_tmpdir/host_connects_int_45m_1/zero_outer/zero_inner/locked.txt"
ln -s "$ext_ro" "$fake_tmpdir/host_connects_int_45m_1/ext_link"
: > "$fake_tmpdir/host_connects_int_45m_active/sub/live.db"
: > "$fake_tmpdir/selfhost-side-45m/old.log"
touch -t "$ts_45m" \
  "$fake_tmpdir/host_connects_int_45m_1/ro_git/HEAD" \
  "$fake_tmpdir/host_connects_int_45m_1/ro_git" \
  "$fake_tmpdir/host_connects_int_45m_1/zero_outer/zero_inner/locked.txt" \
  "$fake_tmpdir/host_connects_int_45m_1/zero_outer/zero_inner" \
  "$fake_tmpdir/host_connects_int_45m_1/zero_outer" \
  "$fake_tmpdir/host_connects_int_45m_1" \
  "$fake_tmpdir/host_connects_int_45m_active" \
  "$fake_tmpdir/host-sessions-summary-differ-1" \
  "$fake_tmpdir/sf-afb-kvb-1" \
  "$fake_tmpdir/fb66-warm-a-1" \
  "$fake_tmpdir/selfhost-side-45m/old.log" "$fake_tmpdir/selfhost-side-45m" \
  "$fake_systmp_real/sf-ci-abc123" \
  "$fake_systmp_real/pion-dirsync-r-p2-1" \
  "$fake_systmp_real/sf-xmesh-a-1" \
  "$fake_systmp_real/sf-prewarm-sc-1" \
  "$fake_systmp_real/vault_boxed_e2e_1"
touch -h -t "$ts_45m" "$fake_tmpdir/host_connects_int_45m_1/ext_link"
chmod 555 "$fake_tmpdir/host_connects_int_45m_1/ro_git" "$ext_ro"
chmod 000 "$fake_tmpdir/host_connects_int_45m_1/zero_outer/zero_inner" "$fake_tmpdir/host_connects_int_45m_1/zero_outer"
HOME="$fake_home" TMPDIR="$fake_tmpdir" UPKEEP_TMP_ROOT="$fake_systmp_link" UPKEEP_SIM_VAR_TMP="$fake_simtmp" \
  UPKEEP_SKIP_SIMCTL=1 UPKEEP_FORCE=1 UPKEEP_PIONC="$fake_pionc" \
  sh "$upkeep" "$fake_checkout" >/dev/null
[ ! -e "$fake_tmpdir/host_connects_int_45m_1" ] || { chmod -R u+rwx "$fake_tmpdir/host_connects_int_45m_1" "$ext_ro" 2>/dev/null || true; fail "45m-old inactive short-lived test dir with 0555 and nested 0000 subdirs should be removed after 30m"; }
[ -f "$ext_ro/keep.txt" ] || { chmod u+rwx "$ext_ro" 2>/dev/null || true; fail "external symlink target outside stale dir must remain intact"; }
if [ -w "$ext_ro" ]; then fail "chmod u+rwx must not follow symlinks to modify external read-only directories"; fi
chmod u+rwx "$ext_ro"
[ -f "$fake_tmpdir/host_connects_int_45m_active/sub/live.db" ] || fail "45m-old short-lived test dir with fresh inner file must be kept"
[ -f "$fake_tmpdir/selfhost-side-45m/old.log" ] || fail "45m-old longer release/side temp dir must stay until 240m"
for gone in \
  "$fake_tmpdir/host-sessions-summary-differ-1" \
  "$fake_tmpdir/sf-afb-kvb-1" \
  "$fake_tmpdir/fb66-warm-a-1" \
  "$fake_systmp_real/sf-ci-abc123" \
  "$fake_systmp_real/pion-dirsync-r-p2-1" \
  "$fake_systmp_real/sf-xmesh-a-1" \
  "$fake_systmp_real/sf-prewarm-sc-1" \
  "$fake_systmp_real/vault_boxed_e2e_1"; do
  [ ! -e "$gone" ] || fail "45m-old verified test dir should be removed: $gone"
done

echo "setup-mac upkeep test ok"
