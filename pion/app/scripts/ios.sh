#!/bin/bash
# The iOS app: the pure-Pion UI (pion/app/packages/stillfail_host_ts) on still.fail's core in Hermes, linked by
# link-stillfail-ts.sh with the core's engine (client/hermes-host/apple_core.mm as out/core/<target>/libmbui_core.a),
# the shell's .a and Hermes (scripts/core.sh apple: the simulator's aarch64-apple-ios-sim, a device's aarch64-apple-ios),
# packed as still.fail's (ios/Info.plist), with its share extension (ios/ios_share.m as PlugIns/Share.appex: what another
# app shares, kept for the app in the app group the two share, group.<its id>, MBUIAppGroup in both Info.plists), its
# asset catalog and what it carries: Frameworks/hermes.framework (React Native 0.81.4's, the simulator's or the
# device's slice) and core.hbc.
#   scripts/ios.sh [build]
#   scripts/ios.sh run     the simulator's app (built first when there is none) installed on a simulator of its own
#                          (MBUI_IOS_DEVICE, default ios-mbui-sf: made when missing, never another's), booted, and
#                          launched; ENV="K=V;K2=V2" its environment, its stderr out/ios/app.log; says "<id>: <pid>"
#   scripts/ios.sh log [N] that log's last N lines (40)    scripts/ios.sh stop   the app ended
# MBUI_IOS_SDK      iphonesimulator (the default: the simulator's app in out/ios, ad hoc signed) or iphoneos: a device's,
#                   in out/ios-device, its Info.plist saying iPhoneOS, left unsigned (its packer signs it: testflight.sh)
# MBUI_IOS_ID       its bundle id (default fail.still.mbui.debug); MBUI_IOS_BUILD its CFBundleVersion (default the
#                   checkout's commits), MBUI_IOS_VERSION its marketing version (default 0.1.<build>)
# MBUI_IOS_PRODUCT  stillfail (the default) or monoid: one monoid identity for TestFlight and the App Store (its names,
#                   and the cloud and product its Info.plist's MBUIEnvironment says before the core starts)
# STILLFAIL_POSTHOG {host, key}: PostHog's project its crash reports go to (Info.plist StillfailPosthogHost/Key, read by
#                   pion/app/packages/stillfail_host/native/stillfail_reports_apple.m); none, it sends nothing.
# STILLFAIL_CORE    ts (the default, what ships: the Hermes core above) or pion: the app on pion/client-core's core
#                   (packages/stillfail_host's library, link-stillfail.sh, with the shell's .a alone: core.sh
#                   shell-apple), carrying no Hermes framework and no core.hbc, held to that by check-zero-hermes.sh;
#                   its files where apple_core.mm keeps the Hermes core's (Application Support/<its id>/core); in
#                   out/ios-pion (out/ios-device-pion), apart from the Hermes core's app
set -eE
trap 'echo "ios.sh: line $LINENO: \`$BASH_COMMAND\` failed ($?)" >&2' ERR
D="$(cd "$(dirname "$0")" && pwd)"
. "$D/env.sh"
case ${1:-build} in build | run | log | stop) ;; *) echo "ios.sh: build, run, log or stop, not $1" >&2; exit 1 ;; esac
case ${STILLFAIL_UI:-pion} in pion) ;; *) echo "ios.sh: the UI is pion's alone, not $STILLFAIL_UI" >&2; exit 1 ;; esac
export STILLFAIL_CORE=${STILLFAIL_CORE:-ts}
case $STILLFAIL_CORE in ts | pion) ;; *) echo "ios.sh: STILLFAIL_CORE is ts or pion, not $STILLFAIL_CORE" >&2; exit 1 ;; esac
cd "$A"
IOS_SDK=${MBUI_IOS_SDK:-iphonesimulator}
case $IOS_SDK in
  iphonesimulator)
    OUT=out/ios MIN=-mios-simulator-version-min=17.0 PLAT=ios-sim CORE_TARGET=aarch64-apple-ios-sim
    HERMES_SLICE=out/core/hermes/Library/Frameworks/universal/hermes.xcframework/ios-arm64_x86_64-simulator ;;
  iphoneos)
    OUT=out/ios-device MIN=-miphoneos-version-min=17.0 PLAT=ios CORE_TARGET=aarch64-apple-ios
    HERMES_SLICE=out/core/hermes/Library/Frameworks/universal/hermes.xcframework/ios-arm64 ;;
  *) echo "ios.sh: MBUI_IOS_SDK $IOS_SDK: iphonesimulator or iphoneos" >&2; exit 1 ;;
