#!/usr/bin/env bash
# Full deterministic verification suite for `pion/updater`:
# 1. `pionc fmt --check` + `pionc check --json` + `pionc test --json` (updater_core + updater_cli)
# 2. C11/ObjC OS shim strict `-Wall -Wextra -Werror` unit & OS-primitive tests (`updater_sys_test.c`)
# 3. Real native binary build (`stillfail-updater`)
# 4. E2E fault-injection tests against the real `stillfail-updater` binary (4a–4k):
#    - 4a: Atomic swap happy path (apply-mac + env nonce + ppid default + backup cleanup + lkg.json)
#    - 4a': A trial that commits its health and quits at once is committed, not taken for a crash
#    - 4b: Atomic swap immediate crash -> fast zombie-reap detection + rollback + quarantine + relaunch old
#    - 4c: Real TS `release-sign.ts` (desktop + station) -> `verify-manifest` -> `stage` -> `launch-slot` -> `commit-health` + GC
#    - 4d: Immutable slot crash (fast reap) + hung trial child termination -> rollback + quarantine
#    - 4d': A slot that crashes once is launched again within its attempts and committed, not quarantined
#    - 4d'': A slot that commits its health and quits at once is committed on its first start, not launched again
#    - 4e: `recover` under unwritable target parent preserves backup & state, then recovers idempotently
#    - 4f: `apply-mac` refuses in-flight `Trial` without destroying existing backup
#    - 4g: Crash mid-`Swapping` after RENAME_SWAP before backup rename -> `recover` restores OLD without blacklisting candidate
#    - 4h: Crash mid-`RollingBack` after rollback swap -> `recover` does NOT double-swap BAD back
#    - 4i: `commit-health` rejects invalid/self PID and missing nonce during watched trial
#    - 4j: Concurrent double `launch-slot` during active `Trial` does not clobber nonce or quarantine healthy build
#    - 4k: Corrupt `state.json` falls back strictly to `lkg.json` (never boots unverified highest slot)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
UPDATER_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ROOT="$(cd "$UPDATER_DIR/../.." && pwd)"
STATION_PION_DIR="$ROOT/pion/station"
SYS_NATIVE="$UPDATER_DIR/packages/updater_sys/native"

ENV_OUT="$(sh "$STATION_PION_DIR/scripts/ensure-pionc.sh" --print-env)" || exit $?
eval "$ENV_OUT"

echo "=== [1/4] pionc fmt / check / test ==="
"$PIONC" fmt --check "$UPDATER_DIR"
"$PIONC" check --json "$UPDATER_DIR"
"$PIONC" test --json --package updater_core "$UPDATER_DIR"
"$PIONC" test --json --package updater_cli "$UPDATER_DIR"

