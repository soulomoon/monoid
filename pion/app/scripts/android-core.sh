# Sourced by scripts/android-pion.sh: the still.fail core's parts for the APK (client/hermes-host/android_core.c on the
# engine; its C API client/hermes-host/engine/engine.h), into $jni and $apk/assets: the prebuilt engine and shell
# (SF_SRC: still.fail's checkout; `node scripts/native.ts path engine|shell android-arm64` there, prebuilt or built by
# it), libhermes.so from React Native's hermes-android (the Hermes the engine is built against, from Maven Central),
# and the core as Hermes bytecode (scripts/core.sh hermes; ENTRY picks the core's entry).
#   HBC_CACHE (a directory: CI's): core.hbc kept there by what it is made of (scripts/core.sh hermes).
H="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SF_SRC=${SF_SRC:-$(cd "$H/../../.." && pwd)}

# A .so of an AAR on Maven Central (GROUP/ARTIFACT VERSION FILE LIB SHA-256), fetched once and checked (mbui's
# platform/apk fetch: kept in $APK_CACHE), into $jni.
aar_lib() {
  local aar
  aar=$("$H/platform/apk" fetch "$(echo ${1%/*} | tr . /)/${1#*/}/$2/$3" "$5") || exit 1
  unzip -o -q -j "$aar" jni/arm64-v8a/$4 -d $jni
}

# the .so files, which the UI's JNI library links against
app_libs() {
  local engine shell
  engine=$(cd "$SF_SRC" && node scripts/native.ts path engine android-arm64)
  shell=$(cd "$SF_SRC" && node scripts/native.ts path shell android-arm64)
  cp -p $engine/libstillfail_hermes.so $engine/libjsi.so $engine/libc++_shared.so $shell/libstillfail_shell.so $jni/
  # Hermes as React Native 0.81.4 has it, and the fbjni it needs (libc++_shared.so is the engine's, the NDK's, which
  # fbjni's AAR carries an older copy of)
  aar_lib com.facebook.react/hermes-android 0.81.4 hermes-android-0.81.4-release.aar libhermes.so \
    c883c5e24b1361d30a0c2f21cc40be41291648f19598f70f2a018e910d96b041
  aar_lib com.facebook.fbjni/fbjni 0.7.0 fbjni-0.7.0.aar libfbjni.so \
    7e319ae110ac5e5ef18904170aea5c3e753e915d196699d7fd39d36c8e1dfe36
  echo "core parts: $(cd $jni && for f in *.so; do printf '%s %s, ' $f $(size $f); done)"
}

# the core's bytecode, which only the APK carries (HBC_CACHE: scripts/core.sh hermes keeps it there by its inputs)
app_assets() {
  SF_SRC=$SF_SRC "$H/core.sh" hermes \
    || { echo "android-pion.sh: no core for the app (scripts/core.sh hermes failed)" >&2; exit 1; }
  cp -p out/core/core.hbc $apk/assets/
  echo "core.hbc $(size $apk/assets/core.hbc)"
}