esac
# (the Pion core's app apart from the Hermes core's, so `run` never takes the other's left there)
[ "$STILLFAIL_CORE" = ts ] || OUT=$OUT-pion
APPDIR=$OUT/MBUI.app
BID=${MBUI_IOS_ID:-fail.still.mbui.debug}
if [ -z "${MBUI_IOS_BUILD:-}" ] && n=$(git -C "$A" rev-list --count HEAD 2>/dev/null); then MBUI_IOS_BUILD=$n; fi
if [ "${1:-build}" != build ]; then
  [ $IOS_SDK = iphonesimulator ] || { echo "ios.sh: $1 is the simulator's (MBUI_IOS_SDK=$IOS_SDK)" >&2; exit 1; }
  DEV_NAME=${MBUI_IOS_DEVICE:-ios-mbui-sf} LOG=$A/$OUT/app.log
  # the simulator's id when it exists, booted or not (nothing made)
  device_id() {
    xcrun simctl list devices -j | python3 -c "
import json,sys
for ds in json.load(sys.stdin)['devices'].values():
  for x in ds:
    if x['name']=='$DEV_NAME' and x.get('isAvailable'): print(x['udid']); sys.exit()"
  }
  # it booted, made first where missing: an iPhone Pro of the newest runtime that supports one (else its first iPhone)
  device() {
    local id rt_dt
    id=$(device_id)
    if [ -z "$id" ]; then
      rt_dt=$(xcrun simctl list runtimes -j | python3 -c "
import json,re,sys
for r in reversed([x for x in json.load(sys.stdin)['runtimes'] if x['platform']=='iOS' and x['isAvailable']]):
  s=r.get('supportedDeviceTypes',[])
  t=[x for x in s if re.fullmatch(r'iPhone \\d+ Pro',x['name'])] or [x for x in s if x.get('productFamily')=='iPhone']
  if t: print(r['identifier'],t[0]['identifier']); sys.exit()
sys.exit(1)") || { echo "ios.sh: no iOS runtime supports an iPhone" >&2; return 1; }
      id=$(xcrun simctl create "$DEV_NAME" "${rt_dt#* }" "${rt_dt% *}")
    fi
    xcrun simctl boot "$id" 2>/dev/null || true
    # (until it has booted: simctl's own wait, no time guessed)
    xcrun simctl bootstatus "$id" -b > /dev/null || { echo "ios.sh: $DEV_NAME did not boot" >&2; return 1; }
    echo "$id"
  }
  case $1 in
    log) tail -"${2:-40}" "$LOG"; exit ;;
    stop) ID=$(device_id); [ -z "$ID" ] || xcrun simctl terminate "$ID" "$BID" 2>/dev/null || true; exit 0 ;;
  esac
  [ -x "$A/$APPDIR/mbui" ] || bash "$D/ios.sh" build
  ID=$(device)
  xcrun simctl install "$ID" "$A/$APPDIR"
  mkdir -p "$(dirname "$LOG")"
  # the app's environment: SIMCTL_CHILD_<name> for each of ENV's
  IFS=';' read -ra kv <<< "${ENV:-}"
  for x in "${kv[@]}"; do [ -z "$x" ] || export "SIMCTL_CHILD_$x"; done
  : > "$LOG"; : > "$LOG.launch"
  # (`simctl launch` says "<id>: <pid>" once the app is up, then can sit on for minutes on a loaded Mac: its line
  # waited for, not its end)
  xcrun simctl launch --terminate-running-process --stdout="$LOG.stdout" --stderr="$LOG" "$ID" "$BID" > "$LOG.launch" 2>&1 &
  node "$D/waitfor.mjs" --deadline 120 --what "$BID launched" --log "$LOG.launch" --line "^$BID: [0-9]+|rror" > /dev/null || true
  grep -E "^$BID: [0-9]+" "$LOG.launch" || { cat "$LOG.launch" >&2; echo "ios.sh: $BID did not start" >&2; exit 1; }
  exit 0
