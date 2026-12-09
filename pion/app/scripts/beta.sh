#!/bin/bash
# pion/app's packages (the pure-Pion UI on still.fail's core in Hermes): still.fail preview's (fail.still.mbui: the Windows and Linux apps, the build of every push to
# main), built, signed and put in the releases bucket as .github/workflows/preview.yml does; and the released and beta
# Android and Mac apps' builds for scripts/release.sh (MBUI_VARIANT=stable or beta):
#   pion/app/scripts/beta.sh tools      MoonBit, its latest release (installed again only when cli.moonbitlang.com
#                                        has a newer one: its ETag), for the APK's packer; the core's packages
#   pion/app/scripts/beta.sh tools mac  the core's packages alone: the Mac app builds with no MoonBit
#   pion/app/scripts/beta.sh build      the APK (scripts/android.sh, VARIANT=$MBUI_VARIANT: stable or beta, still.fail's
#                                        Android app's own): versionCode the build (git rev-list --count HEAD), signed
#                                        with ANDROID_DEBUG_KEYSTORE_B64 (every still.fail Android release's key;
#                                        POSTHOG_JSON: the key its crash reports go with), into $RELEASE_DIR as
#                                        android/app-<variant>.apk (scripts/android-pion.sh); stable's and beta's with
#                                        their libinvar_android.so's function symbols beside it,
#                                        android/app-<variant>.syms.xz
#   pion/app/scripts/beta.sh mac        the macOS app (scripts/mac-app.sh, MBUI_VARIANT stable or beta: still.fail's
#                                        Mac app itself, in the Electron app's place), signed with still.fail's identity
#                                        (.github/mac_signing.py), zipped, into $RELEASE_DIR as mac/app-<variant>.zip
#   pion/app/scripts/beta.sh win        the Windows app's installer (scripts/win.sh setup: the build, its engine, shell
#                                        and core.hbc packed in it), signed, into $RELEASE_DIR as
#                                        win/stillfail-mbui-<n>-x64-win.exe and win/mbui/latest.json (carrying its .sig),
#                                        its raw form beside it (.raw.zst: what its deltas make, scripts/release.sh's);
#                                        MBUI_WIN_ARCH=arm64: Windows on ARM64's (win.sh's out/setup-arm64), as
#                                        win/stillfail-mbui-<n>-arm64-win.exe on its own feed, win-arm64/mbui/latest.json
#                                        (its part, win-arm64: changed and publish below)
#   pion/app/scripts/beta.sh linux      the Linux app (scripts/linux.sh's build, its engine, shell and core.hbc beside it),
#                                        with its icon and linux/install.sh, in still.fail-mbui/, into $RELEASE_DIR as
#                                        linux/stillfail-mbui-<n>-<x64|arm64>-linux.tar.gz and its machine's feed: x64's
#                                        linux/mbui/latest.json, arm64's linux-arm64/mbui/latest.json (its part, below)
#   pion/app/scripts/beta.sh changed win|win-arm64|linux|linux-arm64
#                                        yes when what the app is made of (APP_SRC: its code, not its tests, docs,
#                                        scripts or CI) changed since the build that feed names now (or it has none),
#                                        else no: main's push makes and puts a package only then
#   pion/app/scripts/beta.sh publish win|win-arm64|linux|linux-arm64
#                                        what `win` or `linux` made put (scripts/release-put.sh) with the deltas to it
#                                        from the builds before (scripts/release-deltas.ts, STILLFAIL_DELTAS_SECONDS: 60 s
#                                        at most, and no later than 35 s before the job's end, JOB_END, when it is
#                                        set; none at all when that leaves none: never a reason not to put it),
#                                        fetched back from where it is served and checked (size, SHA-256), then its
#                                        feed: https://app.still.fail/releases/latest/win-mbui (linux-mbui) is the
#                                        newest from then on
#   pion/app/scripts/beta.sh deltas-deadline [NOW]
#                                        the seconds publish gives the deltas at NOW (epoch seconds; now when none),
#                                        0 or less: none (scripts/beta-deadline-test.sh)
# Built in this checkout (WORK: pion/app): what stays between runs is the Actions cache's or the machine's (HBC_CACHE:
# core.hbc kept by its inputs; APK_CACHE: the APK's dependencies' dex, platform/apk's; pionc's CAS), the release in
# MBUI_CACHE.
set -eo pipefail
A=$(cd "$(dirname "$0")/.." && pwd)
REPO=$(cd "$A/../.." && pwd)
C=${MBUI_CACHE:-$HOME/stillfail-ci/mbui}
WORK=$A
RELEASE_DIR=${RELEASE_DIR:-$C/release}
# Which core the apps run (STILLFAIL_CORE): ts, the Hermes core's, what every feed has; pion, the Pion core's, made apart
# (RELEASE_DIR's -pion beside it, each platform script's own out/*-pion) and put on no feed: publish refuses it, and
# refuses an archive or installer of the other core than the one asked. Android's feeds carry both cores in one APK
# (ANDROID_CORE: dual, android-pion.sh's STILLFAIL_CORE=dual, under ts; each process runs one, a beta's the Pion core
# with Hermes to fall back to: pion/app/native/core_mode_switch.h); STILLFAIL_CORE=dual names that APK alone (build).
CORE=${STILLFAIL_CORE:-ts}
case $CORE in ts | pion | dual) ;; *) echo "beta: STILLFAIL_CORE is ts, pion or dual, not $CORE" >&2; exit 1 ;; esac
# (and what the APK is packed with: tools)
case "$CORE:${1:-}" in dual:build | dual:tools | ts:* | pion:*) ;; *) echo "beta: STILLFAIL_CORE=dual is Android's alone (build, tools), not ${1:-nothing}" >&2; exit 1 ;; esac
ANDROID_CORE=dual
[ "$CORE" != pion ] || ANDROID_CORE=pion
[ "$CORE" != pion ] || RELEASE_DIR=${RELEASE_DIR%/}-pion
ORIGIN=${STILLFAIL_ORIGIN:-https://app.still.fail}
mkdir -p "$C"
now() { python3 -c 'import time;print(time.time())'; }
secs() { python3 -c "print(f'{$(now)-$1:.1f}')"; }
summary() { [ -z "${GITHUB_STEP_SUMMARY:-}" ] || echo "$*" >> "$GITHUB_STEP_SUMMARY"; echo "$*"; }
setenv() { export "$1=$2"; [ -z "${GITHUB_ENV:-}" ] || echo "$1=$2" >> "$GITHUB_ENV"; }
SDK=${ANDROID_HOME:-$HOME/Library/Android/sdk}
BT=$(ls -d "$SDK"/build-tools/* 2>/dev/null | sort -V | tail -1 || true)
# STILLFAIL_BUILD avoids requiring full git history for build_number() in signing-only jobs (desktop);
# released() and changed() still walk commit history and require full history.
build_number() {
  if [ -n "${STILLFAIL_BUILD:-}" ]; then
    case "$STILLFAIL_BUILD" in ''|*[!0-9]*|0*) echo "beta.sh: invalid STILLFAIL_BUILD: $STILLFAIL_BUILD" >&2; return 1 ;; esac
    echo "$STILLFAIL_BUILD"
  else
    git -C "$REPO" rev-list --count HEAD
  fi
}
# What the app is made of: its code, what it is built with (the pure-Pion UI, pion/app and pion/ui, their invar pin and
# the pionc they are built with; the Wasm VM its mini-programs run on, pion/wasm_vm's package; its platforms' files, the Android host's Java and resources among them:
# pion/app/android/apk.json; the core and its Hermes host, client/, and what else of the checkout its bundle takes,
# scripts/core.sh HBC_TREES; media's, vendor's crates), not their tests, docs, the scripts or CI (a push of those alone
# is no new package: 2026-10-21). Not the four config files HBC_TREES ends with, on purpose (it says why): a change to one
# alone is no new package, and goes out with the next, its core made anew.
APP_SRC=(pion/app/packages pion/app/native pion/app/android pion/app/ios pion/app/windows pion/app/linux pion/app/macos
  pion/app/mbui.json pion/app/pion.toml pion/app/pion.lock pion/app/TOOLCHAIN pion/app/TOOLCHAIN_SEED
  pion/client-core pion/base pion/rules pion/sched
  pion/ui/packages pion/ui/pion.toml pion/ui/pion.lock
  pion/plugin_registry/packages/plugin_registry pion/plugin_sdk/packages/plugin_proto client libs/mesh-transport media vendor
  pion/updater/packages pion/updater/scripts/build.sh pion/updater/pion.toml pion/updater/pion.lock pion/base/packages/base_codec pion/station/TOOLCHAIN
  rules/js shared/release-keys.ts shared/moved-from.ts shared/station-busy.ts shared/tofu-form.ts shared/bitwarden-match.ts
  shared/hub-stream-frame.ts shared/hub-stream-routes.ts shared/hub-stream-zstd.ts web/public/avatars/index.json
  ':(exclude,glob)**/test/**' ':(exclude,glob)**/tests/**' ':(exclude,glob)**/*_test.mbt' ':(exclude,glob)**/*_wbtest.mbt' ':(exclude,glob)**/*_test.pion' ':(exclude,glob)**/*_test.c' ':(exclude,glob)**/*.test.*'
  ':(exclude,glob)**/*.md')
# the commit PART's feed names now (versionCode n is main's nth commit); nothing when it has none
released() {
  local n
  n=$(curl -fsS --max-time 10 "$ORIGIN/releases/$1/mbui/latest.json" 2>/dev/null | python3 -c 'import json,sys; print(json.load(sys.stdin)["versionCode"])' 2>/dev/null || true)
  [ -z "$n" ] || git -C "$REPO" rev-list --reverse HEAD | sed -n "${n}p"
}
changed() {
  local prev src=("${APP_SRC[@]}" pion/app/scripts)
  prev=$(released "$1")
  if [ -n "$prev" ] && git -C "$REPO" diff --quiet --no-renames "$prev" HEAD -- "${src[@]}"; then echo no; else echo yes; fi
}

# The latest MoonBit, in $C/moon/<its ETag's hash>, MBUI_TOOLS=$C/tools (tools/moon: that one) for the APK's packer (platform/apk, pion/app/tools/apk in MoonBit): the
# ETags of the release's two downloads (the binaries and the core) asked each run (a HEAD each), the install only when
# they changed; the one before is kept.
moon_tools() {
  local base=https://cli.moonbitlang.com tag dir
  mkdir -p "$C/moon" "$C/tools"
  # (a curl that fails is an answer missing: the MoonBit already present is kept below)
  tag=$( { curl -sfI --max-time 5 $base/binaries/latest/moonbit-darwin-aarch64.tar.gz || true; curl -sfI --max-time 5 $base/cores/core-latest.tar.gz || true; } \
    | tr -d '\r' | awk -F': ' 'tolower($1) == "etag" { print $2 }' | tr -d '\n')
  if [ "$(printf '%s' "$tag" | tr -cd '"' | wc -c | tr -d ' ')" != 4 ]; then
    dir=$(readlink "$C/tools/moon" 2>/dev/null || true)
    [ -n "$dir" ] || { echo "beta: no MoonBit, and cli.moonbitlang.com does not answer" >&2; exit 1; }
    echo "beta: cli.moonbitlang.com did not answer; MoonBit as it is ($(basename "$dir"))"
  else
    dir=$C/moon/$(printf '%s' "$tag" | shasum -a 256 | cut -c1-16)
    if [ ! -x "$dir/bin/moon" ]; then
      local t0=$(now) tmp=$C/moon/new.$$ ok=0 attempt=1 prev
      echo "beta: MoonBit has a new release ($tag): installing it"
      # install/unix.sh runs curl without --retry, so a transient TLS reset (curl 35) aborts the download mid-install;
      # retry cleanly and fall back to the existing MoonBit if cli.moonbitlang.com stays unreachable.
      while [ "$attempt" -le 3 ]; do
        rm -rf "$tmp" && mkdir -p "$tmp"
        if curl -fsSL --max-time 60 --retry 2 https://cli.moonbitlang.com/install/unix.sh -o "$tmp/install.sh" \
          && HOME=$tmp MOON_HOME=$tmp PATH="$tmp/bin:$PATH" bash "$tmp/install.sh" > "$C/moon/install.log" 2>&1; then
          ok=1
          break
        fi
        tail -20 "$C/moon/install.log" 2>/dev/null || true
        attempt=$((attempt + 1))
        [ "$attempt" -le 3 ] && echo "beta: MoonBit install attempt $((attempt - 1)) failed; retrying"
      done
      if [ "$ok" != 1 ]; then
        rm -rf "$tmp"
        prev=$(readlink "$C/tools/moon" 2>/dev/null || true)
        if [ -n "$prev" ] && [ -x "$prev/bin/moon" ]; then
          echo "beta: MoonBit install failed; keeping MoonBit as it is ($(basename "$prev"))"
          return 0
        fi
        exit 1
      fi
      rm -f "$tmp/install.sh"
      mv "$tmp" "$dir" 2>/dev/null || rm -rf "$tmp"
      [ -x "$dir/bin/moon" ] || { echo "beta: MoonBit install did not produce $dir/bin/moon" >&2; exit 1; }
      echo "beta: MoonBit installed in $(secs $t0) s"
    fi
    ln -sfn "$dir" "$C/tools/moon.new" && mv -fh "$C/tools/moon.new" "$C/tools/moon"
    ls -dt "$C"/moon/*/ | tail -n +3 | xargs rm -rf
  fi
}

tools() {
  local t0=$(now)
  if [ "${1:-}" = mac ]; then
    (cd "$REPO/client/core-ts" && pnpm install --frozen-lockfile --prefer-offline 2>&1 | tail -1)
    summary "- the core's packages (no MoonBit: the Mac app's); in $(secs $t0) s"
    return
  fi
  moon_tools
  setenv MBUI_TOOLS "$C/tools"
  (cd "$REPO/client/core-ts" && pnpm install --frozen-lockfile --prefer-offline 2>&1 | tail -1)
  summary "- MoonBit $("$C/tools/moon/bin/moon" version | head -1) (the APK's packer); the core's packages; in $(secs $t0) s"
}

# feed PART N NAME FILE [SIGNED]: $RELEASE_DIR/PART/PART/mbui/latest.json (still.fail's AppRelease) for FILE, put as
# NAME; news: what came since the build the feed names now (versionCode n is main's nth commit), of what the app is made
# of; SIGNED: FILE's .sig, carried as `signed` (the Windows app's: the core offers it only as its signed words say it)
feed() {
  local part=$1 n=$2 name=$3 file=$4 signed=${5:-} prev_sha
  prev_sha=$(released "$part")
  mkdir -p "$RELEASE_DIR/$part/$part/mbui"
  git -C "$REPO" log --format=%s ${prev_sha:+$prev_sha..}HEAD -n 30 -- "${APP_SRC[@]}" \
    | python3 -c '
import json, sys
n, name, sha, size, out, signed = sys.argv[1:7]
news = [l.strip() for l in sys.stdin if l.strip()]
feed = {"versionCode": int(n), "versionName": "0.1." + n, "file": name, "sha256": sha, "size": int(size), "news": news}
if signed: feed["signed"] = json.load(open(signed))
json.dump(feed, open(out, "w"), ensure_ascii=False)' "$n" "$name" "$(shasum -a 256 "$file" | cut -d' ' -f1)" "$(wc -c < "$file" | tr -d ' ')" \
      "$RELEASE_DIR/$part/$part/mbui/latest.json" "$signed"
}

build() {
  local t0=$(now) n apk badging cert
  # (MBUI_VARIANT=stable or beta: still.fail's Android app's own, fail.still.android(.beta), for scripts/release.sh, which
  # puts it on that app's feed; the APK alone, in $RELEASE_DIR/android/app-<variant>.apk)
  local variant=${MBUI_VARIANT:-} id
  case $variant in
    stable) id=fail.still.android ;; beta) id=fail.still.android.beta ;;
    monoid) id=build.monoid.android ;; monoid-beta) id=build.monoid.android.beta ;;
    *) echo "beta: build: MBUI_VARIANT is stable, beta, monoid or monoid-beta, not '$variant'" >&2; exit 1 ;;
  esac
  n=$(build_number)
  rm -rf "$RELEASE_DIR/android" && mkdir -p "$RELEASE_DIR/android"
  # every still.fail Android release's key (the debug keystore $ANDROID_USER_HOME holds, as the Android Gradle plugin's
  # signingConfigs.debug had it: platform/apk signs with it)
  if [ -n "${ANDROID_DEBUG_KEYSTORE_B64:-}" ]; then
    export ANDROID_USER_HOME=$(mktemp -d "${RUNNER_TEMP:-/tmp}/mbui-key.XXXXXX")
    printf '%s' "$ANDROID_DEBUG_KEYSTORE_B64" | base64 -d > "$ANDROID_USER_HOME/debug.keystore"
  fi
  # PostHog's key the app reports its crashes with (android/apk.json's strings, Crashes.java), as still.fail's Android release
  # has it (.github/release.sh): the file STILLFAIL_POSTHOG names, written from POSTHOG_JSON, removed after
  local posthog=
  if [ -n "${POSTHOG_JSON:-}" ]; then
    posthog=$(mktemp -d "${RUNNER_TEMP:-/tmp}/mbui-posthog.XXXXXX")
    (umask 077 && printf '%s' "$POSTHOG_JSON" > "$posthog/posthog.json")
    export STILLFAIL_POSTHOG="$posthog/posthog.json"
  fi
  # still.fail's own app's libinvar_android.so function symbols beside its APK, android/app-<variant>.syms.xz
  # (android-pion.sh's MBUI_SYMBOLS: none when they could not be made), for scripts/release.sh to keep (monoid's: none)
  local syms=
  case $variant in stable|beta) syms=$RELEASE_DIR/android/app-$variant.syms.xz ;; esac
  local r=0
  env APP=stillfail VARIANT=$variant HBC_CACHE="${HBC_CACHE:-$C/hbc}" SF_SRC="$REPO" MBUI_BUILD=$n \
    STILLFAIL_CORE=$ANDROID_CORE MBUI_SYMBOLS="$syms" bash "$WORK/scripts/android.sh" build 2>&1 | tee "$C/build.log" || r=$?
  [ -z "${ANDROID_DEBUG_KEYSTORE_B64:-}" ] || rm -rf "$ANDROID_USER_HOME"
  [ -z "$posthog" ] || rm -rf "$posthog"
  [ $r = 0 ] || exit $r
  apk=$WORK/out/pion-ui/android/app-$variant.apk
  # (the core asked: the Hermes core's APK, and the one carrying both, carries its core.hbc, the Pion core's none)
  if [ "$ANDROID_CORE" != pion ]; then
    unzip -Z1 "$apk" | grep -qx 'assets/core.hbc' || { echo "beta: $apk carries no core.hbc: no APK of the Hermes core's" >&2; exit 1; }
  else
    ! unzip -Z1 "$apk" | grep -qx 'assets/core.hbc' || { echo "beta: $apk carries core.hbc: no APK of the Pion core's" >&2; exit 1; }
  fi
  badging=$("$BT/aapt2" dump badging "$apk" | sed -n '1p')
  echo "$badging" | grep -q "name='$id' versionCode='$n' " || { echo "beta: not this build's APK: $badging" >&2; exit 1; }
  cert=$("$BT/apksigner" verify --print-certs "$apk" | sed -n '/certificate SHA-256 digest/{s/.*: //;p;}' | sed -n '1p')
  cp "$apk" "$RELEASE_DIR/android/app-$variant.apk"
  summary "- $id 0.1.$n: $(wc -c < "$apk" | tr -d ' ') bytes, signed by $cert; built in $(secs $t0) s"
}

# The macOS app, built in WORK (the core's shell is still.fail's natives, scripts/core.sh apple), signed under .github/mac_signing.py (still.fail's identity, its signing
# lock held for the signing only; a caller holding it already, .github/release-desktop.sh, signs in its keychain:
# MAC_SIGN_IDENTITY set). MBUI_VARIANT=stable or beta: still.fail's Mac app itself, in the Electron app's place
# (mac-app.sh's variants: fail.still.desktop(.beta)), for scripts/release.sh, which puts it on that app's feeds: the
# signed app's zip alone, in $RELEASE_DIR/mac/app-<variant>.zip.
mac() {
  local t0=$(now) n zip tb variant=${MBUI_VARIANT:-} sign
  case $variant in stable|beta|monoid|monoid-beta) ;; *) echo "beta: mac: MBUI_VARIANT is stable, beta, monoid or monoid-beta, not '$variant'" >&2; exit 1 ;; esac
  n=$(build_number)
  rm -rf "$RELEASE_DIR/mac" && mkdir -p "$RELEASE_DIR/mac"
  env MBUI_BUILD=$n SF_SRC="$REPO" MBUI_SIGN_AFTER_BUILD=1 bash "$WORK/scripts/mac-app.sh" build 2>&1 \
    | tee "$C/mac-build.log"
  tb=$(secs $t0)
  sign=(python3 "$REPO/.github/mac_signing.py" run --)
  [ -z "${MAC_SIGN_IDENTITY:-}" ] || sign=()
  MBUI_BUILD=$n SF_SRC="$REPO" "${sign[@]}" bash "$WORK/scripts/mac-app.sh" sign 2>&1 | tee "$C/mac-sign.log"
  # (mac-app.sh's for the core asked: out/mac, or the Pion core's out/mac-pion, never the other's)
  local macout=$WORK/out/mac
  [ "$CORE" = ts ] || macout=$WORK/out/mac-pion
  case $variant in
    stable) zip=$macout/stillfail-$n-arm64-mac.zip ;;
    beta) zip=$macout/stillfail-beta-$n-arm64-mac.zip ;;
    monoid) zip=$macout/monoid-$n-arm64-mac.zip ;;
    monoid-beta) zip=$macout/monoid-beta-$n-arm64-mac.zip ;;
  esac
  [ -f "$zip" ] || { echo "beta: no zip of the app" >&2; exit 1; }
  # (UNSIGNED=1, as scripts/release.sh's: trying it out, signed ad hoc; never put)
  grep -q '^codesign: Authority=' "$C/mac-sign.log" || [ -n "${UNSIGNED:-}" ] || { echo "beta: the app is not signed with an identity" >&2; exit 1; }
  cp "$zip" "$RELEASE_DIR/mac/app-$variant.zip"
  local dmg="${zip%.zip}.dmg"
  local dmg_note=""
  if [ -f "$dmg" ]; then
    cp "$dmg" "$RELEASE_DIR/mac/app-$variant.dmg"
    dmg_note=", dmg $(wc -c < "$dmg" | tr -d ' ') bytes"
  fi
  summary "- macOS app ($variant) 0.1.$n: $(wc -c < "$zip" | tr -d ' ') bytes${dmg_note}, $(grep '^codesign: Authority=' "$C/mac-sign.log" | head -1 | sed 's/^codesign: //'); built in $tb s, signed and packaged in $(secs $t0) s"
}

# The Windows app's installer as win.sh setup made it (windows/setup.c: the program, the engine's and the shell's DLLs
# and core.hbc packed after it, put into %LOCALAPPDATA%\Programs\stillfail-mbui), signed (RELEASE_SIGNING_KEY: its
# .sig, which the feed carries; the app updates itself to it as still.fail's desktop app did)
win() {
  local t0=$(now) n setup exe name arch=${MBUI_WIN_ARCH:-x64} part=win out=$A/out/setup
  case $arch in x64) ;; arm64) part=win-arm64 out=$A/out/setup-arm64 ;; *) echo "beta: win: MBUI_WIN_ARCH is x64 or arm64, not $arch" >&2; exit 1 ;; esac
  # (win.sh setup's for the core asked: out/setup[-arm64], or the Pion core's out/setup-pion[-arm64])
  [ "$CORE" = ts ] || out=${out/out\/setup/out\/setup-pion}
  n=$(build_number)
  setup=$out/stillfail-setup-0.1.$n.exe
  [ -f "$setup" ] || { echo "beta: no $setup (win.sh setup)" >&2; exit 1; }
  # (what it packed, beside it: the Hermes core's core.hbc, or none and nothing of Hermes for the Pion core's)
  if [ "$CORE" = ts ]; then
    [ -f "$out/files/core.hbc" ] || { echo "beta: $setup packs no core.hbc: no installer of the Hermes core's" >&2; exit 1; }
  else
    sh "$WORK/scripts/check-zero-hermes.sh" windows "$out/files" "$out/files/"*.exe "$out/files/"*.dll || exit 1
  fi
  # (signed in a directory of this run's own: two runs on one MBUI_CACHE, of either core, never write over each other)
  local sig
  sig=$(mktemp -d "$C/$part-sig.XXXXXX")
  local cleanup
  printf -v cleanup 'rm -rf -- %q' "$sig"
  trap "$cleanup" EXIT
  rm -rf "$RELEASE_DIR/$part" && mkdir -p "$RELEASE_DIR/$part/win"
  name=win/stillfail-mbui-$n-$arch-win.exe
  exe=$sig/$(basename "$name")
  cp "$setup" "$exe"
  # its raw form (setup.c --raw), its hash in the signed words, beside it zstd'd, as scripts/release.sh desktop-win's;
  # without it, put all the same, with no deltas. (ARM64's, which this x64 machine cannot run: the one win.sh setup
  # wrote as it packed, MBUI_SETUP_RAW, beside it)
  local raw=
  if [ "$arch" != x64 ]; then
    [ ! -s "$setup.raw" ] || { cp "$setup.raw" "$exe.raw" && raw=$exe.raw; }
  elif "$exe" --raw "$exe.raw" && [ -s "$exe.raw" ]; then raw=$exe.raw; fi
  [ -n "$raw" ] || echo "beta: warning: $name: no raw form: no deltas to it" >&2
  node "$REPO/scripts/release-sign.ts" file "$exe" --kind stillfail-desktop-win --build "$n" ${raw:+--raw "$raw"}
  cp "$exe" "$RELEASE_DIR/$part/$name"
  [ -z "$raw" ] || { node "$REPO/scripts/release-deltas.ts" --zst "$raw" "$RELEASE_DIR/$part/$name.raw.zst" && rm -f "$raw"; }
  feed "$part" "$n" "$name" "$exe" "$exe.sig"
  summary "- Windows app ($arch) 0.1.$n: its installer $(wc -c < "$exe" | tr -d ' ') bytes, signed in $(secs $t0) s"
}

# The Linux app as linux.sh built and put it (the program, the engine's and the shell's libraries, core.hbc), with its
# icon (linux/AppIcon-<mac-icon.swift's hash>.png: drawn on a Mac) and the script that installs it for the person who
# unpacks it (linux/install.sh), in one folder, still.fail-mbui/, tarred
linux() {
  local t0=$(now) n dir arch name tgz stage icon
  n=$(build_number)
  # (linux.sh's program, out/pion-ui/linux/stillfail, with what is beside it; STILLFAIL_CORE=pion's in linux-pion, with
  # no core.hbc, held by check-zero-hermes.sh, its CORE saying so to install.sh)
  local exe core=$CORE dir=$A/out/pion-ui/linux
  [ "$core" = ts ] || dir=$A/out/pion-ui/linux-pion
  exe=$dir/stillfail
  [ -f "$exe" ] || { echo "beta: no $exe (linux.sh build, put)" >&2; exit 1; }
  icon=$A/linux/AppIcon-$(sha256sum "$A/scripts/mac-icon.swift" | cut -c1-12).png
  [ -f "$icon" ] || { echo "beta: no $icon (scripts/mac-icon.swift changed: swift scripts/mac-icon.swift --png $icon, on a Mac)" >&2; exit 1; }
  arch=$(uname -m | sed 's/x86_64/x64/; s/aarch64/arm64/')
  # (each machine's its own feed, so an app is offered only its own machine's builds: x64's the part linux, as it was)
  local part=linux
  [ "$arch" = x64 ] || part=linux-$arch
  # (staged in a directory of this run's own: two runs on one MBUI_CACHE, of either core, never write over each other)
  local stage_root
  stage_root=$(mktemp -d "$C/linux-stage.XXXXXX")
  local cleanup
  printf -v cleanup 'rm -rf -- %q' "$stage_root"
  trap "$cleanup" EXIT
  stage=$stage_root/still.fail-mbui
  mkdir -p "$stage"
  cp "$exe" "$stage/stillfail"
  if [ "$core" = pion ]; then
    cp "$dir"/lib*.so* "$A/linux/install.sh" "$stage/"
  else
    cp "$dir"/lib*.so* "$dir/core.hbc" "$A/linux/install.sh" "$stage/"
  fi
  echo "$core" > "$stage/CORE"
  # Bundle `stillfail-updater` (linux-x64 / linux-arm64): prefer CI-prebuilt `MBUI_UPDATER_BIN`, else build via Pion.
  local updater_bin="${MBUI_UPDATER_BIN:-}"
  if [ -z "$updater_bin" ] || [ ! -x "$updater_bin" ]; then
    local cached_updater="$C/linux-updater/stillfail-updater-linux-$arch"
    mkdir -p "$C/linux-updater"
    bash "$REPO/pion/updater/scripts/build.sh" "linux-$arch" "$cached_updater"
    updater_bin="$cached_updater"
  fi
  cp "$updater_bin" "$stage/stillfail-updater"
  chmod +x "$stage/stillfail-updater"
  cp "$icon" "$stage/icon.png"
  echo "0.1.$n" > "$stage/VERSION"
  [ "$core" = ts ] || sh "$A/scripts/check-zero-hermes.sh" linux "$stage" "$stage/stillfail" "$stage/stillfail-updater" "$stage"/lib*.so* || exit 1
  rm -rf "$RELEASE_DIR/$part" && mkdir -p "$RELEASE_DIR/$part/linux"
  name=linux/stillfail-mbui-$n-$arch-linux.tar.gz
  tgz=$RELEASE_DIR/$part/$name
  tar -C "$stage_root" -czf "$tgz" still.fail-mbui
  local linux_sig=""
  # Fail closed on main (production publish) so Linux releases never ship unsigned; bind the gunzipped tar hash
  # (--raw-archive) and 90-day expiry into the Ed25519 signature so delta reconstruction cannot be tampered with.
  if [ -n "${RELEASE_SIGNING_KEY:-}" ] || [ "${GITHUB_REF:-}" = refs/heads/main ]; then
    local linux_expires=$(( $(date +%s) + 7776000 ))
    node "$REPO/scripts/release-sign.ts" file "$tgz" --kind stillfail-desktop-linux --build "$n" \
      --expires "$linux_expires" --raw-archive
    linux_sig="$tgz.sig"
  fi
  feed "$part" "$n" "$name" "$tgz" "$linux_sig"
  summary "- Linux app 0.1.$n ($arch): $(wc -c < "$tgz" | tr -d ' ') bytes, tarred in $(secs $t0) s"
}

# fetched back and the same bytes as made: from R2 itself through Cloudflare's API when there is a token (R2 reads what
# was written, at once: no waiting for it to show), else from the public URL; a request the network drops is
# tried again by curl itself (--retry: its network errors, not a wait for the object)
# (into a file, and its bytes read only once curl said it got them all: piped to shasum, a fetch cut off by --max-time
# was hashed as it stood, and the retries' bytes after it, linux x64's 36 MB taking 74 s from GitHub's runner on main
# 57dd8b8e, said "not as made" of what was put whole. A fetch that stalls gives up by its speed, not a fixed time)
# (and a connection not made in 15 s given up and tried again, as scripts/release-put.sh's: curl's own wait for one is
# 300 s, and the Windows installer's check said nothing for the 150 s its step waits after the put, main d2791c4f,
# 41379568722, 2026-11-02)
md5_of() { if command -v md5sum > /dev/null; then md5sum "$1" | cut -d' ' -f1; else md5 -q "$1"; fi; }
check_put() {
  local name=$1 file=$2 want got= account back limits="--connect-timeout 15 --speed-limit 1024 --speed-time 30"
  # (R2 said it wrote these very bytes: scripts/release-put.sh's receipt)
  local receipt="$C/put-receipts/$(printf %s "$name" | tr / _)"
  if [ -f "$receipt" ] && [ "$(cat "$receipt")" = "$(md5_of "$file")" ]; then echo "beta: $name as made, by R2's own answer"; return 0; fi
  want=$(shasum -a 256 "$file" | cut -d' ' -f1)
  back=$(mktemp)
  if [ -n "${CLOUDFLARE_API_TOKEN:-}" ]; then
    account=${CLOUDFLARE_ACCOUNT_ID:-$(curl -fsS $limits --retry 4 --retry-all-errors -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" https://api.cloudflare.com/client/v4/accounts | grep -o '"id":"[0-9a-f]\{32\}"' | head -1 | cut -d'"' -f4)}
    curl -fsS $limits --retry 4 --retry-all-errors -o "$back" -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
      "https://api.cloudflare.com/client/v4/accounts/$account/r2/buckets/stillfail-releases/objects/$name" 2>/dev/null \
      && got=$(shasum -a 256 "$back" | cut -d' ' -f1)
  else
    curl -fsS $limits --retry 4 --retry-all-errors -o "$back" "$ORIGIN/releases/$name" 2>/dev/null \
      && got=$(shasum -a 256 "$back" | cut -d' ' -f1)
  fi
  rm -f "$back"
  [ "$got" = "$want" ] && return 0
  echo "beta: $name is not as made in the bucket (sha256 ${got:-not fetched}, made $want)" >&2
  return 1
}

# The seconds the deltas may take at NOW ($1, epoch seconds; now when none): STILLFAIL_DELTAS_SECONDS (60), and no
# more than leaves 35 s of the job (JOB_END, written by its first step) for the put after them (release-put.sh --files
# ~5 s, check_put, --feeds ~2 s: 10-12 s in all) and the job's end (upload-artifact ~2 s; on Windows its post steps
# ~5 s more). 0 or less: no deltas, the package put without them.
# (main 44efbac9, preview 43981921907, 2026-11-17: linux x64 began its put with 60 s of the job left, gave them all to
# its deltas and was cancelled 11 ms after its feed was put; the Windows app's, 24 s left, spent them on its deltas
# and its signed installer never went out. With 25 s: the Windows app's put, 12 s, its upload and post steps, 7 s, all
# done and the job cancelled at its 300 s as it completed, main bd0f01ab, 43990130513, 2026-11-17)
deltas_deadline() {
  local dl=${STILLFAIL_DELTAS_SECONDS:-60} t=${1:-} room
  [ -n "$t" ] || t=$(date +%s)
  if [ -n "${JOB_END:-}" ]; then
    room=$(( JOB_END - t - 35 ))
    [ "$room" -ge "$dl" ] || dl=$room
  fi
  echo "$dl"
}

publish() {
  local part=${1:-} t0=$(now) name n dir dl
  # (the Pion core's apps go on no feed yet: an installed app updates to what its feed says)
  [ "$CORE" = ts ] || { echo "beta: publish: STILLFAIL_CORE=pion has no feed: nothing of it is put" >&2; exit 1; }
  dir=$RELEASE_DIR/$part
  n=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["versionCode"])' "$dir/$part/mbui/latest.json")
  name=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["file"])' "$dir/$part/mbui/latest.json")
  cp "$dir/$name" "$C/last-$part"
  # (a Linux archive says its core: the Hermes core's alone goes on, CORE ts or, from before, none)
  case $name in
    *.tar.gz)
      local core
      core=$(tar -xzOf "$dir/$name" still.fail-mbui/CORE 2>/dev/null || echo ts)
      [ "$core" = ts ] || { echo "beta: publish: $name runs the $core core, not ts" >&2; exit 1; } ;;
  esac
  # (wrangler's, when Cloudflare's API cannot be used: without the token)
  [ -n "${CLOUDFLARE_API_TOKEN:-}" ] || (cd "$REPO/cloud" && pnpm install --frozen-lockfile --prefer-offline > /dev/null)
  rm -rf "$C/put-receipts"
  dl=$(deltas_deadline)
  if [ "$dl" -gt 0 ]; then
    node "$REPO/scripts/release-deltas.ts" "$dir" --releases "$ORIGIN/releases" --deadline "$dl" || echo "beta: no deltas" >&2
  else
    echo "::warning::beta: ${JOB_END:+$(( JOB_END - $(date +%s) )) s of the job left: }no deltas, so that $name goes out" >&2
  fi
  STILLFAIL_PUT_RECEIPTS="$C/put-receipts" sh "$REPO/scripts/release-put.sh" --files "$dir"
  local tp=$(secs $t0)
  check_put "$name" "$C/last-$part" || { echo "beta: $name did not come back as made: the feed stays as it was" >&2; exit 1; }
  local tc=$(secs $t0)
  sh "$REPO/scripts/release-put.sh" --feeds "$dir"
  summary "- put $name (${tp} s), checked (${tc} s), the feed: $ORIGIN/releases/$part/mbui/latest.json, $ORIGIN/releases/latest/$part-mbui ($(secs $t0) s)"
}

case "${1:-}" in
  tools) tools "${2:-}" ;;
  build) build ;;
  mac) mac ;;
  win) win ;;
  linux) linux ;;
  changed) changed "$2" ;;
  publish) publish "$2" ;;
  deltas-deadline) deltas_deadline "${2:-}" ;;
  *) sed -n '2,20p' "$0"; exit 1 ;;
esac
