# Sourced by ios.sh (and ios-product-test.sh): app_bundle puts what the iOS app carries into $APPDIR, from the
# current directory's out/core and $HERMES_SLICE: the core's bytecode, Hermes's framework (neither for the Pion core's
# app, STILLFAIL_CORE=pion), its words (ios/*.lproj, and its share extension's ios/share/*.lproj), the
# product's identity (MBUI_IOS_PRODUCT: monoid's names and cloud; iOS has no macOS LSEnvironment, so the app reads the
# signed MBUIEnvironment before the core starts) and PostHog's key (STILLFAIL_POSTHOG).
IOS_BUNDLE_D="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
app_bundle() {
  # (the Pion core's app, STILLFAIL_CORE=pion: neither)
  if [ "${STILLFAIL_CORE:-ts}" != pion ]; then
    cp -p out/core/core.hbc $APPDIR/core.hbc
    mkdir -p $APPDIR/Frameworks
    cp -R $HERMES_SLICE/hermes.framework $APPDIR/Frameworks/
  fi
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
  if [ -n "${STILLFAIL_POSTHOG:-}" ]; then
    host=$(plutil -extract host raw -o - "$STILLFAIL_POSTHOG") && key=$(plutil -extract key raw -o - "$STILLFAIL_POSTHOG") \
      && [ -n "$key" ] || { echo "ios.sh: no PostHog key in $STILLFAIL_POSTHOG" >&2; return 1; }
    plutil -replace StillfailPosthogHost -string "$host" $APPDIR/Info.plist
    plutil -replace StillfailPosthogKey -string "$key" $APPDIR/Info.plist
    echo "PostHog's key: in the Info.plist (crash reports go)"
  fi
  if [ "${STILLFAIL_CORE:-ts}" = pion ]; then
    echo "the core: the Pion core, linked in (no core.hbc, no hermes.framework)"
  else
    echo "the core: core.hbc $(wc -c < $APPDIR/core.hbc | tr -d ' ') bytes, hermes.framework $(du -sh $APPDIR/Frameworks/hermes.framework | cut -f1)"
  fi
}