fi
SDK=$(xcrun --sdk $IOS_SDK --show-sdk-path)
CC="$(xcrun --sdk $IOS_SDK -f clang) -arch arm64 $MIN -isysroot $SDK"
# the asset catalog: the icon (scripts/mac-icon.swift, still.fail's black face and, for a dark Home Screen, its white
# one; made once for each version of its script) and the launch screen's ground (Paper: the page's paper, light and
# dark, as Android's windowBackground is, so opening does not flash white or black)
ASSETS=$A/out/ios-assets-$(cat "$D/mac-icon.swift" "$D/ios.sh" | shasum -a 256 | cut -c1-12)/Assets.xcassets
if [ ! -f "$ASSETS/AppIcon.appiconset/icon.png" ]; then
  mkdir -p "$ASSETS/AppIcon.appiconset" "$ASSETS/Paper.colorset"
  echo '{"info":{"author":"xcode","version":1}}' > "$ASSETS/Contents.json"
  echo '{"images":[{"filename":"icon.png","idiom":"universal","platform":"ios","size":"1024x1024"},{"appearances":[{"appearance":"luminosity","value":"dark"}],"filename":"icon-dark.png","idiom":"universal","platform":"ios","size":"1024x1024"}],"info":{"author":"xcode","version":1}}' \
    > "$ASSETS/AppIcon.appiconset/Contents.json"
  paper() { echo "{\"color\":{\"color-space\":\"srgb\",\"components\":{\"red\":\"0x$1\",\"green\":\"0x$2\",\"blue\":\"0x$3\",\"alpha\":\"1.000\"}},\"idiom\":\"universal\"$4}"; }
  echo "{\"colors\":[$(paper F5 F3 EF),$(paper 1B 1C 1F ',"appearances":[{"appearance":"luminosity","value":"dark"}]')],\"info\":{\"author\":\"xcode\",\"version\":1}}" \
    > "$ASSETS/Paper.colorset/Contents.json"
  swift "$D/mac-icon.swift" --ios "$ASSETS/AppIcon.appiconset/icon.png" > /dev/null
  swift "$D/mac-icon.swift" --ios stable-dark "$ASSETS/AppIcon.appiconset/icon-dark.png" > /dev/null
fi
T0=$(python3 -c 'import time;print(time.time())')
rm -rf $APPDIR && mkdir -p $APPDIR
# the core's parts for this target (Hermes's xcframework, the engine, the shell's .a, core.hbc; the Pion core's: the
# shell's .a alone)
if [ "$STILLFAIL_CORE" = pion ]; then
  bash "$D/core.sh" shell-apple $CORE_TARGET > $OUT.core.log 2>&1 || { cat $OUT.core.log; exit 1; }
else
  bash "$D/core.sh" apple $CORE_TARGET > $OUT.core.log 2>&1 || { cat $OUT.core.log; exit 1; }
fi
cat $OUT.core.log
# what the app is signed with: the app group it shares with its share extension; the simulator reads it from the
# binary itself (its __TEXT,__entitlements, as Xcode puts them there), a device from the signature
ENT=$OUT/app.entitlements SECT=
plutil -create xml1 $ENT
/usr/libexec/PlistBuddy -c "Add :com.apple.security.application-groups array" \
  -c "Add :com.apple.security.application-groups:0 string group.$BID" $ENT
[ $IOS_SDK != iphonesimulator ] || SECT="-Wl,-sectcreate,__TEXT,__entitlements,$ENT"
# the engine, the shell (and what it needs of the system: scripts/core.sh shell's native-static-libs for iOS), Hermes
SYSTEM=(-framework AuthenticationServices -framework Security -framework LocalAuthentication -framework SystemConfiguration
  -framework Network -framework CoreFoundation -framework MetricKit -liconv -Wl,-dead_strip)
if [ "$STILLFAIL_CORE" = pion ]; then
  shell_libs=$(bash "$D/core.sh" shell-libs $CORE_TARGET)
  # shellcheck disable=SC2086 # the shell's link line, a word each; SECT the entitlements', none or one
  STILLFAIL_CORE=pion STILLFAIL_UI_WORK=out/pion-ui/$PLAT-pion sh "$D/link-stillfail.sh" $PLAT $APPDIR/mbui \
    out/core/$CORE_TARGET/libstillfail_shell.a $shell_libs "${SYSTEM[@]}" $SECT
