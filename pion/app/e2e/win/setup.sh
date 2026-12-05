#!/bin/bash
# The installer (pion/app/windows/setup.c, pion/app/scripts/win.sh setup) end to end on Windows (preview.yml's windows
# and windows-arm64-setup jobs): put into a folder of this run's (/D=), as the desktop app's updater runs it (/S
# --updated); its files there (no ghostty-vt.dll: the pure-Pion app links none), its uninstall entry, its start menu's
# shortcut; then run again over what it put there (an update); then the uninstaller's copy
# taking it all away (--uninstall-from, as the uninstaller in the folder starts it from the temporary folder). Says what
# it checked in out/setup/result.txt; fails on the first that does not hold.
#   pion/app/e2e/win/setup.sh SETUP.exe      (MBUI_VARIANT's words: the preview variant's by default)
set -u
# (its switches given as written: Git Bash takes /S for a path, S:/, and the installer, hearing none, showed its window,
# opened the app and its uninstaller asked whether to go on, a question nobody answers here)
export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'
D="$(cd "$(dirname "$0")" && pwd)"
SETUP=$1
w() { cygpath -w "$1"; }
NAME=${SETUP_NAME:-still.fail preview}
EXE=${SETUP_EXE:-stillfail}
ID=${SETUP_ID:-fail.still.mbui}
INTO=$RUNNER_TEMP/setup-into
OUT=$(cd "$(dirname "$SETUP")" && pwd)
rm -rf "$INTO"
: > "$OUT/result.txt"
fails=0
check() {
  local what=$1
  shift
  if eval "$*"; then echo "ok   $what" | tee -a "$OUT/result.txt"; else echo "FAIL $what" | tee -a "$OUT/result.txt"; fails=$((fails + 1)); fi
}
entry() { reg.exe query "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\$ID" /v "$1" 2>/dev/null | tr -d '\r' | sed -n "s/^ *$1 *REG_[A-Z_]* *//p"; }
menu=$(powershell.exe -NoProfile -Command "[Environment]::GetFolderPath('Programs')" | tr -d '\r')

# its raw form as --pack wrote it beside it (win.sh setup's MBUI_SETUP_RAW, which the release takes), the same bytes as
# --raw writes from the installer: the deltas are made from the one and applied to what the other makes
if [ -f "$SETUP.raw" ]; then
  "$SETUP" --raw "$(w "$OUT/again.raw")" > "$OUT/raw.log" 2>&1
  raw_rc=$?
  check "its raw form as packed, the same bytes as --raw makes" '[ $raw_rc = 0 ] && [ -s "$SETUP.raw" ] && cmp -s "$SETUP.raw" "$OUT/again.raw"'
  # Simulate an Authenticode-signed installer (8-byte padded PE Attribute Certificate Table appended at EOF with
  # IMAGE_DIRECTORY_ENTRY_SECURITY set) and verify payload_read + --raw still reconstruct the exact same raw bytes.
  cp "$SETUP" "$OUT/signed-sim.exe"
  node -e '
    const fs = require("fs");
    const p = process.argv[1];
    let buf = fs.readFileSync(p);
    const pe = buf.readUInt32LE(0x3c);
    const magic = buf.readUInt16LE(pe + 24);
    const dd = pe + 24 + (magic === 0x20b ? 144 : 128);
    const pad = (8 - (buf.length % 8)) % 8;
    const certOff = buf.length + pad;
    const cert = Buffer.alloc(64, 0xaa);
    cert.writeUInt32LE(cert.length, 0);
    buf = Buffer.concat([buf, Buffer.alloc(pad), cert]);
    buf.writeUInt32LE(certOff, dd);
    buf.writeUInt32LE(cert.length, dd + 4);
    fs.writeFileSync(p, buf);
  ' "$(w "$OUT/signed-sim.exe")"
  "$OUT/signed-sim.exe" --raw "$(w "$OUT/signed.raw")" > "$OUT/signed-raw.log" 2>&1
  sraw_rc=$?
  check "Authenticode-signed PE Security Directory still unpacks identical --raw bytes" \
    '[ $sraw_rc = 0 ] && [ -s "$OUT/signed.raw" ] && cmp -s "$SETUP.raw" "$OUT/signed.raw"'
  rm -f "$OUT/again.raw" "$OUT/signed-sim.exe" "$OUT/signed.raw"