echo "=== [2/4] C11/ObjC updater_sys_test (-Wall -Wextra -Werror) ==="
work="$(mktemp -d "${TMPDIR:-/tmp}/pion-updater-test.XXXXXX")"
cleanup() {
  chmod -R u+rwx "$work" 2>/dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT

if [ "$(uname -s)" = "Darwin" ]; then
  cc -std=c11 -O2 -Wall -Wextra -Werror -c "$SYS_NATIVE/updater_sys.c" -o "$work/updater_sys.o"
  cc -std=c11 -O2 -Wall -Wextra -Werror -c "$SYS_NATIVE/updater_sys_posix.c" -o "$work/updater_sys_posix.o"
  cc -O2 -fobjc-arc -Wall -Wextra -Werror -c "$SYS_NATIVE/updater_sys_mac.m" -o "$work/updater_sys_mac.o"
  cc -std=c11 -O2 -Wall -Wextra -Werror -c "$SYS_NATIVE/updater_sys_test.c" -o "$work/updater_sys_test.o"
  cc -O2 -o "$work/updater_sys_test" "$work/updater_sys.o" "$work/updater_sys_posix.o" "$work/updater_sys_mac.o" "$work/updater_sys_test.o" -framework AppKit -framework Foundation -framework Security -lobjc
else
  cc -std=c11 -O2 -Wall -Wextra -Werror -o "$work/updater_sys_test" \
    "$SYS_NATIVE/updater_sys.c" "$SYS_NATIVE/updater_sys_posix.c" "$SYS_NATIVE/updater_sys_test.c" -lpthread
fi
"$work/updater_sys_test"

echo "=== [3/4] Build native stillfail-updater binary ==="
BIN="$work/stillfail-updater"
UPDATER_HOST_CC=1 bash "$SCRIPT_DIR/build.sh" "" "$BIN"
VER="$("$BIN" --version)"
echo "built: $VER ($(wc -c < "$BIN" | tr -d ' ') bytes)"
echo "$VER" | grep -q "stillfail-updater 0.1.0"

echo "=== [4/4] E2E fault-injection tests against real stillfail-updater binary ==="

wait_file_eq() {
  local path="$1" expected="$2" tries="${3:-20}" step="${4:-0.05}"
  local _i actual=""
  for _i in $(seq 1 "$tries"); do
    if [ -s "$path" ]; then
      actual="$(cat "$path" 2>/dev/null || true)"
      if [ "$actual" = "$expected" ]; then
        return 0
      fi
      echo "FAIL: $path expected '$expected', got '$actual'" >&2
      return 1
    fi
    sleep "$step"
  done
  echo "FAIL: $path expected '$expected', got '<missing/empty>'" >&2
  return 1
}

wait_file_grep() {
  local path="$1" pattern="$2" tries="${3:-20}" step="${4:-0.05}"
  local _i
  for _i in $(seq 1 "$tries"); do
    if [ -s "$path" ] && grep -Fq -- "$pattern" "$path" 2>/dev/null; then
      return 0
    fi
    sleep "$step"
  done
  echo "FAIL: $path did not match '$pattern' (contents: $(cat "$path" 2>/dev/null || echo '<missing>'))" >&2
  return 1
}

# 4a. Atomic swap happy path: env STILLFAIL_UPDATER_NONCE + default ppid (no --pid / --nonce flags!)
T1="$work/e2e-swap-ok"
mkdir -p "$T1/target" "$T1/staged" "$T1/state"
printf 'OLD-100' > "$T1/target/version.txt"
printf 'NEW-101' > "$T1/staged/version.txt"
cat > "$T1/fake-launch-ok.sh" <<EOF
#!/bin/sh
sdir="\$2"
# Omit --pid and --nonce to verify ppid default and STILLFAIL_UPDATER_NONCE propagation
"$BIN" commit-health --state-dir "\$sdir" --build 101
sleep 1
EOF
chmod +x "$T1/fake-launch-ok.sh"
"$BIN" apply-mac --target "$T1/target" --staged "$T1/staged" --state-dir "$T1/state" \
  --build 101 --prev-build 100 --reopen 1 --health-timeout-ms 4000 \
  --skip-mac-bundle-check 1 --launch-cmd "$T1/fake-launch-ok.sh"
[ "$(cat "$T1/target/version.txt")" = "NEW-101" ]
grep -q '"phase":"committed"' "$T1/state/state.json"
grep -q '"build":101' "$T1/state/lkg.json"
[ ! -d "$T1/state/backup/100/backup.app" ]
echo "E2E 4a PASS: atomic swap + env nonce + ppid health commit + lkg.json + backup cleaned"

# Order a trial's quit before its watcher's next look, whatever the scheduler does: the trial stops its watcher
# (`$PPID`) before it writes its receipt, and this resumes the watcher only once the trial has exited (a zombie the
# stopped watcher has not reaped yet, or gone).
RESUME_AFTER_EXIT="$work/resume-after-exit.sh"
cat > "$RESUME_AFTER_EXIT" <<'EOF'
#!/bin/sh
app="$1" watcher="$2"
[ "$app" -gt 1 ] && [ "$watcher" -gt 1 ] || exit 2
while kill -0 "$app" 2>/dev/null && [ "$(ps -o stat= -p "$app" | cut -c1)" != Z ]; do :; done
kill -CONT "$watcher"
EOF
chmod +x "$RESUME_AFTER_EXIT"

# 4a'. A trial that commits its health and quits at once: `apply-mac` holds `updater.lock`, so the receipt in
# `health.json` is the only evidence; seeing the process gone must not drop it as an early crash.
T1Q="$work/e2e-swap-ok-quit"
mkdir -p "$T1Q/target" "$T1Q/staged" "$T1Q/state"
printf 'OLD-110' > "$T1Q/target/version.txt"
printf 'NEW-111' > "$T1Q/staged/version.txt"
cat > "$T1Q/fake-launch-ok-quit.sh" <<EOF
#!/bin/sh
echo "launch" >> "$T1Q/launched.log"
w=\$PPID; [ "\$w" -gt 1 ] || exit 3
kill -STOP "\$w"
"$RESUME_AFTER_EXIT" \$\$ "\$w" &
"$BIN" commit-health --state-dir "\$2" --build 111
EOF
chmod +x "$T1Q/fake-launch-ok-quit.sh"
"$BIN" apply-mac --target "$T1Q/target" --staged "$T1Q/staged" --state-dir "$T1Q/state" \
  --build 111 --prev-build 110 --reopen 1 --health-timeout-ms 4000 \
  --skip-mac-bundle-check 1 --launch-cmd "$T1Q/fake-launch-ok-quit.sh"
[ "$(cat "$T1Q/target/version.txt")" = "NEW-111" ]
[ "$(grep -c launch "$T1Q/launched.log")" = 1 ] || { echo "FAIL: trial that committed and quit was opened again" >&2; exit 1; }
grep -q '"phase":"committed"' "$T1Q/state/state.json"
grep -q '"build":111' "$T1Q/state/lkg.json"
echo "E2E 4a' PASS: a trial that committed its health and quit at once was committed"

# 4b. Atomic swap crash -> fast exit detection (no zombie hang) + rollback + quarantine + relaunch old
T2="$work/e2e-swap-rollback"
mkdir -p "$T2/target" "$T2/staged" "$T2/state"
printf 'OLD-200' > "$T2/target/version.txt"
printf 'BAD-201' > "$T2/staged/version.txt"
cat > "$T2/fake-launch-crash.sh" <<EOF
#!/bin/sh
target="\$1"
ver=\$(cat "\$target/version.txt")
echo "\$ver" >> "$T2/launched.log"
exit 1
EOF
chmod +x "$T2/fake-launch-crash.sh"
t0=$(date +%s)
if "$BIN" apply-mac --target "$T2/target" --staged "$T2/staged" --state-dir "$T2/state" \
  --build 201 --prev-build 200 --reopen 1 --health-timeout-ms 6000 \
  --skip-mac-bundle-check 1 --launch-cmd "$T2/fake-launch-crash.sh"; then
  echo "FAIL: apply-mac should exit non-zero on rollback" >&2
  exit 1
fi
t1=$(date +%s)
[ $((t1 - t0)) -lt 4 ] || { echo "FAIL: apply-mac waited $((t1 - t0))s instead of reaping crashed child rapidly" >&2; exit 1; }
[ "$(cat "$T2/target/version.txt")" = "OLD-200" ]
grep -q '"currentBuild":200' "$T2/state/state.json"
grep -q '"badBuilds":\[201\]' "$T2/state/state.json"
for _ in 1 2 3 4 5 6 7 8 9 10; do
  grep -q 'OLD-200' "$T2/launched.log" 2>/dev/null && break
  sleep 0.05
done
grep -q 'OLD-200' "$T2/launched.log"
echo "E2E 4b PASS: crashed new build reaped fast, rolled back, quarantined 201, and relaunched OLD-200"

# 4c. Full TS release-sign.ts -> verify-manifest (desktop + station) -> stage --slot-root -> launch-slot -> commit-health + GC
# NOTE: releases/301 is NOT pre-created; `stage --slot-root` itself verifies the signed tar.gz and extracts it atomically!
T3="$work/e2e-slot-ok"
mkdir -p "$T3/releases/298" "$T3/releases/300" "$T3/src-301" "$T3/state" "$T3/dist"
cat > "$T3/releases/300/app" <<EOF
#!/bin/sh
echo "boot-300" > "$T3/boot300.txt"
EOF
cat > "$T3/src-301/app" <<EOF
#!/bin/sh
"$BIN" commit-health --state-dir "$T3/state" --build 301
echo "ran-301" > "$T3/ran.txt"
while [ ! -f "$T3/done" ]; do sleep 0.05; done
EOF
chmod +x "$T3/releases/300/app" "$T3/src-301/app"
if command -v node >/dev/null 2>&1 && [ -f "$ROOT/scripts/release-sign.ts" ]; then
  PUB_KEY="$(env -u CI node "$ROOT/scripts/release-sign.ts" keygen "$T3/test-key.pem" | awk '{print $1}' | tr -d '\r\n')"
  tar -czf "$T3/dist/stillfail-mbui-301-x64-linux.tar.gz" -C "$T3/src-301" app
  env -u CI RELEASE_SIGNING_KEY="$(cat "$T3/test-key.pem")" node "$ROOT/scripts/release-sign.ts" file \
    "$T3/dist/stillfail-mbui-301-x64-linux.tar.gz" \
    --kind stillfail-desktop-linux --build 301 --expires 1999999999 --raw-archive
  ART_SHA="$(node -e 'const c=require("crypto"),f=require("fs");console.log(c.createHash("sha256").update(f.readFileSync(process.argv[1])).digest("hex"))' "$T3/dist/stillfail-mbui-301-x64-linux.tar.gz")"
  ART_SIZE="$(wc -c < "$T3/dist/stillfail-mbui-301-x64-linux.tar.gz" | tr -d ' ')"
  SIG_JSON="$(tr -d '\r\n' < "$T3/dist/stillfail-mbui-301-x64-linux.tar.gz.sig")"
  printf '{"versionCode":301,"versionName":"0.1.301","file":"linux/stillfail-mbui-301-x64-linux.tar.gz","sha256":"%s","size":%s,"signed":%s}\n' \
    "$ART_SHA" "$ART_SIZE" "$SIG_JSON" > "$T3/latest.json"

  # Verify station manifest interop too (release-sign.ts station -> verify-manifest --kind stillfail-station-release)
  env -u CI RELEASE_SIGNING_KEY="$(cat "$T3/test-key.pem")" node "$ROOT/scripts/release-sign.ts" station \
    "$T3/station.json" --build 301 --commit deadbeef1234 "linux-x64=$T3/dist/stillfail-mbui-301-x64-linux.tar.gz"
  "$BIN" verify-manifest --manifest "$T3/station.json" --kind stillfail-station-release \
    --platform linux-x64 --current-build 300 --keys "$PUB_KEY" | grep -q '"build":301'

  # Full chain with ZERO hand-written state.json and ZERO pre-created releases/301!
  "$BIN" launch-slot --root "$T3" --state-dir "$T3/state" --exe app --initial-build 300
  [ ! -d "$T3/releases/301" ]
  "$BIN" stage --manifest "$T3/latest.json" --kind stillfail-desktop-linux \
    --state-dir "$T3/state" --artifact "$T3/dist/stillfail-mbui-301-x64-linux.tar.gz" \
    --slot-root "$T3" --keys "$PUB_KEY" | grep -q '"build":301'
  [ -d "$T3/releases/301" ]
  [ -f "$T3/releases/301/.updater-slot-verified" ]
else
  cp -a "$T3/src-301" "$T3/releases/301"
  printf 'build=301\nsha256=test\n' > "$T3/releases/301/.updater-slot-verified"
  printf '{"schemaVersion":1,"phase":"staged","currentBuild":300,"previousBuild":298,"pendingBuild":301,"trialBuild":0,"trialNonce":"","trialPid":0,"trialAttempts":0,"maxTrialAttempts":2,"stagedPath":"%s","stagedSha256":"test","backupPath":"","targetPath":"","badBuilds":[],"lastError":"","updatedAt":1}\n' "$T3/releases/301" > "$T3/state/state.json"
fi
"$BIN" launch-slot --root "$T3" --state-dir "$T3/state" --exe app --health-timeout-ms 4000
touch "$T3/done"
grep -q '"phase":"committed"' "$T3/state/state.json"
grep -q '"currentBuild":301' "$T3/state/state.json"
grep -q '"build":301' "$T3/state/lkg.json"
[ -d "$T3/releases/301" ]
[ -d "$T3/releases/300" ]
[ ! -d "$T3/releases/298" ]
echo "E2E 4c PASS: TS release-sign.ts (desktop+station) -> verify-manifest -> stage --slot-root -> launch-slot -> commit-health + GC"

# 4d. Immutable slots launcher: (1) immediate crash fast reap + rollback; (2) hung child terminated before rollback
T4="$work/e2e-slot-rollback"
mkdir -p "$T4/releases/400" "$T4/releases/401" "$T4/releases/402" "$T4/state"
cat > "$T4/releases/400/app" <<EOF
#!/bin/sh
echo "fallback-400" >> "$T4/ran.txt"
EOF
cat > "$T4/releases/401/app" <<EOF
#!/bin/sh
exit 139
EOF
cat > "$T4/releases/402/app" <<EOF
#!/bin/sh
printf '%s\n' \$\$ > "$T4/hung.pid.tmp" && mv "$T4/hung.pid.tmp" "$T4/hung.pid"
exec sleep 30
EOF
chmod +x "$T4/releases/400/app" "$T4/releases/401/app" "$T4/releases/402/app"
printf 'build=401\nsha256=test\n' > "$T4/releases/401/.updater-slot-verified"
printf 'build=402\nsha256=test\n' > "$T4/releases/402/.updater-slot-verified"
printf '{"schemaVersion":1,"phase":"staged","currentBuild":400,"previousBuild":0,"pendingBuild":401,"trialBuild":0,"trialNonce":"","trialPid":0,"trialAttempts":0,"maxTrialAttempts":2,"stagedPath":"%s","stagedSha256":"test","backupPath":"","targetPath":"","badBuilds":[],"lastError":"","updatedAt":1}\n' \
  "$T4/releases/401" > "$T4/state/state.json"
t0=$(date +%s)
"$BIN" launch-slot --root "$T4" --state-dir "$T4/state" --exe app --health-timeout-ms 6000
t1=$(date +%s)
[ $((t1 - t0)) -lt 4 ] || { echo "FAIL: launch-slot waited $((t1 - t0))s on zombie child" >&2; exit 1; }
for _ in 1 2 3 4 5 6 7 8 9 10; do grep -q 'fallback-400' "$T4/ran.txt" 2>/dev/null && break; sleep 0.05; done
grep -q 'fallback-400' "$T4/ran.txt"
grep -q '"currentBuild":400' "$T4/state/state.json"
grep -q '"badBuilds":\[401\]' "$T4/state/state.json"

# Now stage hung build 402 and verify launch-slot terminates hung process BEFORE rolling back!
printf '{"schemaVersion":1,"phase":"staged","currentBuild":400,"previousBuild":0,"pendingBuild":402,"trialBuild":0,"trialNonce":"","trialPid":0,"trialAttempts":0,"maxTrialAttempts":2,"stagedPath":"%s","stagedSha256":"test","backupPath":"","targetPath":"","badBuilds":[401],"lastError":"","updatedAt":2}\n' \
  "$T4/releases/402" > "$T4/state/state.json"
"$BIN" launch-slot --root "$T4" --state-dir "$T4/state" --exe app --health-timeout-ms 400
HUNG_PID="$(cat "$T4/hung.pid")"
if kill -0 "$HUNG_PID" 2>/dev/null; then
  echo "FAIL: hung trial process $HUNG_PID was NOT terminated on rollback" >&2
  kill -9 "$HUNG_PID" 2>/dev/null || true
  exit 1
fi
grep -q '"badBuilds":\[401,402\]' "$T4/state/state.json"
echo "E2E 4d PASS: crashing slot reaped fast & hung trial child killed before rollback"

# 4d'. A slot that dies on its first start and comes up on its second (an app that steps around its own crash on the next
# start) is launched again within its attempts and committed, never quarantined for the one crash.
T4B="$work/e2e-slot-crash-once"
mkdir -p "$T4B/releases/450" "$T4B/releases/451" "$T4B/state"
cat > "$T4B/releases/450/app" <<EOF
#!/bin/sh
echo "fallback-450" >> "$T4B/ran.txt"
EOF
cat > "$T4B/releases/451/app" <<EOF
#!/bin/sh
echo "start-451" >> "$T4B/ran.txt"
[ -f "$T4B/crashed-once" ] || { : > "$T4B/crashed-once"; exit 139; }
"$BIN" commit-health --state-dir "$T4B/state" --build 451
EOF
chmod +x "$T4B/releases/450/app" "$T4B/releases/451/app"
printf 'build=451\nsha256=test\n' > "$T4B/releases/451/.updater-slot-verified"
printf '{"schemaVersion":1,"phase":"staged","currentBuild":450,"previousBuild":0,"pendingBuild":451,"trialBuild":0,"trialNonce":"","trialPid":0,"trialAttempts":0,"maxTrialAttempts":2,"stagedPath":"%s","stagedSha256":"test","backupPath":"","targetPath":"","badBuilds":[],"lastError":"","updatedAt":1}\n' \
  "$T4B/releases/451" > "$T4B/state/state.json"
"$BIN" launch-slot --root "$T4B" --state-dir "$T4B/state" --exe app --health-timeout-ms 6000
[ "$(grep -c 'start-451' "$T4B/ran.txt")" = 2 ] || { echo "FAIL: build 451 was not launched exactly twice" >&2; cat "$T4B/ran.txt" >&2; exit 1; }
! grep -q 'fallback-450' "$T4B/ran.txt" || { echo "FAIL: rolled back to 450 after one crash" >&2; exit 1; }
grep -q '"phase":"committed"' "$T4B/state/state.json"
grep -q '"currentBuild":451' "$T4B/state/state.json"
grep -q '"badBuilds":\[\]' "$T4B/state/state.json"
grep -q 'exited before its health commit; launching it again attempt=2' "$T4B/state/updater.log"
echo "E2E 4d' PASS: a slot that crashed once was launched again and committed, not quarantined"

# 4d''. A slot that commits its health and quits at once: its `commit-health` may land while `launch-slot` still holds
# `updater.lock` (then it only writes `health.json`), and the slot is gone before the watcher looks again.
T4Q="$work/e2e-slot-ok-quit"
mkdir -p "$T4Q/releases/460" "$T4Q/releases/461" "$T4Q/state"
cat > "$T4Q/releases/460/app" <<EOF
#!/bin/sh
echo "fallback-460" >> "$T4Q/ran.txt"
EOF
cat > "$T4Q/releases/461/app" <<EOF
#!/bin/sh
echo "start-461" >> "$T4Q/ran.txt"
w=\$PPID; [ "\$w" -gt 1 ] || exit 3
kill -STOP "\$w"
"$RESUME_AFTER_EXIT" \$\$ "\$w" &
"$BIN" commit-health --state-dir "$T4Q/state" --build 461
EOF
chmod +x "$T4Q/releases/460/app" "$T4Q/releases/461/app"
printf 'build=461\nsha256=test\n' > "$T4Q/releases/461/.updater-slot-verified"
printf '{"schemaVersion":1,"phase":"staged","currentBuild":460,"previousBuild":0,"pendingBuild":461,"trialBuild":0,"trialNonce":"","trialPid":0,"trialAttempts":0,"maxTrialAttempts":2,"stagedPath":"%s","stagedSha256":"test","backupPath":"","targetPath":"","badBuilds":[],"lastError":"","updatedAt":1}\n' \
  "$T4Q/releases/461" > "$T4Q/state/state.json"
"$BIN" launch-slot --root "$T4Q" --state-dir "$T4Q/state" --exe app --health-timeout-ms 6000
[ "$(grep -c 'start-461' "$T4Q/ran.txt")" = 1 ] || { echo "FAIL: build 461 was not launched exactly once" >&2; cat "$T4Q/ran.txt" >&2; exit 1; }
! grep -q 'fallback-460' "$T4Q/ran.txt" || { echo "FAIL: rolled back to 460 after a healthy start" >&2; exit 1; }
grep -q '"phase":"committed"' "$T4Q/state/state.json"
grep -q '"currentBuild":461' "$T4Q/state/state.json"
echo "E2E 4d'' PASS: a slot that committed its health and quit at once was committed on its first start"

# 4e. (R1) recover with unwritable target parent MUST fail non-zero and preserve backup & state; then succeed idempotently
T5="$work/e2e-recover-ro"
mkdir -p "$T5/apps/target" "$T5/state/backup/500/backup.app"
printf 'BAD-501' > "$T5/apps/target/version.txt"
printf '501\n' > "$T5/apps/target/.updater-build"
printf 'OLD-500' > "$T5/state/backup/500/backup.app/version.txt"
printf '500\n' > "$T5/state/backup/500/backup.app/.updater-build"
printf '{"schemaVersion":1,"phase":"rolling_back","currentBuild":500,"previousBuild":500,"pendingBuild":0,"trialBuild":501,"trialNonce":"","trialPid":0,"trialAttempts":1,"maxTrialAttempts":2,"stagedPath":"","backupPath":"%s","targetPath":"%s","badBuilds":[501],"lastError":"crashed","updatedAt":1}\n' \
  "$T5/state/backup/500/backup.app" "$T5/apps/target" > "$T5/state/state.json"
chmod 555 "$T5/apps"
if "$BIN" recover --state-dir "$T5/state" 2>/dev/null; then
  chmod 755 "$T5/apps"
  echo "FAIL: recover should fail when target parent dir is read-only" >&2
  exit 1
fi
chmod 755 "$T5/apps"
[ -d "$T5/state/backup/500/backup.app" ]
grep -q '"phase":"rolling_back"' "$T5/state/state.json"
# Now writable -> recover restores OLD-500, and second recover is an idempotent no-op!
"$BIN" recover --state-dir "$T5/state"
[ "$(cat "$T5/apps/target/version.txt")" = "OLD-500" ]
grep -q '"phase":"idle"' "$T5/state/state.json"
"$BIN" recover --state-dir "$T5/state"
[ "$(cat "$T5/apps/target/version.txt")" = "OLD-500" ]
echo "E2E 4e PASS: recover preserves backup/state on unwritable target, then restores idempotently"

# 4f. (R2) apply-mac during active Trial MUST refuse AND preserve existing backup untouched!
T6="$work/e2e-inflight-refuse"
mkdir -p "$T6/target" "$T6/staged" "$T6/state/backup/600/backup.app"
printf 'CUR-601' > "$T6/target/version.txt"
printf 'NEW-602' > "$T6/staged/version.txt"
printf 'LKG-600' > "$T6/state/backup/600/backup.app/version.txt"
printf '{"schemaVersion":1,"phase":"trial","currentBuild":600,"previousBuild":600,"pendingBuild":0,"trialBuild":601,"trialNonce":"abc","trialPid":0,"trialAttempts":1,"maxTrialAttempts":2,"stagedPath":"","backupPath":"%s","targetPath":"%s","badBuilds":[],"lastError":"","updatedAt":1}\n' \
  "$T6/state/backup/600/backup.app" "$T6/target" > "$T6/state/state.json"
if "$BIN" apply-mac --target "$T6/target" --staged "$T6/staged" --state-dir "$T6/state" \
  --build 602 --prev-build 600 --reopen 0 --skip-mac-bundle-check 1 2>/dev/null; then
  echo "FAIL: apply-mac should refuse while Trial is in flight" >&2
  exit 1
fi
[ "$(cat "$T6/state/backup/600/backup.app/version.txt")" = "LKG-600" ]
grep -q '"phase":"trial"' "$T6/state/state.json"
echo "E2E 4f PASS: apply-mac rejects in-flight Trial without touching backup"

# 4g. (R3) Crash mid-Swapping AFTER RENAME_SWAP before rename(staged, backup): target=NEW, staged=OLD, backup missing
T7="$work/e2e-swapping-post-swap"
mkdir -p "$T7/target" "$T7/staged" "$T7/state"
printf 'NEW-701' > "$T7/target/version.txt"
printf '701\n' > "$T7/target/.updater-build"
printf 'OLD-700' > "$T7/staged/version.txt"
printf '700\n' > "$T7/staged/.updater-build"
printf '{"schemaVersion":1,"phase":"swapping","currentBuild":700,"previousBuild":700,"pendingBuild":701,"trialBuild":701,"trialNonce":"","trialPid":0,"trialAttempts":0,"maxTrialAttempts":2,"stagedPath":"%s","backupPath":"%s","targetPath":"%s","badBuilds":[],"lastError":"","updatedAt":1}\n' \
  "$T7/staged" "$T7/state/backup/700/backup.app" "$T7/target" > "$T7/state/state.json"
"$BIN" recover --state-dir "$T7/state"
[ "$(cat "$T7/target/version.txt")" = "OLD-700" ]
grep -q '"phase":"idle"' "$T7/state/state.json"
grep -q '"currentBuild":700' "$T7/state/state.json"
grep -q '"badBuilds":\[\]' "$T7/state/state.json"
echo "E2E 4g PASS: post-swap/pre-rename Swapping crash recovered OLD-700 from staged without blacklisting 701"

# 4h. Interrupted RollingBack AFTER rollback swap already restored OLD-750 to target -> recover must NOT double-swap!
T8="$work/e2e-double-swap-guard"
mkdir -p "$T8/target" "$T8/state/backup/750/backup.app"
printf 'OLD-750' > "$T8/target/version.txt"
printf '750\n' > "$T8/target/.updater-build"
printf 'BAD-751' > "$T8/state/backup/750/backup.app/version.txt"
printf '751\n' > "$T8/state/backup/750/backup.app/.updater-build"
printf '{"schemaVersion":1,"phase":"rolling_back","currentBuild":750,"previousBuild":750,"pendingBuild":0,"trialBuild":751,"trialNonce":"","trialPid":0,"trialAttempts":1,"maxTrialAttempts":2,"stagedPath":"","backupPath":"%s","targetPath":"%s","badBuilds":[751],"lastError":"crashed","updatedAt":1}\n' \
  "$T8/state/backup/750/backup.app" "$T8/target" > "$T8/state/state.json"
"$BIN" recover --state-dir "$T8/state"
[ "$(cat "$T8/target/version.txt")" = "OLD-750" ]
[ ! -d "$T8/state/backup/750/backup.app" ]
grep -q '"phase":"idle"' "$T8/state/state.json"
echo "E2E 4h PASS: interrupted RollingBack after swap did not double-swap BAD back"

# 4i. (R4 + Astra #5) commit-health rejects missing nonce during watched trial (trialPid > 0)
T9="$work/e2e-commit-guard"
mkdir -p "$T9/state"
printf '{"schemaVersion":1,"phase":"trial","currentBuild":800,"previousBuild":800,"pendingBuild":0,"trialBuild":801,"trialNonce":"secret-nonce","trialPid":%s,"trialAttempts":1,"maxTrialAttempts":2,"stagedPath":"","backupPath":"","targetPath":"","badBuilds":[],"lastError":"","updatedAt":1}\n' \
  "$$" > "$T9/state/state.json"
if STILLFAIL_UPDATER_NONCE="" "$BIN" commit-health --state-dir "$T9/state" --build 801 2>/dev/null; then
  echo "FAIL: commit-health should reject missing nonce during watched trial" >&2
  exit 1
fi
STILLFAIL_UPDATER_NONCE="secret-nonce" "$BIN" commit-health --state-dir "$T9/state" --build 801
grep -q '"phase":"committed"' "$T9/state/state.json"
echo "E2E 4i PASS: commit-health enforces nonce during watched trial and accepts env nonce + ppid"

# 4j. (R5) Concurrent double launch-slot during active Trial MUST NOT clobber nonce or quarantine healthy build!
T10="$work/e2e-concurrent-slot"
mkdir -p "$T10/releases/850" "$T10/releases/851" "$T10/state"
cat > "$T10/releases/851/app" <<EOF
#!/bin/sh
sleep 0.3
"$BIN" commit-health --state-dir "$T10/state" --build 851
sleep 0.5
EOF
chmod +x "$T10/releases/851/app"
printf 'build=851\nsha256=test\n' > "$T10/releases/851/.updater-slot-verified"
printf '{"schemaVersion":1,"phase":"staged","currentBuild":850,"previousBuild":0,"pendingBuild":851,"trialBuild":0,"trialNonce":"","trialPid":0,"trialAttempts":0,"maxTrialAttempts":2,"stagedPath":"%s","stagedSha256":"test","backupPath":"","targetPath":"","badBuilds":[],"lastError":"","updatedAt":1}\n' \
  "$T10/releases/851" > "$T10/state/state.json"
"$BIN" launch-slot --root "$T10" --state-dir "$T10/state" --exe app --health-timeout-ms 4000 &
P1=$!
sleep 0.08
"$BIN" launch-slot --root "$T10" --state-dir "$T10/state" --exe app --health-timeout-ms 4000 &
P2=$!
wait "$P1"
wait "$P2"
grep -q '"phase":"committed"' "$T10/state/state.json"
grep -q '"currentBuild":851' "$T10/state/state.json"
grep -q '"badBuilds":\[\]' "$T10/state/state.json"
echo "E2E 4j PASS: concurrent double launch-slot preserved active trial nonce and committed build 851"

# 4k. (Astra #6) Corrupt state.json falls back strictly to lkg.json (never boots unverified highest slot 901)
T11="$work/e2e-corrupt-state"
mkdir -p "$T11/releases/900" "$T11/releases/901" "$T11/state"
cat > "$T11/releases/900/app" <<EOF
#!/bin/sh
echo "booted-lkg-900" > "$T11/booted.txt.tmp" && mv "$T11/booted.txt.tmp" "$T11/booted.txt"
EOF
cat > "$T11/releases/901/app" <<EOF
#!/bin/sh
echo "booted-bad-901" > "$T11/booted.txt.tmp" && mv "$T11/booted.txt.tmp" "$T11/booted.txt"
EOF
chmod +x "$T11/releases/900/app" "$T11/releases/901/app"
printf '{"build":900,"updatedAt":1}\n' > "$T11/state/lkg.json"
printf '{CORRUPT JSON' > "$T11/state/state.json"
"$BIN" launch-slot --root "$T11" --state-dir "$T11/state" --exe app
wait_file_eq "$T11/booted.txt" "booted-lkg-900" 10 0.05
echo "E2E 4k PASS: corrupt state.json booted lkg.json build 900 instead of unverified highest slot 901"

# 4l. (R7 + Astra #6/#7) Quit-time update preserved by recover, ambiguous missing-target rejected, missing state.json consults lkg.json
T12="$work/e2e-quit-recover"
mkdir -p "$T12/target" "$T12/staged" "$T12/state"
printf 'OLD-1000' > "$T12/target/version.txt"
printf 'NEW-1001' > "$T12/staged/version.txt"
"$BIN" apply-mac --target "$T12/target" --staged "$T12/staged" --state-dir "$T12/state" \
  --build 1001 --prev-build 1000 --reopen 0 --skip-mac-bundle-check 1
# Running recover before cold launch MUST NOT roll back or quarantine 1001!
"$BIN" recover --state-dir "$T12/state"
[ "$(cat "$T12/target/version.txt")" = "NEW-1001" ]
grep -q '"phase":"trial"' "$T12/state/state.json"
grep -q '"badBuilds":\[\]' "$T12/state/state.json"
# Cold launch commit-health with --allow-cold-commit commits cleanly
"$BIN" commit-health --state-dir "$T12/state" --build 1001 --allow-cold-commit
grep -q '"phase":"committed"' "$T12/state/state.json"
grep -q '"currentBuild":1001' "$T12/state/state.json"

# Ambiguous missing-target where ONLY candidate B sits in staged MUST fail recover (never rename B into target!)
T13="$work/e2e-ambiguous-missing-target"
mkdir -p "$T13/staged" "$T13/state"
printf 'BAD-1051' > "$T13/staged/version.txt"
printf '1051\n' > "$T13/staged/.updater-build"
printf '{"schemaVersion":1,"phase":"swapping","currentBuild":1050,"previousBuild":1050,"pendingBuild":1051,"trialBuild":1051,"trialNonce":"","trialPid":0,"trialAttempts":0,"maxTrialAttempts":2,"stagedPath":"%s","backupPath":"%s","targetPath":"%s","badBuilds":[],"lastError":"","updatedAt":1}\n' \
  "$T13/staged" "$T13/state/backup/1050/backup.app" "$T13/target" > "$T13/state/state.json"
if "$BIN" recover --state-dir "$T13/state" 2>/dev/null; then
  echo "FAIL: recover must reject ambiguous missing-target with only candidate B in staged" >&2
  exit 1
fi
[ ! -e "$T13/target" ]
grep -q '"phase":"swapping"' "$T13/state/state.json"

# Missing state.json with existing lkg.json MUST boot LKG 1100 (NOT higher unverified slot 1101!)
T14="$work/e2e-missing-state-lkg"
mkdir -p "$T14/releases/1100" "$T14/releases/1101" "$T14/state"
cat > "$T14/releases/1100/app" <<EOF
#!/bin/sh
echo "booted-lkg-1100" > "$T14/booted.txt.tmp" && mv "$T14/booted.txt.tmp" "$T14/booted.txt"
EOF
cat > "$T14/releases/1101/app" <<EOF
#!/bin/sh
echo "booted-unverified-1101" > "$T14/booted.txt.tmp" && mv "$T14/booted.txt.tmp" "$T14/booted.txt"
EOF
chmod +x "$T14/releases/1100/app" "$T14/releases/1101/app"
printf '{"build":1100,"updatedAt":1}\n' > "$T14/state/lkg.json"
"$BIN" launch-slot --root "$T14" --state-dir "$T14/state" --exe app
wait_file_eq "$T14/booted.txt" "booted-lkg-1100" 10 0.05
# Unverified staged slot (missing .updater-slot-verified) MUST be cleared instead of launched!
printf '{"schemaVersion":1,"phase":"staged","currentBuild":1100,"previousBuild":0,"pendingBuild":1101,"trialBuild":0,"trialNonce":"","trialPid":0,"trialAttempts":0,"maxTrialAttempts":2,"stagedPath":"%s","backupPath":"","targetPath":"","badBuilds":[],"lastError":"","updatedAt":2}\n' \
  "$T14/releases/1101" > "$T14/state/state.json"
rm -f "$T14/booted.txt"
"$BIN" launch-slot --root "$T14" --state-dir "$T14/state" --exe app
wait_file_eq "$T14/booted.txt" "booted-lkg-1100" 10 0.05
grep -q '"phase":"idle"' "$T14/state/state.json"
# Cold-launch quit-time update watchdog: process exits before commit-health -> rolls back & relaunches old!
T12B="$work/e2e-cold-watch"
mkdir -p "$T12B/target" "$T12B/staged" "$T12B/state"
printf 'OLD-1020' > "$T12B/target/version.txt"
printf 'BAD-1021' > "$T12B/staged/version.txt"
"$BIN" apply-mac --target "$T12B/target" --staged "$T12B/staged" --state-dir "$T12B/state" \
  --build 1021 --prev-build 1020 --reopen 0 --skip-mac-bundle-check 1
cat > "$T12B/relaunch.sh" <<EOF
#!/bin/sh
cat "$T12B/target/version.txt" > "$T12B/relaunched.txt.tmp" && mv "$T12B/relaunched.txt.tmp" "$T12B/relaunched.txt"
EOF
chmod +x "$T12B/relaunch.sh"
sh -c 'exit 1' &
COLD_PID=$!
wait "$COLD_PID" || true
"$BIN" recover --state-dir "$T12B/state" --watch-cold-pid "$COLD_PID" --health-timeout-ms 3000 --launch-cmd "$T12B/relaunch.sh"
[ "$(cat "$T12B/target/version.txt")" = "OLD-1020" ]
grep -q '"currentBuild":1020' "$T12B/state/state.json"
grep -q '"badBuilds":\[1021\]' "$T12B/state/state.json"
wait_file_eq "$T12B/relaunched.txt" "OLD-1020" 20 0.05

echo "E2E 4l PASS: quit-time recover guard, cold-launch watchdog, ambiguous missing-target refusal, missing-state LKG fallback, and unverified slot rejection verified"

# 4n. Preflight --accept-file handshake, badBuilds rejection, commit-health --bundle-path binding, and recover caller handoff + reopen
T16="$work/e2e-handshake-recover"
mkdir -p "$T16/apps/target" "$T16/staged" "$T16/state"
printf 'OLD-1300' > "$T16/apps/target/version.txt"
printf 'NEW-1301' > "$T16/staged/version.txt"
printf '{"schemaVersion":1,"phase":"idle","currentBuild":1300,"previousBuild":0,"pendingBuild":0,"trialBuild":0,"trialNonce":"","trialPid":0,"trialAttempts":0,"maxTrialAttempts":2,"stagedPath":"","backupPath":"","targetPath":"","badBuilds":[1301],"lastError":"","updatedAt":1}\n' > "$T16/state/state.json"
# Quarantined build MUST NOT create --accept-file and must fail preflight cleanly!
if "$BIN" apply-mac --target "$T16/apps/target" --staged "$T16/staged" --state-dir "$T16/state" \
  --build 1301 --prev-build 1300 --reopen 1 --skip-mac-bundle-check 1 --accept-file "$T16/accept-bad" 2>/dev/null; then
  echo "FAIL: apply-mac must reject quarantined build 1301" >&2
  exit 1
fi
[ ! -f "$T16/accept-bad" ]
# Build 1302 passes preflight -> writes --accept-file BEFORE waiting on --wait-pid, swaps, commits!
cat > "$T16/launch1302.sh" <<EOF
#!/bin/sh
"$BIN" commit-health --state-dir "$T16/state" --build 1302 --bundle-path "$T16/apps/target" --skip-mac-bundle-check 1
sleep 1
EOF
chmod +x "$T16/launch1302.sh"
"$BIN" apply-mac --target "$T16/apps/target" --staged "$T16/staged" --state-dir "$T16/state" \
  --build 1302 --prev-build 1300 --reopen 1 --skip-mac-bundle-check 1 \
  --accept-file "$T16/accept-ok" --launch-cmd "$T16/launch1302.sh"
[ -f "$T16/accept-ok" ]
grep -q '"phase":"committed"' "$T16/state/state.json"
# Mismatched --bundle-path MUST be rejected by commit-health during Trial!
printf '{"schemaVersion":1,"phase":"trial","currentBuild":1302,"previousBuild":1302,"pendingBuild":0,"trialBuild":1303,"trialNonce":"n-1303","trialPid":0,"trialAttempts":1,"maxTrialAttempts":2,"stagedPath":"","backupPath":"","targetPath":"%s","badBuilds":[],"lastError":"","updatedAt":1}\n' \
  "$T16/apps/target" > "$T16/state/state.json"
if "$BIN" commit-health --state-dir "$T16/state" --build 1303 --nonce "n-1303" --bundle-path "$T16/other-copy" --skip-mac-bundle-check 1 2>/dev/null; then
  echo "FAIL: commit-health must reject mismatched --bundle-path" >&2
  exit 1
fi
# Interrupted Swapping with candidate on disk + caller-pid handoff -> writes accept-file, restores OLD, relaunches OLD!
T16R="$work/e2e-recover-handoff"
mkdir -p "$T16R/target" "$T16R/staged" "$T16R/state"
printf 'CAND-1401' > "$T16R/target/version.txt"
printf '1401\n' > "$T16R/target/.updater-build"
printf 'GOOD-1400' > "$T16R/staged/version.txt"
printf '1400\n' > "$T16R/staged/.updater-build"
printf '{"schemaVersion":1,"phase":"swapping","currentBuild":1400,"previousBuild":1400,"pendingBuild":1401,"trialBuild":1401,"trialNonce":"","trialPid":0,"trialAttempts":0,"maxTrialAttempts":2,"stagedPath":"%s","backupPath":"%s","targetPath":"%s","badBuilds":[],"lastError":"","updatedAt":1}\n' \
  "$T16R/staged" "$T16R/state/backup/1400/backup.app" "$T16R/target" > "$T16R/state/state.json"
cat > "$T16R/reopen.sh" <<EOF
#!/bin/sh
cat "$T16R/target/version.txt" > "$T16R/reopened.txt.tmp" && mv "$T16R/reopened.txt.tmp" "$T16R/reopened.txt"
EOF
chmod +x "$T16R/reopen.sh"
sh -c 'while [ ! -f "'"$T16R"'/rec-accept" ]; do sleep 0.02; done; exit 0' &
CALLER_PID=$!
"$BIN" recover --state-dir "$T16R/state" --caller-pid "$CALLER_PID" --reopen 1 \
  --accept-file "$T16R/rec-accept" --skip-mac-bundle-check 1 --launch-cmd "$T16R/reopen.sh"
wait "$CALLER_PID" || true
[ -f "$T16R/rec-accept" ]
[ "$(cat "$T16R/target/version.txt")" = "GOOD-1400" ]
wait_file_eq "$T16R/reopened.txt" "GOOD-1400" 20 0.05
echo "E2E 4n PASS: accept-file preflight handshake, bundle-path binding, and recover caller handoff + reopen verified"

# 4m. macOS real NSWorkspace production path (no --launch-cmd): pre-check-in commit AND pre-check-in hang termination + rollback
if [ "$(uname -s)" = "Darwin" ] && [ "$(launchctl managername 2>/dev/null || true)" = "Aqua" ]; then
  T15="$work/e2e-mac-nsworkspace"
  mkdir -p "$T15/Old.app/Contents/MacOS" "$T15/NewCommit.app/Contents/MacOS" "$T15/NewHang.app/Contents/MacOS" "$T15/state1" "$T15/state2"
  make_mac_plist() {
    cat > "$1/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>fail.still.updater.e2etest</string>
  <key>CFBundleName</key><string>UpdaterE2E</string>
  <key>CFBundleVersion</key><string>$2</string>
  <key>CFBundleExecutable</key><string>stillfail</string>
  <key>LSMinimumSystemVersion</key><string>12.0</string>
  <key>LSBackgroundOnly</key><true/>
</dict></plist>
PLIST
  }
  make_mac_plist "$T15/Old.app" 1200
  make_mac_plist "$T15/NewCommit.app" 1201
  make_mac_plist "$T15/NewHang.app" 1202
  # Tiny Mach-O binaries (no AppKit check-in -> exercises NSWorkspace timeout/pending path directly!)
  cat > "$T15/old.c" <<'EOF'
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>
int main(void) {
  const char *f = getenv("TEST_OLD_MARKER");
  if (f) {
    char tmp[1024];
    int n = snprintf(tmp, sizeof tmp, "%s.tmp", f);
    if (n > 0 && (size_t)n < sizeof tmp) {
      FILE *fp = fopen(tmp, "w");
      if (fp) { fprintf(fp, "old-1200\n"); fclose(fp); rename(tmp, f); }
    }
  }
  return 0;
}
EOF
  cat > "$T15/commit.c" <<EOF
#include <stdlib.h>
#include <unistd.h>
#include <sys/wait.h>
int main(void) {
  const char *sd = getenv("STILLFAIL_UPDATER_STATE_DIR");
  if (sd) {
    pid_t p = fork();
    if (p == 0) {
      execl("$BIN", "$BIN", "commit-health", "--state-dir", sd, "--build", "1201", (char *)NULL);
      _exit(127);
    }
    int st = 0; waitpid(p, &st, 0);
  }
  sleep(3);
  return 0;
}
EOF
  cat > "$T15/hang.c" <<EOF
#include <stdio.h>
#include <unistd.h>
int main(void) {
  FILE *fp = fopen("$T15/hang.pid.tmp", "w");
  if (fp) { fprintf(fp, "%d\n", (int)getpid()); fclose(fp); rename("$T15/hang.pid.tmp", "$T15/hang.pid"); }
  sleep(30);
  return 0;
}
EOF
  cc -O2 "$T15/old.c" -o "$T15/Old.app/Contents/MacOS/stillfail"
  cc -O2 "$T15/commit.c" -o "$T15/NewCommit.app/Contents/MacOS/stillfail"
  cc -O2 "$T15/hang.c" -o "$T15/NewHang.app/Contents/MacOS/stillfail"
  codesign --force --deep -s - "$T15/Old.app" "$T15/NewCommit.app" "$T15/NewHang.app" 2>/dev/null

  # Case 1: Pre-check-in commit (NSWorkspace open times out -> pending -> health receipt commits cleanly!)
  cp -a "$T15/Old.app" "$T15/Target1.app"
  "$BIN" apply-mac --target "$T15/Target1.app" --staged "$T15/NewCommit.app" --state-dir "$T15/state1" \
    --build 1201 --prev-build 1200 --reopen 1 --health-timeout-ms 3000 --require-signed 0
  grep -q '"phase":"committed"' "$T15/state1/state.json"
  grep -q '"currentBuild":1201' "$T15/state1/state.json"

  # Case 2: Pre-check-in hang (NSWorkspace open times out -> health times out -> bundle process killed -> rolled back to 1200!)
  cp -a "$T15/Old.app" "$T15/Target2.app"
  if TEST_OLD_MARKER="$T15/old_ran.txt" "$BIN" apply-mac --target "$T15/Target2.app" --staged "$T15/NewHang.app" \
    --state-dir "$T15/state2" --build 1202 --prev-build 1200 --reopen 1 --health-timeout-ms 2500 --require-signed 0; then
    echo "FAIL: apply-mac should roll back hung pre-check-in macOS bundle" >&2
    exit 1
  fi
  grep -q '"currentBuild":1200' "$T15/state2/state.json"
  grep -q '"badBuilds":\[1202\]' "$T15/state2/state.json"
  [ -f "$T15/hang.pid" ]
  HPID="$(cat "$T15/hang.pid")"
  if kill -0 "$HPID" 2>/dev/null; then
    echo "FAIL: hung pre-check-in macOS process $HPID survived rollback" >&2
    kill -9 "$HPID" 2>/dev/null || true
    exit 1
  fi
  wait_file_grep "$T15/old_ran.txt" 'old-1200' 20 0.1
  echo "E2E 4m PASS: macOS NSWorkspace pre-check-in commit & pre-check-in hang termination + rollback + old relaunch verified"

  echo "=== [4p] macOS E2E: post-accept running-bundle grace window (transient child vs persistent Dock reopen) ==="
  T17="$work/e2e-mac-grace"
  mkdir -p "$T17"
  cp -a "$T15/Old.app" "$T17/TargetGraceOk.app"
  cp -a "$T15/Target1.app" "$T17/NewGraceOk.app"
  # Spawn a transient process inside TargetGraceOk.app that exits after ~0.4s (simulating MBUI_WINDOW_OF child)
  cat > "$T17/transient.c" <<EOF
#include <unistd.h>
int main(void) { usleep(800000); return 0; }
EOF
  cc -O2 "$T17/transient.c" -o "$T17/TargetGraceOk.app/Contents/MacOS/child_win"
  "$T17/TargetGraceOk.app/Contents/MacOS/child_win" &
  CHILD_PID=$!
  "$BIN" apply-mac --target "$T17/TargetGraceOk.app" --staged "$T17/NewGraceOk.app" --state-dir "$T17/state_ok" \
    --build 1201 --prev-build 1200 --reopen 1 --health-timeout-ms 4000 --require-signed 0
  wait "$CHILD_PID" 2>/dev/null || true
  grep -q '"phase":"committed"' "$T17/state_ok/state.json"
  grep -q '"currentBuild":1201' "$T17/state_ok/state.json"

  # Persistent process inside TargetGraceBusy.app outlives 3s grace -> apply-mac aborts safely, target untouched
  cp -a "$T15/Old.app" "$T17/TargetGraceBusy.app"
  cp -a "$T15/Target1.app" "$T17/NewGraceBusy.app"
  cat > "$T17/busy.c" <<EOF
#include <unistd.h>
int main(void) { sleep(20); return 0; }
EOF
  cc -O2 "$T17/busy.c" -o "$T17/TargetGraceBusy.app/Contents/MacOS/reopened"
  "$T17/TargetGraceBusy.app/Contents/MacOS/reopened" &
  BUSY_PID=$!
  ACCEPT_BUSY="$T17/accept-busy"
  if "$BIN" apply-mac --target "$T17/TargetGraceBusy.app" --staged "$T17/NewGraceBusy.app" --state-dir "$T17/state_busy" \
    --build 1201 --prev-build 1200 --reopen 1 --health-timeout-ms 3000 --require-signed 0 --accept-file "$ACCEPT_BUSY"; then
    kill "$BUSY_PID" 2>/dev/null || true
    echo "FAIL: apply-mac should abort when another process remains running inside target after 3s grace" >&2
    exit 1
  fi
  kill "$BUSY_PID" 2>/dev/null || true
  wait "$BUSY_PID" 2>/dev/null || true
  [ -f "$ACCEPT_BUSY" ]
  grep -q '1200' "$T17/TargetGraceBusy.app/Contents/Info.plist"
  echo "E2E 4p PASS: post-accept 3s grace window waits for transient child windows and aborts safely on persistent bundle processes"
fi

echo "=== [4o] E2E: post-swap Trial WAL write failure rolls back immediately and relaunches old build ==="
T16="$work/e2e-post-swap-wal-fail"
mkdir -p "$T16/Target.app" "$T16/Staged.app" "$T16/state"
echo "1400" > "$T16/Target.app/.updater-build"
echo "1401" > "$T16/Staged.app/.updater-build"
cat > "$T16/launch1400.sh" <<EOF
#!/bin/sh
echo "relaunched-\$(cat "$T16/Target.app/.updater-build")" > "$T16/relaunched.txt.tmp" && mv "$T16/relaunched.txt.tmp" "$T16/relaunched.txt"
EOF
chmod +x "$T16/launch1400.sh"
if STILLFAIL_UPDATER_TEST_FAIL_TRIAL_SAVE=1 "$BIN" apply-mac \
  --target "$T16/Target.app" --staged "$T16/Staged.app" --state-dir "$T16/state" \
  --build 1401 --prev-build 1400 --reopen 1 --skip-mac-bundle-check 1 --require-signed 0 \
  --launch-cmd "$T16/launch1400.sh"; then
  echo "FAIL: apply-mac should return non-zero on post-swap Trial WAL write failure" >&2
  exit 1
fi
[ "$(cat "$T16/Target.app/.updater-build")" = "1400" ]
wait_file_grep "$T16/relaunched.txt" 'relaunched-1400' 20 0.05
grep -q '"currentBuild":1400' "$T16/state/state.json"
echo "E2E 4o PASS: post-swap Trial WAL failure rolled back to 1400 and relaunched previous build"

echo "=== [4q] E2E: stage-slot + launch-slot --wait-pid (happy commit + GC, crash rollback, quarantine rejection) ==="
T18="$work/e2e-stage-slot"
mkdir -p "$T18/root/releases/1499" "$T18/root/releases/1500" "$T18/root/releases/1501" "$T18/state"
cat > "$T18/root/releases/1500/app" <<EOF
#!/bin/sh
echo "ran-1500" >> "$T18/ran.log"
EOF
cat > "$T18/root/releases/1501/app" <<EOF
#!/bin/sh
echo "ran-1501" >> "$T18/ran.log"
"$BIN" commit-health --state-dir "$T18/state" --build 1501
sleep 1
EOF
chmod +x "$T18/root/releases/1500/app" "$T18/root/releases/1501/app"

# Fresh install 1500 -> Idle + LKG
"$BIN" stage-slot --root "$T18/root" --state-dir "$T18/state" --build 1500 --exe app
grep -q '"currentBuild":1500' "$T18/state/state.json"
grep -q '"build":1500' "$T18/state/lkg.json"
[ -f "$T18/root/releases/1500/.updater-slot-verified" ]

# Stage 1501 over 1500, wait for old pid to exit, commit health, GC older 1499 while keeping previous 1500
"$BIN" stage-slot --root "$T18/root" --state-dir "$T18/state" --build 1501 --exe app
grep -q '"phase":"staged"' "$T18/state/state.json"
OLD_APP_PID=$(sh -c 'sleep 0.2 >/dev/null 2>&1 & echo $!')
"$BIN" launch-slot --root "$T18/root" --state-dir "$T18/state" --exe app --wait-pid "$OLD_APP_PID" --health-timeout-ms 4000
grep -q '"phase":"committed"' "$T18/state/state.json"
grep -q '"currentBuild":1501' "$T18/state/state.json"
grep -q '"build":1501' "$T18/state/lkg.json"
[ -d "$T18/root/releases/1500" ]
[ ! -d "$T18/root/releases/1499" ]

# Stage crashing 1502 over 1501 -> launch-slot rolls back to 1501, quarantines 1502, and subsequent stage-slot rejects 1502
mkdir -p "$T18/root/releases/1502"
cat > "$T18/root/releases/1502/app" <<EOF
#!/bin/sh
echo "crash-1502" >> "$T18/ran.log"
exit 1
EOF
chmod +x "$T18/root/releases/1502/app"
"$BIN" stage-slot --root "$T18/root" --state-dir "$T18/state" --build 1502 --exe app
"$BIN" launch-slot --root "$T18/root" --state-dir "$T18/state" --exe app --health-timeout-ms 2000
grep -q '"currentBuild":1501' "$T18/state/state.json"
grep -q '"badBuilds":\[1502\]' "$T18/state/state.json"
if "$BIN" stage-slot --root "$T18/root" --state-dir "$T18/state" --build 1502 --exe app 2>/dev/null; then
  echo "FAIL: stage-slot must reject quarantined build 1502" >&2
  exit 1
fi
echo "E2E 4q PASS: stage-slot + launch-slot --wait-pid happy commit, GC, rollback, and quarantine verified"

if [ "$(uname -s)" = "Linux" ] && [ -f "$ROOT/pion/app/linux/install.sh" ]; then
  echo "=== [4r] Linux E2E: pion/app/linux/install.sh rollbackable legacy migration -> immutable slots -> rollback + quarantine + reinstall ==="
  T19="$work/e2e-linux-install"
  XDG_TEST="$T19/xdg"
  mkdir -p "$XDG_TEST/fail.still.mbui/app" "$T19/pkg200" "$T19/pkg201" "$T19/pkg202"
  # Simulate working legacy flat install 199
  printf '#!/bin/sh\necho ran-199 >> "%s/ran.log"\n' "$T19" > "$XDG_TEST/fail.still.mbui/app/stillfail"
  chmod +x "$XDG_TEST/fail.still.mbui/app/stillfail"
  printf '0.1.199\n' > "$XDG_TEST/fail.still.mbui/app/VERSION"

  make_linux_pkg() {
    dir="$1"; ver="$2"; body="$3"
    cp "$ROOT/pion/app/linux/install.sh" "$dir/install.sh"
    cp "$BIN" "$dir/stillfail-updater"
    chmod +x "$dir/install.sh" "$dir/stillfail-updater"
    printf '%s\n' "$body" > "$dir/stillfail"
    chmod +x "$dir/stillfail"
    printf 'stub-so\n' > "$dir/libstub.so"
    printf 'stub-hbc\n' > "$dir/core.hbc"
    printf 'stub-png\n' > "$dir/icon.png"
    printf '0.1.%s\n' "$ver" > "$dir/VERSION"
  }
  # 200 crashes on first migration -> must roll back to preserved legacy slot 199 and quarantine 200!
  make_linux_pkg "$T19/pkg200" 200 "$(printf '#!/bin/sh\necho crash-200 >> "%s/ran.log"\nexit 1' "$T19")"
  make_linux_pkg "$T19/pkg201" 201 "$(printf '#!/bin/sh\necho ran-201 >> "%s/ran.log"\n"%s/fail.still.mbui/stillfail-updater" commit-health --state-dir "%s/fail.still.mbui/updater" --build 201\nsleep 1' "$T19" "$XDG_TEST" "$XDG_TEST")"
  make_linux_pkg "$T19/pkg202" 202 "$(printf '#!/bin/sh\necho crash-202 >> "%s/ran.log"\nexit 1' "$T19")"

  # 1. Crashing first-time migration from legacy flat 199 -> 200 MUST preserve 199, roll back to 199, and quarantine 200
  XDG_DATA_HOME="$XDG_TEST" sh "$T19/pkg200/install.sh" >/dev/null
  [ -x "$XDG_TEST/fail.still.mbui/releases/199/stillfail" ]
  [ -f "$XDG_TEST/fail.still.mbui/releases/199/.updater-slot-verified" ]
  [ -f "$XDG_TEST/fail.still.mbui/releases/200/.updater-slot-verified" ]
  [ -f "$XDG_TEST/fail.still.mbui/app/.updater-wrapper" ]
  grep -q 'launch-slot' "$XDG_TEST/applications/fail.still.mbui.desktop"
  grep -q '"phase":"staged"' "$XDG_TEST/fail.still.mbui/updater/state.json"
  grep -q '"currentBuild":199' "$XDG_TEST/fail.still.mbui/updater/state.json"
  grep -q '"build":199' "$XDG_TEST/fail.still.mbui/updater/lkg.json"
  "$XDG_TEST/fail.still.mbui/stillfail-updater" launch-slot --root "$XDG_TEST/fail.still.mbui" \
    --state-dir "$XDG_TEST/fail.still.mbui/updater" --exe stillfail --health-timeout-ms 2000
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do grep -q 'ran-199' "$T19/ran.log" 2>/dev/null && break; sleep 0.05; done
  grep -q 'ran-199' "$T19/ran.log"
  grep -q '"currentBuild":199' "$XDG_TEST/fail.still.mbui/updater/state.json"
  grep -q '"badBuilds":\[200\]' "$XDG_TEST/fail.still.mbui/updater/state.json"
  if XDG_DATA_HOME="$XDG_TEST" sh "$T19/pkg200/install.sh" >/dev/null 2>&1; then
    echo "FAIL: install.sh must refuse quarantined first-migration build 200" >&2
    exit 1
  fi

  # 2. Upgrade 199 -> 201 (healthy commit via clean-env wrapper simulating autostart, GC older 198 + dead staging while keeping 199)
  mkdir -p "$XDG_TEST/fail.still.mbui/releases/198" "$XDG_TEST/fail.still.mbui/releases/198.staging.999999"
  XDG_DATA_HOME="$XDG_TEST" sh "$T19/pkg201/install.sh" >/dev/null
  grep -q '"phase":"staged"' "$XDG_TEST/fail.still.mbui/updater/state.json"
  [ -d "$XDG_TEST/fail.still.mbui/releases/199" ]
  grep -q 'export MBUI_APP_ID=' "$XDG_TEST/fail.still.mbui/app/stillfail"
  env -i PATH="$PATH" HOME="$HOME" "$XDG_TEST/fail.still.mbui/app/stillfail"
  grep -q '"phase":"committed"' "$XDG_TEST/fail.still.mbui/updater/state.json"
  grep -q '"currentBuild":201' "$XDG_TEST/fail.still.mbui/updater/state.json"
  [ -d "$XDG_TEST/fail.still.mbui/releases/199" ]
  [ ! -d "$XDG_TEST/fail.still.mbui/releases/198" ]
  [ ! -d "$XDG_TEST/fail.still.mbui/releases/198.staging.999999" ]

  # 2b. Same-build repair: deleting `core.hbc` inside active slot 201 and reinstalling 201 restores `core.hbc`
  rm -f "$XDG_TEST/fail.still.mbui/releases/201/core.hbc"
  XDG_DATA_HOME="$XDG_TEST" sh "$T19/pkg201/install.sh" >/dev/null
  [ -f "$XDG_TEST/fail.still.mbui/releases/201/core.hbc" ]

  # 3. Upgrade 201 -> 202 (crashing build -> rollback to 201 + quarantine 202 -> install.sh refuses 202)
  XDG_DATA_HOME="$XDG_TEST" sh "$T19/pkg202/install.sh" >/dev/null
  "$XDG_TEST/fail.still.mbui/stillfail-updater" launch-slot --root "$XDG_TEST/fail.still.mbui" \
    --state-dir "$XDG_TEST/fail.still.mbui/updater" --exe stillfail --health-timeout-ms 2000
  grep -q '"currentBuild":201' "$XDG_TEST/fail.still.mbui/updater/state.json"
  grep -q '"badBuilds":\[200,202\]' "$XDG_TEST/fail.still.mbui/updater/state.json"
  if XDG_DATA_HOME="$XDG_TEST" sh "$T19/pkg202/install.sh" >/dev/null 2>&1; then
    echo "FAIL: install.sh must refuse quarantined build 202" >&2
    exit 1
  fi

  # 4. Reinstall after wiping releases/ (simulating uninstall+reinstall): resets cleanly without broken rollback target while keeping badBuilds
  rm -rf "$XDG_TEST/fail.still.mbui/releases"
  XDG_DATA_HOME="$XDG_TEST" sh "$T19/pkg201/install.sh" >/dev/null
  grep -q '"phase":"idle"' "$XDG_TEST/fail.still.mbui/updater/state.json"
  grep -q '"currentBuild":201' "$XDG_TEST/fail.still.mbui/updater/state.json"
  if XDG_DATA_HOME="$XDG_TEST" sh "$T19/pkg202/install.sh" >/dev/null 2>&1; then
    echo "FAIL: reinstall must preserve badBuilds quarantine for 202" >&2
    exit 1
  fi

  # 5. Stale state.json (pointing to deleted slot 205) + legacy flat 199 -> install.sh still respects --prev-build 199 for rollback
  T19B="$work/e2e-linux-stale-state"
  mkdir -p "$T19B/xdg/fail.still.mbui/app" "$T19B/xdg/fail.still.mbui/updater"
  printf '#!/bin/sh\necho ran-199-stale >> "%s/ran.log"\n' "$T19B" > "$T19B/xdg/fail.still.mbui/app/stillfail"
  chmod +x "$T19B/xdg/fail.still.mbui/app/stillfail"
  printf '0.1.199\n' > "$T19B/xdg/fail.still.mbui/app/VERSION"
  printf '{"schemaVersion":1,"phase":"committed","currentBuild":205,"previousBuild":0,"pendingBuild":0,"trialBuild":0,"trialNonce":"","trialPid":0,"trialAttempts":0,"maxTrialAttempts":2,"stagedPath":"","stagedSha256":"","backupPath":"","targetPath":"","badBuilds":[],"lastError":"","updatedAt":1}\n' > "$T19B/xdg/fail.still.mbui/updater/state.json"
  XDG_DATA_HOME="$T19B/xdg" sh "$T19/pkg202/install.sh" >/dev/null
  grep -q '"phase":"staged"' "$T19B/xdg/fail.still.mbui/updater/state.json"
  grep -q '"currentBuild":199' "$T19B/xdg/fail.still.mbui/updater/state.json"
  grep -q '"build":199' "$T19B/xdg/fail.still.mbui/updater/lkg.json"
  "$T19B/xdg/fail.still.mbui/stillfail-updater" launch-slot --root "$T19B/xdg/fail.still.mbui" \
    --state-dir "$T19B/xdg/fail.still.mbui/updater" --exe stillfail --health-timeout-ms 2000
  grep -q '"currentBuild":199' "$T19B/xdg/fail.still.mbui/updater/state.json"
  grep -q '"badBuilds":\[202\]' "$T19B/xdg/fail.still.mbui/updater/state.json"

  # 6. Pre-existing unverified partial `releases/199` dir (EVEN if it already contains an executable `stillfail`
  # without sibling `core.hbc`) during legacy flat 199 migration must be refreshed completely from the runnable flat
  # install before removing `$app`; and interrupted `.replaced-<dead_pid>` recovery must work BOTH on `launch-slot`
  # AND on `stage-slot` invoked before `launch-slot`.
  T19C="$work/e2e-linux-partial-prev"
  mkdir -p "$T19C/xdg/fail.still.mbui/app" "$T19C/xdg/fail.still.mbui/releases/199"
  printf '#!/bin/sh\n[ -f "$(dirname "$0")/core.hbc" ] || exit 42\necho ran-199-partial >> "%s/ran.log"\n' "$T19C" > "$T19C/xdg/fail.still.mbui/app/stillfail"
  chmod +x "$T19C/xdg/fail.still.mbui/app/stillfail"
  printf 'legacy-hbc-199\n' > "$T19C/xdg/fail.still.mbui/app/core.hbc"
  printf '0.1.199\n' > "$T19C/xdg/fail.still.mbui/app/VERSION"
  # Seed a partial leftover `releases/199` containing an executable stub AND a real `.updater-slot-verified` marker
  # WITHOUT `core.hbc` — migration MUST still refresh `releases/199` from the complete runnable flat `$app`.
  cp "$T19C/xdg/fail.still.mbui/app/stillfail" "$T19C/xdg/fail.still.mbui/releases/199/stillfail"
  chmod +x "$T19C/xdg/fail.still.mbui/releases/199/stillfail"
  printf 'build=199\nsha256=deadbeef\n' > "$T19C/xdg/fail.still.mbui/releases/199/.updater-slot-verified"
  XDG_DATA_HOME="$T19C/xdg" sh "$T19/pkg202/install.sh" >/dev/null
  grep -q '"phase":"staged"' "$T19C/xdg/fail.still.mbui/updater/state.json"
  grep -q '"currentBuild":199' "$T19C/xdg/fail.still.mbui/updater/state.json"
  [ -f "$T19C/xdg/fail.still.mbui/releases/199/core.hbc" ]
  [ -f "$T19C/xdg/fail.still.mbui/releases/199/.updater-slot-verified" ]
  "$T19C/xdg/fail.still.mbui/stillfail-updater" launch-slot --root "$T19C/xdg/fail.still.mbui" \
    --state-dir "$T19C/xdg/fail.still.mbui/updater" --exe stillfail --health-timeout-ms 2000
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do grep -q 'ran-199-partial' "$T19C/ran.log" 2>/dev/null && break; sleep 0.05; done
  grep -q '"currentBuild":199' "$T19C/xdg/fail.still.mbui/updater/state.json"
  grep -q '"badBuilds":\[202\]' "$T19C/xdg/fail.still.mbui/updater/state.json"
  grep -q 'ran-199-partial' "$T19C/ran.log"
  # 6b. Simulate interrupted same-build repair (`releases/199` renamed to `releases/199.replaced-999999`), then
  # run `launch-slot` directly -> restores `releases/199` before boot.
  mv "$T19C/xdg/fail.still.mbui/releases/199" "$T19C/xdg/fail.still.mbui/releases/199.replaced-999999"
  : > "$T19C/ran.log"
  "$T19C/xdg/fail.still.mbui/stillfail-updater" launch-slot --root "$T19C/xdg/fail.still.mbui" \
    --state-dir "$T19C/xdg/fail.still.mbui/updater" --exe stillfail --health-timeout-ms 2000
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do grep -q 'ran-199-partial' "$T19C/ran.log" 2>/dev/null && break; sleep 0.05; done
  [ -x "$T19C/xdg/fail.still.mbui/releases/199/stillfail" ]
  grep -q 'ran-199-partial' "$T19C/ran.log"
  # 6c. Simulate interrupted same-build repair (`releases/199` renamed to `releases/199.replaced-999998`), then
  # install a NEW crashing build 203 (`stage-slot` BEFORE `launch-slot`) -> `stage-slot` must recover `releases/199`
  # under lock first so 203 is staged over 199 (not promoted as fresh currentBuild=203), and launching 203 rolls back to 199.
  mkdir -p "$T19/pkg203"
  make_linux_pkg "$T19/pkg203" 203 "$(printf '#!/bin/sh\necho crash-203 >> "%s/ran.log"\nexit 1' "$T19C")"
  mv "$T19C/xdg/fail.still.mbui/releases/199" "$T19C/xdg/fail.still.mbui/releases/199.replaced-999998"
  : > "$T19C/ran.log"
  XDG_DATA_HOME="$T19C/xdg" sh "$T19/pkg203/install.sh" >/dev/null
  [ -x "$T19C/xdg/fail.still.mbui/releases/199/stillfail" ]
  grep -q '"phase":"staged"' "$T19C/xdg/fail.still.mbui/updater/state.json"
  grep -q '"currentBuild":199' "$T19C/xdg/fail.still.mbui/updater/state.json"
  grep -q '"pendingBuild":203' "$T19C/xdg/fail.still.mbui/updater/state.json"
  "$T19C/xdg/fail.still.mbui/stillfail-updater" launch-slot --root "$T19C/xdg/fail.still.mbui" \
    --state-dir "$T19C/xdg/fail.still.mbui/updater" --exe stillfail --health-timeout-ms 2000
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do grep -q 'ran-199-partial' "$T19C/ran.log" 2>/dev/null && break; sleep 0.05; done
  grep -q '"currentBuild":199' "$T19C/xdg/fail.still.mbui/updater/state.json"
  grep -q '"badBuilds":\[202,203\]' "$T19C/xdg/fail.still.mbui/updater/state.json"
  grep -q 'ran-199-partial' "$T19C/ran.log"
  echo "E2E 4r PASS: Linux install.sh rollbackable legacy migration, autostart wrapper env, same-build repair, stale-state & partial-prev fail-closed recovery, interrupted-replace recovery (launch & stage), rollback, and quarantine verified"
fi

echo "=== [4s] E2E: launch-slot --run-dir current (fixed path, cwd=root, rollback, live-instance deferral, repair, fallbacks) ==="
T20="$work/e2e-run-dir"
mkdir -p "$T20/root/releases/1600" "$T20/state"
T20_ROOT_REAL="$(cd "$T20/root" && pwd -P)"
make_slot_app() {
  dir="$1"; ver="$2"; mode="$3"
  mkdir -p "$dir"
  cat > "$dir/app" <<EOF
#!/bin/sh
echo "ver=$ver path=\$0 cwd=\$(pwd -P) nonce=\$STILLFAIL_UPDATER_NONCE args=\$*" >> "$T20/ran.log"
if [ "$mode" = "crash" ]; then
  exit 1
fi
if [ "$mode" = "commit" ] && [ -n "\$STILLFAIL_UPDATER_NONCE" ]; then
  "$BIN" commit-health --state-dir "$T20/state" --build $ver
  sleep 0.3
fi
EOF
  chmod +x "$dir/app"
  printf 'hbc-%s\n' "$ver" > "$dir/core.hbc"
}
make_slot_app "$T20/root/releases/1600" 1600 ok

# Invalid --run-dir names rejected with exit 2
for bad_rd in "../escape" "12345" "a/b" "a\\b" ".hidden"; do
  set +e
  "$BIN" launch-slot --root "$T20/root" --state-dir "$T20/state" --exe app --run-dir "$bad_rd" 2>/dev/null
  bad_rc=$?
  set -e
  if [ "$bad_rc" != 2 ]; then
    echo "FAIL: invalid --run-dir '$bad_rd' expected rc=2, got $bad_rc" >&2
    exit 1
  fi
done

# 1. Fresh 1600 -> materializes releases/current once, runs from releases/current/app with cwd=root; second steady launch is an idempotent no-op
"$BIN" stage-slot --root "$T20/root" --state-dir "$T20/state" --build 1600 --exe app
"$BIN" launch-slot --root "$T20/root" --state-dir "$T20/state" --exe app --run-dir current
wait_file_grep "$T20/ran.log" "ver=1600 path=$T20/root/releases/current/app cwd=$T20_ROOT_REAL nonce= args=" 30 0.05
cmp -s "$T20/root/releases/1600/.updater-slot-verified" "$T20/root/releases/current/.updater-slot-verified"
"$BIN" launch-slot --root "$T20/root" --state-dir "$T20/state" --exe app --run-dir current
mat_count="$(grep -Fc 'materialized build=1600 into current' "$T20/state/updater.log")"
[ "$mat_count" = "1" ]

# 2. Upgrade 1600 -> 1601 -> 1602 with stale temp dirs: fixed path preserved, GC keeps current + 1601, deletes 1600 + stale temps
make_slot_app "$T20/root/releases/1601" 1601 commit
"$BIN" stage-slot --root "$T20/root" --state-dir "$T20/state" --build 1601 --exe app
"$BIN" launch-slot --root "$T20/root" --state-dir "$T20/state" --exe app --run-dir current --health-timeout-ms 4000
grep -Fq '"currentBuild":1601' "$T20/state/state.json"
grep -Fq "ver=1601 path=$T20/root/releases/current/app cwd=$T20_ROOT_REAL" "$T20/ran.log"

mkdir -p "$T20/root/releases/current.staging-999999" "$T20/root/releases/current.replaced-999998"
make_slot_app "$T20/root/releases/1602" 1602 commit
"$BIN" stage-slot --root "$T20/root" --state-dir "$T20/state" --build 1602 --exe app
"$BIN" launch-slot --root "$T20/root" --state-dir "$T20/state" --exe app --run-dir current --health-timeout-ms 4000
grep -Fq '"phase":"committed"' "$T20/state/state.json"
grep -Fq '"currentBuild":1602' "$T20/state/state.json"
grep -Fq "ver=1602 path=$T20/root/releases/current/app cwd=$T20_ROOT_REAL" "$T20/ran.log"
[ -d "$T20/root/releases/current" ]
[ -d "$T20/root/releases/1601" ]
[ ! -d "$T20/root/releases/1600" ]
[ ! -d "$T20/root/releases/current.staging-999999" ]
[ ! -d "$T20/root/releases/current.replaced-999998" ]

# 3. Crashing build 1603 -> rolls back to 1602, quarantines 1603, re-materializes current to 1602, relaunches from current
: > "$T20/ran.log"
make_slot_app "$T20/root/releases/1603" 1603 crash
"$BIN" stage-slot --root "$T20/root" --state-dir "$T20/state" --build 1603 --exe app
"$BIN" launch-slot --root "$T20/root" --state-dir "$T20/state" --exe app --run-dir current --health-timeout-ms 2000
wait_file_grep "$T20/ran.log" "ver=1602 path=$T20/root/releases/current/app cwd=$T20_ROOT_REAL nonce=" 30 0.05
grep -Fq '"currentBuild":1602' "$T20/state/state.json"
grep -Fq '"badBuilds":[1603]' "$T20/state/state.json"
cmp -s "$T20/root/releases/1602/.updater-slot-verified" "$T20/root/releases/current/.updater-slot-verified"

# 4. Live-instance Staged deferral: while current/app is busy, launching with args forwards to 1602 without quarantining 1604
: > "$T20/ran.log"
make_slot_app "$T20/root/releases/1604" 1604 commit
"$BIN" stage-slot --root "$T20/root" --state-dir "$T20/state" --build 1604 --exe app
STILLFAIL_UPDATER_TEST_IN_USE_PATH="$T20/root/releases/current/app" \
  "$BIN" launch-slot --root "$T20/root" --state-dir "$T20/state" --exe app --run-dir current --health-timeout-ms 2000 -- "monoid://deep-link"
wait_file_grep "$T20/ran.log" "ver=1602 path=$T20/root/releases/current/app cwd=$T20_ROOT_REAL nonce= args=monoid://deep-link" 30 0.05
grep -Fq '"phase":"staged"' "$T20/state/state.json"
grep -Fq '"pendingBuild":1604' "$T20/state/state.json"
grep -Fq '"badBuilds":[1603]' "$T20/state/state.json"
# Once no longer busy, next launch activates and commits 1604 from releases/current/app
"$BIN" launch-slot --root "$T20/root" --state-dir "$T20/state" --exe app --run-dir current --health-timeout-ms 4000
grep -Fq '"phase":"committed"' "$T20/state/state.json"
grep -Fq '"currentBuild":1604' "$T20/state/state.json"
grep -Fq "ver=1604 path=$T20/root/releases/current/app cwd=$T20_ROOT_REAL" "$T20/ran.log"

# 4b. Active Trial with --run-dir current: concurrent second launch forwards via releases/current without disturbing trial nonce
mkdir -p "$T20/root/releases/1605"
cat > "$T20/root/releases/1605/app" <<EOF
#!/bin/sh
echo "ver=1605 path=\$0 cwd=\$(pwd -P) nonce=\$STILLFAIL_UPDATER_NONCE args=\$*" >> "$T20/ran.log"
if [ -n "\$STILLFAIL_UPDATER_NONCE" ]; then
  sleep 0.6
  "$BIN" commit-health --state-dir "$T20/state" --build 1605
  sleep 0.2
fi
EOF
chmod +x "$T20/root/releases/1605/app"
printf 'hbc-1605\n' > "$T20/root/releases/1605/core.hbc"
"$BIN" stage-slot --root "$T20/root" --state-dir "$T20/state" --build 1605 --exe app
: > "$T20/ran.log"
"$BIN" launch-slot --root "$T20/root" --state-dir "$T20/state" --exe app --run-dir current --health-timeout-ms 5000 &
TRIAL_BG=$!
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
  grep -Fq '"phase":"trial"' "$T20/state/state.json" 2>/dev/null && break
  sleep 0.05
done
"$BIN" launch-slot --root "$T20/root" --state-dir "$T20/state" --exe app --run-dir current -- "monoid://during-trial"
wait "$TRIAL_BG"
grep -Fq '"phase":"committed"' "$T20/state/state.json"
grep -Fq '"currentBuild":1605' "$T20/state/state.json"
wait_file_grep "$T20/ran.log" "ver=1605 path=$T20/root/releases/current/app cwd=$T20_ROOT_REAL nonce= args=monoid://during-trial" 30 0.05

# 5. Integrity recovery & same-build EQUAL-LENGTH repair invalidation
rm -f "$T20/root/releases/current/core.hbc"
: > "$T20/ran.log"
"$BIN" launch-slot --root "$T20/root" --state-dir "$T20/state" --exe app --run-dir current
wait_file_grep "$T20/ran.log" "ver=1605 path=$T20/root/releases/current/app" 30 0.05
[ -f "$T20/root/releases/current/core.hbc" ]

mkdir -p "$T20/repair-1605"
cp "$T20/root/releases/1605/app" "$T20/repair-1605/app"
# Exact same byte length (9 bytes) as 'hbc-1605\n' with unchanged exe SHA-256!
printf 'FIX-1605\n' > "$T20/repair-1605/core.hbc"
"$BIN" stage-slot --root "$T20/root" --state-dir "$T20/state" --build 1605 --exe app --promote-from "$T20/repair-1605"
[ ! -f "$T20/root/releases/current/.updater-slot-verified" ]
: > "$T20/ran.log"
"$BIN" launch-slot --root "$T20/root" --state-dir "$T20/state" --exe app --run-dir current
wait_file_grep "$T20/ran.log" "ver=1605 path=$T20/root/releases/current/app" 30 0.05
grep -Fq 'FIX-1605' "$T20/root/releases/current/core.hbc"

# 6. Corrupt state.json with FRESH releases/current boots from releases/current read-only
cp "$T20/state/state.json" "$T20/state/state.json.bak"
printf '{corrupt\n' > "$T20/state/state.json"
: > "$T20/ran.log"
"$BIN" launch-slot --root "$T20/root" --state-dir "$T20/state" --exe app --run-dir current
wait_file_grep "$T20/ran.log" "ver=1605 path=$T20/root/releases/current/app cwd=$T20_ROOT_REAL" 30 0.05
mv "$T20/state/state.json.bak" "$T20/state/state.json"

# 7. Fallbacks: legacy-flat rollback invalidates quarantined build's current marker + subdirectory slot runs in place
printf 'source=legacy-flat\n' >> "$T20/root/releases/1605/.updater-slot-verified"
make_slot_app "$T20/root/releases/1606" 1606 crash
"$BIN" stage-slot --root "$T20/root" --state-dir "$T20/state" --build 1606 --exe app
: > "$T20/ran.log"
"$BIN" launch-slot --root "$T20/root" --state-dir "$T20/state" --exe app --run-dir current --health-timeout-ms 2000
wait_file_grep "$T20/ran.log" "ver=1605 path=$T20/root/releases/1605/app cwd=$T20_ROOT_REAL" 30 0.05
grep -Fq '"currentBuild":1605' "$T20/state/state.json"
grep -Fq '"badBuilds":[1603,1606]' "$T20/state/state.json"
[ ! -f "$T20/root/releases/current/.updater-slot-verified" ]

mkdir -p "$T20/root/releases/1607/resources"
make_slot_app "$T20/root/releases/1607" 1607 commit
printf 'asar\n' > "$T20/root/releases/1607/resources/app.asar"
"$BIN" stage-slot --root "$T20/root" --state-dir "$T20/state" --build 1607 --exe app
: > "$T20/ran.log"
"$BIN" launch-slot --root "$T20/root" --state-dir "$T20/state" --exe app --run-dir current --health-timeout-ms 4000
grep -Fq '"currentBuild":1607' "$T20/state/state.json"
grep -Fq "ver=1607 path=$T20/root/releases/1607/app cwd=$T20_ROOT_REAL" "$T20/ran.log"

# Corrupt state.json with stale/missing current -> read-only boot from LKG slot (1607)
printf '{corrupt\n' > "$T20/state/state.json"
: > "$T20/ran.log"
"$BIN" launch-slot --root "$T20/root" --state-dir "$T20/state" --exe app --run-dir current
wait_file_grep "$T20/ran.log" "ver=1607 path=$T20/root/releases/1607/app cwd=$T20_ROOT_REAL" 30 0.05
echo "E2E 4s PASS: launch-slot --run-dir current fixed path, cwd=root, idempotency, active-trial forward, rollback marker invalidation, live-instance deferral, equal-length repair, and fallbacks verified"

# 4t. Manual installer `--clear-quarantine` unblocks a previously quarantined build while keeping other badBuilds and downgrade guard
T21="$work/e2e-clear-quarantine"
mkdir -p "$T21/root/releases/1700" "$T21/root/releases/1702" "$T21/root/releases/1699" "$T21/state"
for b in 1699 1700 1702; do
  printf '#!/bin/sh\nexit 0\n' > "$T21/root/releases/$b/app"
  chmod +x "$T21/root/releases/$b/app"
done
printf '{"schemaVersion":1,"phase":"idle","currentBuild":1700,"previousBuild":0,"pendingBuild":0,"trialBuild":0,"trialNonce":"","trialPid":0,"trialAttempts":0,"maxTrialAttempts":2,"stagedPath":"","stagedSha256":"","backupPath":"","targetPath":"","badBuilds":[1701,1702],"lastError":"trial failed","updatedAt":1}\n' \
  > "$T21/state/state.json"
if "$BIN" stage-slot --root "$T21/root" --state-dir "$T21/state" --build 1702 --exe app 2>/dev/null; then
  echo "FAIL: stage-slot without --clear-quarantine must refuse quarantined build 1702" >&2
  exit 1
fi
if "$BIN" stage-slot --root "$T21/root" --state-dir "$T21/state" --build 1699 --exe app --clear-quarantine 2>/dev/null; then
  echo "FAIL: stage-slot --clear-quarantine must still refuse downgrade 1699 < 1700" >&2
  exit 1
fi
"$BIN" stage-slot --root "$T21/root" --state-dir "$T21/state" --build 1702 --exe app --clear-quarantine
grep -Fq '"phase":"staged"' "$T21/state/state.json"
grep -Fq '"pendingBuild":1702' "$T21/state/state.json"
grep -Fq '"badBuilds":[1701]' "$T21/state/state.json"
grep -q 'stage-slot: cleared quarantine for build=1702' "$T21/state/updater.log"
echo "E2E 4t PASS: stage-slot --clear-quarantine unblocks target build, preserves other badBuilds and downgrade guard"

echo "ALL pion/updater TESTS PASSED"
