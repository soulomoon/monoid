#!/bin/bash
# The Android app: the pure-Pion UI (pion/app/packages/stillfail_host) on invar's host and the pure-Pion core
# (STILLFAIL_CORE=pion, zero Hermes), built by scripts/android-pion.sh into out/pion-ui/android/app-$VARIANT.apk (arm64-v8a): VARIANT debug (the
# default: still.fail dev, fail.still.android.dev), release (still.fail preview, fail.still.mbui), stable and beta
# still.fail's Android app's own (fail.still.android, fail.still.android.beta: android/apk.json), monoid and
# monoid-beta monoid's (build.monoid.android, .beta: the same app on monoid's cloud).
#   scripts/android.sh [build]     the APK
#   scripts/android.sh install     it installed (`adb install -r`) on the device adb has (ADB_SERIAL: which)
#   scripts/android.sh run         it installed and opened (invar's MainActivity)
#   scripts/android.sh log [N]     logcat's last N lines (40) of the app (invar, the host's tag; mbui; StillfailTiming), the core
#                                  (StillFailCore, packages/stillfail_host/native/stillfail_host_android.c), its crashes, and MBUI_LOG_TAGS'
D="$(cd "$(dirname "$0")" && pwd)"
. "$D/env.sh"
case ${STILLFAIL_UI:-pion} in pion) ;; *) echo "android.sh: the UI is pion's alone, not $STILLFAIL_UI" >&2; exit 1 ;; esac
case ${STILLFAIL_CORE:-pion} in pion) ;; *) echo "android.sh: the core is pion's alone, not $STILLFAIL_CORE" >&2; exit 1 ;; esac
[ "${ABI:-arm64-v8a}" = arm64-v8a ] || { echo "android.sh: arm64-v8a alone" >&2; exit 1; }
case "${VARIANT:-debug}" in
  release) id=fail.still.mbui ;;
  stable) id=fail.still.android ;;
  beta) id=fail.still.android.beta ;;
  monoid) id=build.monoid.android ;;
  monoid-beta) id=build.monoid.android.beta ;;
  *) id=fail.still.android.dev ;;
esac
APK=${APK:-$A/out/pion-ui/android/app-${VARIANT:-debug}.apk}
adb_() { adb ${ADB_SERIAL:+-s "$ADB_SERIAL"} "$@"; }
case ${1:-build} in
  build) exec bash "$D/android-pion.sh" ;;
  install) adb_ install -r "$APK" ;;
  run) adb_ install -r "$APK" && adb_ shell am start -n "$id/dev.invar.MainActivity" ;;
  # shellcheck disable=SC2086 # MBUI_LOG_TAGS: more of logcat's TAG:LEVEL filters
  log) adb_ logcat -d -s invar:I mbui:I StillFailCore:* StillfailTiming:* ${MBUI_LOG_TAGS:-} AndroidRuntime:E DEBUG:* libc:* | tail -"${2:-40}" ;;
  *) echo "android.sh: build, install, run or log, not $1" >&2; exit 1 ;;
esac