elif [ -f "$SETUP.raw.sha256" ]; then
  # (its raw form's SHA-256 alone where the installer was made elsewhere, packed by another machine's program: the ARM64
  # installer, packed on x64 by setup.c --pack --stub, preview.yml's windows-arm64; the same bytes, made here by itself)
  "$SETUP" --raw "$(w "$OUT/again.raw")" > "$OUT/raw.log" 2>&1
  raw_rc=$?
  # (read through stdin: given a path with a backslash, sha256sum puts one before the sum it prints)
  raw_want=$(awk '{ print $1 }' < "$SETUP.raw.sha256" | tr -d '\r')
  raw_got=$([ $raw_rc != 0 ] || sha256sum < "$OUT/again.raw" | awk '{ print $1 }')
  echo "raw form: packed ${raw_want:-none}, made here ${raw_got:-none} (--raw exited $raw_rc)"
  check "its raw form as packed (its SHA-256), the same bytes as --raw makes here" '[ $raw_rc = 0 ] && [ -n "$raw_want" ] && [ "$raw_got" = "$raw_want" ]'
  rm -f "$OUT/again.raw"
fi

"$SETUP" /S --updated "/D=$(w "$INTO")" > "$OUT/install.log" 2>&1
check "installed (it exited 0)" '[ $? = 0 ]'
# what runs from the folder (silent and not asked to, the installer opens nothing)
running() { powershell.exe -NoProfile -Command "@(Get-Process | Where-Object { \$_.Path -like '$(w "$INTO")\\*' }).Count" | tr -d '\r'; }
check "nothing opened (/S, no --force-run)" '[ "$(running)" = 0 ]'
SLOT=$(ls -d "$INTO"/releases/[0-9]* 2>/dev/null | head -1)
check "thin stub, updater, and verified immutable release slot in the folder" \
  '[ -f "$INTO/$EXE.exe" ] && [ -f "$INTO/stillfail-updater.exe" ] && [ -n "$SLOT" ] && [ -f "$SLOT/$EXE.exe" ] && [ -f "$SLOT/stillfail_engine.dll" ] && [ -f "$SLOT/stillfail_shell.dll" ] && [ -f "$SLOT/core.hbc" ] && [ -f "$SLOT/.updater-slot-verified" ]'
check "its uninstaller beside them, the program alone" '[ -f "$INTO/Uninstall $NAME.exe" ] && [ $(wc -c < "$INTO/Uninstall $NAME.exe") -lt 2000000 ]'
# (正在安装 as UTF-16 in the program: its source's UTF-8 read in another code page compiles to other words)
zh_words=$'\x63\x6b\x28\x57\x89\x5b\xc5\x88'
check "its Chinese words compiled as written" 'LC_ALL=C grep -qaF "$zh_words" "$INTO/Uninstall $NAME.exe"'
check "its uninstall entry, at the folder ($(entry DisplayName))" '[ "$(entry InstallLocation)" = "$(w "$INTO")" ]'
check "the start menu's shortcut" '[ -f "$(cygpath -u "$menu")/$NAME.lnk" ]'

# again over it, a file of the old one's that the new one does not carry gone with it, and a missing runtime file
# inside the same-build slot (`core.hbc`) repaired by reinstalling the same build
echo old > "$INTO/left-from-before.dll"
rm -f "$SLOT/core.hbc"
# A shortcut made by an older preview installer has the old name. Preserve its target and make it findable by the new
# name on update; do not overwrite a pre-existing shortcut or touch another application's link.
if [ "$ID" = fail.still.mbui ] && [ "$NAME" = 'still.fail preview' ]; then
  legacy="$(cygpath -u "$menu")/still.fail mbui.lnk"
  [ ! -e "$legacy" ] || { echo "setup: a legacy shortcut already exists, leaving it alone"; exit 1; }
  mv "$(cygpath -u "$menu")/$NAME.lnk" "$legacy"
  legacy_hash=$(sha256sum "$legacy" | cut -d' ' -f1)