else
  # shellcheck disable=SC2086 # the core's link flags; SECT the entitlements', none or one
  STILLFAIL_UI_WORK=out/pion-ui/$PLAT sh "$D/link-stillfail-ts.sh" $PLAT $APPDIR/mbui \
    out/core/$CORE_TARGET/libmbui_core.a out/core/$CORE_TARGET/libstillfail_shell.a -F$HERMES_SLICE -framework hermes \
    -Wl,-rpath,@executable_path/Frameworks -lc++ "${SYSTEM[@]}" $SECT
fi
cp ios/Info.plist $APPDIR/Info.plist
plutil -replace CFBundleIdentifier -string $BID $APPDIR/Info.plist
# the host's display link asks for up to 120 frames a second: an iPhone with ProMotion lets an app have more than 60
# only where its Info.plist says so
plutil -replace CADisableMinimumFrameDurationOnPhone -bool YES $APPDIR/Info.plist
if [ -n "${MBUI_IOS_BUILD:-}" ]; then
  plutil -replace CFBundleVersion -string "$MBUI_IOS_BUILD" $APPDIR/Info.plist
  plutil -replace CFBundleShortVersionString -string "${MBUI_IOS_VERSION:-0.1.$MBUI_IOS_BUILD}" $APPDIR/Info.plist
fi
xcrun actool --compile $APPDIR --platform $IOS_SDK --minimum-deployment-target 17.0 --target-device iphone --target-device ipad \
  --app-icon AppIcon --output-partial-info-plist $OUT/assets-info.plist --errors --warnings \
  "$ASSETS" > $OUT/actool.log 2>&1 || { cat $OUT/actool.log; exit 1; }
/usr/libexec/PlistBuddy -c "Merge $OUT/assets-info.plist" $APPDIR/Info.plist > /dev/null
# the share extension: its own small program (NSExtensionMain its entry), its Info.plist the app's id and version, the
# app group both name; both signed with that group
EXT=$APPDIR/PlugIns/Share.appex
mkdir -p $EXT
$CC -fobjc-arc -O2 -fapplication-extension -Wl,-e,_NSExtensionMain -Wl,-application_extension $SECT \
  ios/ios_share.m ios/share_said.m -o $EXT/Share -framework Foundation -framework UIKit -framework UniformTypeIdentifiers -framework ImageIO
cp ios/Share-Info.plist $EXT/Info.plist
plutil -replace CFBundleIdentifier -string $BID.share $EXT/Info.plist
for k in CFBundleVersion CFBundleShortVersionString; do
  plutil -replace $k -string "$(/usr/libexec/PlistBuddy -c "Print :$k" $APPDIR/Info.plist)" $EXT/Info.plist
done
for p in $APPDIR/Info.plist $EXT/Info.plist; do plutil -replace MBUIAppGroup -string group.$BID $p; done
[ $IOS_SDK != iphoneos ] || bash "$D/platform/ios-metadata.sh" "$APPDIR/Info.plist" "$EXT/Info.plist"
. "$D/ios-bundle.sh"
app_bundle
# the Pion core's app: nothing of Hermes in the bundle, its program (and its extension's) loading and naming none
[ "$STILLFAIL_CORE" = ts ] || sh "$D/check-zero-hermes.sh" ios "$APPDIR" "$APPDIR/mbui" "$EXT/Share"
# what the app carries signed first, then the app (ad hoc: the simulator asks no more; a device's: the packer's)
if [ $IOS_SDK = iphonesimulator ]; then
  for f in $APPDIR/Frameworks/*; do [ -e "$f" ] && codesign -s - --force "$f" >/dev/null 2>&1; done
  codesign -s - --force --entitlements $ENT $EXT >/dev/null 2>&1
  codesign -s - --force --entitlements $ENT $APPDIR >/dev/null 2>&1
fi
T1=$(python3 -c 'import time;print(time.time())')
echo "built $A/$APPDIR ($BID) in $(python3 -c "print(round($T1-$T0,2))") s; binary $(stat -f %z $APPDIR/mbui) bytes"
