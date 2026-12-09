#!/bin/bash
# The real bundle hook and its environment reader, with dummy core assets. Foundation alone; no iOS SDK or network.
set -euo pipefail
D=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/out/core" "$T/hermes/hermes.framework" "$T/MBUI.app/PlugIns/Share.appex"
printf core > "$T/out/core/core.hbc"
printf framework > "$T/hermes/hermes.framework/hermes"
cp "$D/../ios/Info.plist" "$T/MBUI.app/Info.plist"
cp "$D/../ios/Share-Info.plist" "$T/MBUI.app/PlugIns/Share.appex/Info.plist"
(
  cd "$T"
  . "$D/ios-bundle.sh"
  HERMES_SLICE=$T/hermes APPDIR=$T/MBUI.app MBUI_IOS_PRODUCT=monoid app_bundle
)
for p in "$T/MBUI.app/Info.plist" "$T/MBUI.app/PlugIns/Share.appex/Info.plist"; do
  [ "$(plutil -extract CFBundleName raw -o - "$p")" = monoid ]
  [ "$(plutil -extract CFBundleDisplayName raw -o - "$p")" = monoid ]
done
# (the share extension's words: its own, in every language, the app's name put in as it runs)
! plutil -extract MBUIShareTaken raw -o - "$T/MBUI.app/PlugIns/Share.appex/Info.plist" >/dev/null 2>&1
for lang in en zh-Hans zh-Hant ja ko; do
  strings="$T/MBUI.app/$lang.lproj/InfoPlist.strings"
  [ -f "$strings" ]
  plutil -lint -s "$strings"
  for key in NSPhotoLibraryAddUsageDescription NSPhotoLibraryUsageDescription NSCameraUsageDescription NSMicrophoneUsageDescription NSFaceIDUsageDescription; do
    [ -n "$(plutil -extract "$key" raw -o - "$strings")" ]
  done
  share="$T/MBUI.app/PlugIns/Share.appex/$lang.lproj/Share.strings"
  plutil -lint -s "$share"
  for key in extTaking extTaken extPartial extFailed extDone; do
    [ -n "$(plutil -extract "$key" raw -o - "$share")" ]
  done
  plutil -extract extPartial raw -o - "$share" | grep -q '{names}'
done
clang -fobjc-arc -framework Foundation "$D/ios-product-test.m" "$D/../ios/share_said.m" -o "$T/product-test"
"$T/product-test" "$T/MBUI.app/Info.plist"