fi
"$SETUP" /S --updated "/D=$(w "$INTO")" > "$OUT/update.log" 2>&1
check "put in again over what was there (it exited 0)" '[ $? = 0 ] && [ -f "$INTO/$EXE.exe" ]'
check "what the one before had and this does not, gone, and missing core.hbc repaired" '[ ! -f "$INTO/left-from-before.dll" ] && [ -f "$SLOT/core.hbc" ]'
if [ "$ID" = fail.still.mbui ] && [ "$NAME" = 'still.fail preview' ]; then
  current="$(cygpath -u "$menu")/$NAME.lnk"
  check "the older shortcut is moved intact to the current app name" \
    '[ ! -e "$legacy" ] && [ -f "$current" ] && [ "$(sha256sum "$current" | cut -d" " -f1)" = "$legacy_hash" ]'

  # A link with the new name already exists: neither link should be changed.
  cp "$current" "$legacy"
  "$SETUP" /S --updated "/D=$(w "$INTO")" > "$OUT/collision-update.log" 2>&1
  check "an existing shortcut at the new name is left alone" \
    '[ $? = 0 ] && [ "$(sha256sum "$current" | cut -d" " -f1)" = "$legacy_hash" ] && [ "$(sha256sum "$legacy" | cut -d" " -f1)" = "$legacy_hash" ]'
  rm "$legacy"

  # An unrelated shortcut happens to have the old name: leave it untouched and create this app's current shortcut.
  mv "$current" "$legacy"
  powershell.exe -NoProfile -Command "\$s = (New-Object -ComObject WScript.Shell).CreateShortcut('$(w "$legacy")'); \$s.TargetPath = [Environment]::SystemDirectory + '\notepad.exe'; \$s.Save()"
  unrelated_hash=$(sha256sum "$legacy" | cut -d' ' -f1)
  "$SETUP" /S --updated "/D=$(w "$INTO")" > "$OUT/unrelated-update.log" 2>&1
  check "an unrelated shortcut with the older name is left alone" \
    '[ $? = 0 ] && [ -f "$current" ] && [ "$(sha256sum "$legacy" | cut -d" " -f1)" = "$unrelated_hash" ]'
  rm "$legacy"
fi

# again, a file of the one there held open by another process (sharing nothing, as one of the old app's not yet gone
# or a scanner reading it holds it) till the installer says it waits on it: it waits for it to be let go, then puts
# the new one in place. The holder lets go as a named event is set, set once the installer's line is out (its output
# read as it comes: waitfor.mjs --tee). It says it holds it only once it does: the file the installer just wrote may
# still be open to another (a scanner reading it, sharing reads only), and opening it sharing nothing is refused then;
# PowerShell went on past the refusal and said it held it, the installer found nothing held and the check failed (1 run
# in about 40 on CI, 2026-10-26). So it opens it again till it is let have it alone, 30 s at most.
held=$(w "$INTO/$EXE.exe")
powershell.exe -NoProfile -Command "\$ErrorActionPreference = 'Stop'; \$e = New-Object Threading.EventWaitHandle(\$false, 'AutoReset', 'mbui-setup-held'); \$until = [DateTime]::Now.AddSeconds(30); \$f = \$null; while (-not \$f) { try { \$f = [IO.File]::Open('$held', 'Open', 'Read', 'None') } catch { if ([DateTime]::Now -gt \$until) { throw }; Start-Sleep -Milliseconds 100 } }; 'holding' | Out-File -Encoding ascii '$(w "$RUNNER_TEMP/setup-holding")'; [void]\$e.WaitOne(60000); \$f.Close()" > "$OUT/held.log" 2>&1 &
holder=$!
node "$(w "$D/../../scripts/waitfor.mjs")" --deadline 30 --what "the file held" --exists "$(w "$RUNNER_TEMP/setup-holding")" > /dev/null
rm -f "$RUNNER_TEMP/setup-waits"
node "$(w "$D/../../scripts/waitfor.mjs")" --tee "$(w "$OUT/held-update.log")" --line ' held by ' --mark "$(w "$RUNNER_TEMP/setup-waits")" -- \
  "$(w "$SETUP")" /S --updated "/D=$(w "$INTO")" &
setup_run=$!
node "$(w "$D/../../scripts/waitfor.mjs")" --deadline 60 --what "the installer's word that it waits on the file held" \
  --exists "$(w "$RUNNER_TEMP/setup-waits")" > /dev/null
powershell.exe -NoProfile -Command "([Threading.EventWaitHandle]::OpenExisting('mbui-setup-held')).Set()" > /dev/null 2>&1
wait $setup_run
check "put in again over a file held a while, waited for till it was let go (it exited 0)" \
  '[ $? = 0 ] && grep -q "held by" "$OUT/held-update.log" && grep -q "its files in place" "$OUT/held-update.log" && ! grep -q "not written" "$OUT/held-update.log"'
