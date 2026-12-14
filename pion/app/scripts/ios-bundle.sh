# Sourced by ios.sh (and ios-product-test.sh): app_bundle puts what the iOS app carries into $APPDIR, from the
# app's own directory: its words (ios/*.lproj, and its share extension's ios/share/*.lproj), the
# product's identity (MBUI_IOS_PRODUCT: monoid's names and cloud; iOS has no macOS LSEnvironment, so the app reads the
# signed MBUIEnvironment before the core starts).
IOS_BUNDLE_D="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
app_bundle() {
  for lproj in "$IOS_BUNDLE_D"/../ios/*.lproj; do
    [ -d "$lproj" ] && cp -R "$lproj" "$APPDIR/"
  done
  # the share extension's words, its own (ios_share.m reads them in the person's language, the app's name put in)
  if [ -d "$APPDIR/PlugIns/Share.appex" ]; then
    for lproj in "$IOS_BUNDLE_D"/../ios/share/*.lproj; do
      [ -d "$lproj" ] && cp -R "$lproj" "$APPDIR/PlugIns/Share.appex/"
    done
  fi
  case ${MBUI_IOS_PRODUCT:-stillfail} in
    stillfail) ;;
    monoid)
      for p in "$APPDIR/Info.plist" "$APPDIR/PlugIns/Share.appex/Info.plist"; do
        plutil -replace CFBundleName -string monoid "$p"
        plutil -replace CFBundleDisplayName -string monoid "$p"
      done
      plutil -replace MBUIEnvironment -json '{"MBUI_CLOUD":"https://app.monoid.build","MBUI_PRODUCT":"monoid"}' "$APPDIR/Info.plist"
      ;;
    *) echo 'ios.sh: MBUI_IOS_PRODUCT must be stillfail or monoid' >&2; return 1 ;;
  esac
  echo "the core: the Pion core, linked in (no core.hbc, no framework)"
}