wait $holder 2> /dev/null

# Real Windows trial / env-nonce propagation / commit-health / GC / crash-rollback / quarantine E2E against the
# bundled `stillfail-updater.exe`. Mandatory on MSVC runners (including x64 `windows-2025`); on the MSVC-less
# `windows-11-arm` setup-only runner (`$SETUP.raw.sha256` without `cl.exe`), skip compiling the C probe.
probe_rc=1
if [ -f "$SETUP.raw.sha256" ] && ! command -v cl.exe > /dev/null 2>&1; then
  echo "setup: skipping C slot_probe compilation on MSVC-less cross-packed runner"
else
SLOTE2E=$RUNNER_TEMP/win-slot-e2e
rm -rf "$SLOTE2E"
mkdir -p "$SLOTE2E/src" "$SLOTE2E/root/releases/1999" "$SLOTE2E/root/releases/1999.staging-999999" \
  "$SLOTE2E/root/releases/2000" "$SLOTE2E/root/releases/2001" "$SLOTE2E/state"
cp "$INTO/stillfail-updater.exe" "$SLOTE2E/root/stillfail-updater.exe"
cat > "$SLOTE2E/src/slot_probe.c" <<'CEOF'
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
int wmain(void) {
  wchar_t self[MAX_PATH * 2], dir[MAX_PATH * 2], cfg[MAX_PATH * 2], root[MAX_PATH * 2], logp[MAX_PATH * 2];
  GetModuleFileNameW(NULL, self, MAX_PATH * 2);
  lstrcpynW(dir, self, MAX_PATH * 2);
  wchar_t *s = wcsrchr(dir, L'\\'); if (s) *s = 0;
  lstrcpynW(root, dir, MAX_PATH * 2);
  s = wcsrchr(root, L'\\'); if (s) *s = 0;
  s = wcsrchr(root, L'\\'); if (s) *s = 0;
  _snwprintf(cfg, MAX_PATH * 2, L"%ls\\slot.cfg", dir);
  char mode[64] = "ok"; int build = 0;
  FILE *f = _wfopen(cfg, L"r");
  if (f) { fscanf(f, "%d %63s", &build, mode); fclose(f); }
  wchar_t nonce[256] = L"", sdir[MAX_PATH * 2] = L"";
  GetEnvironmentVariableW(L"STILLFAIL_UPDATER_NONCE", nonce, 256);
  GetEnvironmentVariableW(L"STILLFAIL_UPDATER_STATE_DIR", sdir, MAX_PATH * 2);
  _snwprintf(logp, MAX_PATH * 2, L"%ls\\ran.log", root);
  FILE *lf = _wfopen(logp, L"a");
  if (lf) { fprintf(lf, "run-%d mode=%s nonce=%ls\n", build, mode, nonce); fclose(lf); }
  if (!strcmp(mode, "crash")) return 1;
  if (!strcmp(mode, "commit") && nonce[0] && sdir[0]) {
    wchar_t updater[MAX_PATH * 2], cmd[MAX_PATH * 6];
    _snwprintf(updater, MAX_PATH * 2, L"%ls\\stillfail-updater.exe", root);
    _snwprintf(cmd, MAX_PATH * 6, L"\"%ls\" commit-health --state-dir \"%ls\" --build %d --pid %lu",
               updater, sdir, build, (unsigned long)GetCurrentProcessId());
    STARTUPINFOW si = {sizeof si}; PROCESS_INFORMATION pi = {0};
    if (CreateProcessW(updater, cmd, NULL, NULL, FALSE, CREATE_NO_WINDOW, NULL, sdir, &si, &pi)) {
      WaitForSingleObject(pi.hProcess, 10000);
      CloseHandle(pi.hThread); CloseHandle(pi.hProcess);
    }
    Sleep(300);
  }
  return 0;
}
CEOF
(cd "$SLOTE2E/src" && cl.exe -nologo -O2 -W3 slot_probe.c -Fe"$(w "$SLOTE2E/src/slot_probe.exe")" > "$OUT/slot-probe-build.log" 2>&1)
probe_rc=$?
check "compiled real Windows slot_probe.exe for updater E2E" '[ $probe_rc = 0 ] && [ -f "$SLOTE2E/src/slot_probe.exe" ]'
if [ $probe_rc = 0 ]; then
  cp "$SLOTE2E/src/slot_probe.exe" "$SLOTE2E/root/releases/2000/slot_probe.exe"
  cp "$SLOTE2E/src/slot_probe.exe" "$SLOTE2E/root/releases/2001/slot_probe.exe"
  printf '2000 ok\n' > "$SLOTE2E/root/releases/2000/slot.cfg"
  printf '2001 commit\n' > "$SLOTE2E/root/releases/2001/slot.cfg"

  "$SLOTE2E/root/stillfail-updater.exe" stage-slot --root "$(w "$SLOTE2E/root")" --state-dir "$(w "$SLOTE2E/state")" \
    --build 2000 --exe slot_probe.exe > "$OUT/slot-e2e.log" 2>&1
  "$SLOTE2E/root/stillfail-updater.exe" stage-slot --root "$(w "$SLOTE2E/root")" --state-dir "$(w "$SLOTE2E/state")" \
    --build 2001 --exe slot_probe.exe >> "$OUT/slot-e2e.log" 2>&1
  "$SLOTE2E/root/stillfail-updater.exe" launch-slot --root "$(w "$SLOTE2E/root")" --state-dir "$(w "$SLOTE2E/state")" \
    --exe slot_probe.exe --health-timeout-ms 8000 >> "$OUT/slot-e2e.log" 2>&1
  win_commit_rc=$?
  check "real Windows launch-slot propagated env nonce, committed build 2001, preserved 2000, and GC'd 1999 + stale staging" \
    '[ $win_commit_rc = 0 ] && grep -q "\"phase\":\"committed\"" "$SLOTE2E/state/state.json" && grep -q "\"currentBuild\":2001" "$SLOTE2E/state/state.json" && grep -q "\"build\":2001" "$SLOTE2E/state/lkg.json" && [ -d "$SLOTE2E/root/releases/2000" ] && [ ! -d "$SLOTE2E/root/releases/1999" ] && [ ! -d "$SLOTE2E/root/releases/1999.staging-999999" ]'

  mkdir -p "$SLOTE2E/root/releases/2002"
  cp "$SLOTE2E/src/slot_probe.exe" "$SLOTE2E/root/releases/2002/slot_probe.exe"
  printf '2002 crash\n' > "$SLOTE2E/root/releases/2002/slot.cfg"
  "$SLOTE2E/root/stillfail-updater.exe" stage-slot --root "$(w "$SLOTE2E/root")" --state-dir "$(w "$SLOTE2E/state")" \
    --build 2002 --exe slot_probe.exe >> "$OUT/slot-e2e.log" 2>&1
  "$SLOTE2E/root/stillfail-updater.exe" launch-slot --root "$(w "$SLOTE2E/root")" --state-dir "$(w "$SLOTE2E/state")" \
    --exe slot_probe.exe --health-timeout-ms 5000 >> "$OUT/slot-e2e.log" 2>&1
  win_rb_rc=$?
  node "$(w "$D/../../scripts/waitfor.mjs")" --deadline 15 --what "rollback relaunch of 2001" \
    --log "$(w "$SLOTE2E/root/ran.log")" --line 'run-2001 mode=commit nonce=$' > /dev/null
  wait_rb_rc=$?
  if "$SLOTE2E/root/stillfail-updater.exe" stage-slot --root "$(w "$SLOTE2E/root")" --state-dir "$(w "$SLOTE2E/state")" \
    --build 2002 --exe slot_probe.exe >> "$OUT/slot-e2e.log" 2>&1; then
    quarantine_rejected=0
  else
    quarantine_rejected=1
  fi
  check "real Windows crashing build 2002 rolled back to 2001, relaunched 2001, quarantined 2002, and refused restaging 2002" \
    '[ $win_rb_rc = 0 ] && [ $wait_rb_rc = 0 ] && [ $quarantine_rejected = 1 ] && grep -q "\"currentBuild\":2001" "$SLOTE2E/state/state.json" && grep -q "\"badBuilds\":\[2002\]" "$SLOTE2E/state/state.json"'
fi
fi

cp "$INTO/Uninstall $NAME.exe" "$RUNNER_TEMP/setup-uninstall.exe"
"$RUNNER_TEMP/setup-uninstall.exe" --uninstall-from "$(w "$INTO")" /S > "$OUT/uninstall.log" 2>&1
check "taken away: the folder, its uninstall entry, its shortcut" '[ ! -d "$INTO" ] && [ -z "$(entry InstallLocation)" ] && [ ! -f "$(cygpath -u "$menu")/$NAME.lnk" ]'

# Real Windows Electron-shaped first migration rollback E2E: run actual `setup.exe` over a legacy flat folder with
# `resources/app.asar` + runnable `$EXE.exe`, confirm `setup.exe` copies the legacy Electron tree into fallback slot 1
# and stages `$B` over `currentBuild=1`, then confirm a crashing candidate rolls back and relaunches `releases/1/$EXE.exe`.
B=$(basename "${SLOT:-}")
if [ $probe_rc = 0 ] && [ -n "$B" ]; then
  MIG=$RUNNER_TEMP/setup-electron-mig
  MIG_STATE=$(cygpath -u "$LOCALAPPDATA")/$ID/updater
  rm -rf "$MIG" "$MIG_STATE"
  mkdir -p "$MIG/resources"
  cp "$SLOTE2E/src/slot_probe.exe" "$MIG/$EXE.exe"
  printf '1 ok\n' > "$MIG/slot.cfg"
  printf 'fake-electron-asar\n' > "$MIG/resources/app.asar"
  "$SETUP" /S --updated "/D=$(w "$MIG")" > "$OUT/mig-install.log" 2>&1
  mig_rc=$?
  check "setup.exe migrated Electron-shaped install into rollback slot 1 and staged build $B over it" \
    '[ $mig_rc = 0 ] && [ ! -e "$MIG/resources" ] && [ -f "$MIG/releases/1/$EXE.exe" ] && [ -f "$MIG/releases/1/resources/app.asar" ] && grep -q "\"phase\":\"staged\"" "$MIG_STATE/state.json" && grep -q "\"currentBuild\":1" "$MIG_STATE/state.json" && grep -q "\"pendingBuild\":$B" "$MIG_STATE/state.json" && grep -q "\"build\":1" "$MIG_STATE/lkg.json"'
  CRASH_B=$((B + 1))
  mkdir -p "$MIG/releases/$CRASH_B"
  cp "$SLOTE2E/src/slot_probe.exe" "$MIG/releases/$CRASH_B/$EXE.exe"
  printf '%s crash\n' "$CRASH_B" > "$MIG/releases/$CRASH_B/slot.cfg"
  "$MIG/stillfail-updater.exe" stage-slot --root "$(w "$MIG")" --state-dir "$(w "$MIG_STATE")" \
    --build "$CRASH_B" --exe "$EXE.exe" > "$OUT/mig-rb.log" 2>&1
  "$MIG/stillfail-updater.exe" launch-slot --root "$(w "$MIG")" --state-dir "$(w "$MIG_STATE")" \
    --exe "$EXE.exe" --health-timeout-ms 5000 >> "$OUT/mig-rb.log" 2>&1
  mig_rb_rc=$?
  node "$(w "$D/../../scripts/waitfor.mjs")" --deadline 15 --what "Electron legacy rollback relaunch" \
    --log "$(w "$MIG/ran.log")" --line 'run-1 mode=ok nonce=$' > /dev/null
  mig_wait_rc=$?
  check "crashing post-migration build rolled back to preserved Electron slot 1 and relaunched it" \
    '[ $mig_rb_rc = 0 ] && [ $mig_wait_rc = 0 ] && [ -f "$MIG/releases/1/resources/app.asar" ] && grep -q "\"currentBuild\":1" "$MIG_STATE/state.json" && grep -q "\"badBuilds\":\['"$CRASH_B"'\]" "$MIG_STATE/state.json"'
  cp "$MIG/Uninstall $NAME.exe" "$RUNNER_TEMP/mig-uninstall.exe" 2> /dev/null &&
    "$RUNNER_TEMP/mig-uninstall.exe" --uninstall-from "$(w "$MIG")" /S > "$OUT/mig-uninstall.log" 2>&1
  rm -rf "$MIG" "$MIG_STATE"
fi
rm -rf "${SLOTE2E:-}"
for f in install update held held-update uninstall; do echo "== $f.log"; tail -15 "$OUT/$f.log"; done
echo "setup: $fails failed" | tee -a "$OUT/result.txt"
[ $fails = 0 ]
