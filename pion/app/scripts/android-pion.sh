#!/bin/bash
# The Android APK (scripts/android.sh build): the pure-Pion UI (pion/app/packages/stillfail_host_ts) on still.fail's
# Hermes core (STILLFAIL_CORE=pion: packages/stillfail_host on the pure-Pion core, below), with the identity and
# variants of android/apk.json, into out/pion-ui/android/app-$VARIANT.apk.
#
# The UI's host is invar's (invar/packages/host's android_host.c, at pion/app's pinned rev): its Java is invar's
# (dev.invar.*, its android/app/src/main/java and jzlib). still.fail's own Java (android/app/src/main/java: StillfailApp,
# CoreHost, Reports, Crashes, BarTiming, Push, Adb*, ...) stays in its own package, dev.mbui, as in mbui's APK, and
# reaches invar's host through its public API (dev.invar.Host, MainActivity, Native, Natives, NativeViews, Notices,
# Keeps, Picks, Loopback): each file built with `import dev.invar.*;` after its package line, and CoreHost loading the
# JNI library invar's Native loads (libinvar_android.so) in mbui's libmbui.so's place; nothing else of it changed. So an
# installed APK of mbui's updates to this one in place: its classes, keys, files, Keystore aliases and preferences the
# app's as before. The JNI library is the UI's library, Pion's runtime and client/hermes-host/android_core.c (still.fail's
# dev.mbui.CoreHost natives), linked by pion/app/scripts/link-stillfail-ts.sh android with the engine
# (libstillfail_hermes.so), beside which go the core's other .so files and core.hbc as mbui's APK has them
# (scripts/android-core.sh app_libs, app_assets). The APK is packed by platform/apk (pion/app/tools/apk) from
# out/pion-ui/android/apk.json: android/apk.json with invar's namespace (R in dev.invar, which the app's Java sees
# through its import), these Java sources and resources (invar's first, then mbui's and the app's over them), the app's
# manifest with its components named whole (still.fail's dev.mbui.*, the host's dev.invar.*; each of the host's
# activities under its old name too, dev.mbui.<name>, an <activity-alias> carrying its intent filters, so the launcher's
# icon, links and shares an installed app had keep reaching it) and its dev.mbui.* meta-data said again as invar's
# MainActivity reads them (dev.invar.*), and R8 rules keeping dev.invar.** beside dev.mbui.**. Repacked by mbui's Delta
# (scripts/apk), the deflater installed apps apply deltas with and invar's the same, so a release's deltas to it apply.
#
#   STILLFAIL_CORE  ts (default: Hermes core via packages/stillfail_host_ts), pion (pure-Pion client-core via
#                   packages/stillfail_host + libstillfail_shell.so alone, zero Hermes / fbjni / core.hbc) or dual
#                   (packages/stillfail_host_dual: both, ts's parts and core.hbc beside the Pion core, android_core.c
#                   built -DSTILLFAIL_CORE_DUAL; which runs is chosen once a process, pion/app/native/core_mode_switch.h)
#   VARIANT  android/apk.json's variant (default debug); MBUI_BUILD its number (default 1)
#   MBUI_SYMBOLS=<file>: libinvar_android.so's function symbols written there, as mbui's scripts/android.sh writes
#            libmbui.so's (still.fail's release keeps them: scripts/crash-symbols.ts)
#   PIONC, PION_RT_SRC, ANDROID_NDK_HOME: as pion/app/scripts/link-stillfail.sh takes them
#   ANDROID_PION_STAGE_ONLY=1: stage Java, res-invar, proguard-rules.pro, AndroidManifest.xml, apk.json and apk.lock
#            into $ANDROID_PION_OUT (default out/pion-ui/android) without NDK, native linking, or platform/apk
#            (used by scripts/check-android-java.py so the PR compile gate shares this exact staging logic).
set -e
D="$(cd "$(dirname "$0")" && pwd)"
. "$D/env.sh"
if [ -n "${ANDROID_PION_APP_DIR:-}" ]; then
  A="$(cd "$ANDROID_PION_APP_DIR" && pwd)"
fi
cd "$A"
export VARIANT=${VARIANT:-debug}
export STILLFAIL_CORE=${STILLFAIL_CORE:-ts}
STAGE_ONLY=${ANDROID_PION_STAGE_ONLY:-0}
case "$STILLFAIL_CORE" in
  ts|pion|dual) ;;
  *) echo "android-pion.sh: STILLFAIL_CORE must be ts, pion or dual, not $STILLFAIL_CORE" >&2; exit 2 ;;
esac
if [ "$STAGE_ONLY" != 1 ]; then
  # (the APK's packer, platform/apk, built in out/mbui-tools where none is built from its sources)
  export MBUI_TOOLS_OUT=${MBUI_TOOLS_OUT:-$A/out/mbui-tools}
  SDK=${ANDROID_HOME:-$HOME/Library/Android/sdk}
  NDK=${ANDROID_NDK_HOME:-${ANDROID_NDK_LATEST_HOME:-$SDK/ndk/28.2.13676358}}
  [ -d "$NDK" ] || NDK=$(ls -d "$SDK"/ndk/* 2>/dev/null | sort -V | tail -1)
  [ -d "$NDK" ] || { echo "android-pion.sh: no Android NDK (ANDROID_NDK_HOME)" >&2; exit 1; }
  export ANDROID_NDK_HOME=$NDK ANDROID_HOME=$SDK
  HOST_TAG=$([ "$(uname)" = Darwin ] && echo darwin-x86_64 || echo linux-x86_64)
  CC="$NDK/toolchains/llvm/prebuilt/$HOST_TAG/bin/aarch64-linux-android30-clang"
  [ -z "${JAVA_HOME:-}" ] && [ -x /usr/libexec/java_home ] && export JAVA_HOME=$(/usr/libexec/java_home -v 20 2>/dev/null || /usr/libexec/java_home)
fi
size() { wc -c < "$1" | tr -d ' '; }
now() { node -p "Date.now() / 1000"; }
secs() { node -p "($2 - $1).toFixed(1)"; }

OUT=${ANDROID_PION_OUT:-$A/out/pion-ui/android}
apk=$OUT/apk
jni=$apk/jniLibs/arm64-v8a
APK_FILE=$OUT/app-$VARIANT.apk
T0=$(now)
rm -rf "${apk:?}" "$OUT/java" "$OUT/res-invar"
mkdir -p "$OUT"
if [ "$STAGE_ONLY" != 1 ]; then
  mkdir -p "$jni" "$apk/assets"
  if [ "$STILLFAIL_CORE" != pion ]; then
    # the core's parts (the engine, the shell, Hermes, fbjni) and its bytecode, as mbui's APK has them, beside the rest
    # (dual: the Pion core's one .so of its own, the shell, among them)
    # shellcheck source=android-core.sh
    . "$D/android-core.sh"
    app_libs > "$OUT/app-libs.log" 2>&1 &
    LIBS=$!
    app_assets > "$OUT/app-assets.log" 2>&1 &
    HBC=$!
  else
    # pure-Pion client core (STILLFAIL_CORE=pion): Rust shell alone, zero Hermes / fbjni / JSI / core.hbc
    SHELL_DIR="${STILLFAIL_SHELL_DIR:-$(cd "$SF_SRC" && node scripts/native.ts path shell android-arm64)}"
    [ -f "$SHELL_DIR/libstillfail_shell.so" ] || { echo "android-pion.sh: no $SHELL_DIR/libstillfail_shell.so" >&2; exit 1; }
    cp "$SHELL_DIR/libstillfail_shell.so" "$jni/libstillfail_shell.so"
    chmod u+w "$jni/libstillfail_shell.so"
  fi
fi

# invar's checkout at pion/app's pin (its host package's, as pionc fetch resolves it; ANDROID_PION_INVAR overrides)
if [ -n "${ANDROID_PION_INVAR:-}" ]; then
  INVAR=$(cd "$ANDROID_PION_INVAR" && pwd)
else
  PIONC_BIN="${PIONC:-$(command -v pionc || echo "$HOME/.pion/bin/pionc")}"
  HOST_DIR=$(cd "$SF_SRC" && "$PIONC_BIN" fetch pion/app | node -e '
let s = ""; process.stdin.on("data", d => (s += d)).on("end", () =>
  console.log(JSON.parse(s).packages.find(p => p.name === "host").dir))')
  INVAR=$(cd "$HOST_DIR/../.." && pwd)
fi
[ -d "$INVAR/android/app/src/main/java/dev/invar" ] || { echo "android-pion.sh: no invar Java at $INVAR/android" >&2; exit 1; }

# the Java: invar's, and still.fail's in its own package over invar's public API
mkdir -p "$OUT/java/dev/mbui"
cp -R "$INVAR/android/app/src/main/java/." "$OUT/java/"
if [ -d "$INVAR/android/jzlib/src" ]; then
  cp -R "$INVAR/android/jzlib/src/." "$OUT/java/"
fi
for f in android/app/src/main/java/dev/mbui/*.java; do
  n=$(basename "$f")
  # (a class of the app's named as one of invar's would hide it from the app's other files: their import is on demand)
  [ ! -e "$OUT/java/dev/invar/$n" ] || { echo "android-pion.sh: $n is both invar's and the app's" >&2; exit 1; }
  sed -e 's/^package dev\.mbui;$/package dev.mbui;\
\
import dev.invar.*;/' -e 's/System\.loadLibrary("mbui");/System.loadLibrary("invar_android");/' "$f" > "$OUT/java/dev/mbui/$n"
  if [ "$STILLFAIL_CORE" = pion ] && [ "$n" = "CoreHost.java" ]; then
    # STILLFAIL_CORE=pion carries neither Hermes nor fbjni: strip CoreHost's Hermes-only NativeLoader/fbjni bootstrap
    # while keeping CoreHost.<clinit>'s MBUI_DEVICE_* env setup and System.loadLibrary("invar_android").
    sed -e '/^import com\.facebook\.soloader\.nativeloader\./d' \
        -e '/NativeLoader\.init(/d' \
        -e '/System\.loadLibrary("fbjni");/d' \
        "$OUT/java/dev/mbui/$n" > "$OUT/java/dev/mbui/$n.tmp"
    mv "$OUT/java/dev/mbui/$n.tmp" "$OUT/java/dev/mbui/$n"
    awk '!/^[[:space:]]*\/\// && /NativeLoader|loadLibrary\("fbjni"\)/ { print NR ":" $0; found=1 } END { exit found }' "$OUT/java/dev/mbui/$n" \
      || { echo "android-pion.sh: $n still references NativeLoader or fbjni under STILLFAIL_CORE=pion" >&2; exit 1; }
    # (its natives kept whole: stillfail_host_android.c answers them for a push's core and the core started ahead)
    for nat in 'static native boolean startAlone(String cloud, boolean beta);' 'static native void stopAlone();' \
      'static native long acquireAlone(String cloud, boolean beta);' 'static native void releaseAlone(long token);' \
      'static native boolean running();'; do
      grep -qF "$nat" "$OUT/java/dev/mbui/$n" || { echo "android-pion.sh: $n lost \`$nat\` under STILLFAIL_CORE=pion" >&2; exit 1; }
    done
  fi
  grep -q '^import dev\.invar\.\*;$' "$OUT/java/dev/mbui/$n" || { echo "android-pion.sh: $f has no package dev.mbui" >&2; exit 1; }
  ! grep -n 'loadLibrary("mbui")\|"libmbui' "$OUT/java/dev/mbui/$n" || { echo "android-pion.sh: $f loads mbui's library" >&2; exit 1; }
done
# (platform/apk repacks the APK with the deflater an installed app applies its update's delta with: dev.mbui.Delta
# and JZlib, which it finds among the Java, so the release's deltas to this APK apply; carried for that alone, invar's
# own Delta, which this app's updates use from then on, the same but for its package)
DELTA=$A/android/delta/dev/mbui/Delta.java
sed 's/dev\.invar/dev.mbui/g' "$INVAR/android/app/src/main/java/dev/invar/Delta.java" | cmp -s - "$DELTA" \
  || { echo "android-pion.sh: invar's Delta.java is not mbui's ($DELTA): an update's delta would not apply" >&2; exit 1; }
cp "$DELTA" "$OUT/java/dev/mbui/Delta.java"
cp -R "$INVAR/android/app/src/main/res" "$OUT/res-invar"

if [ "$STAGE_ONLY" != 1 ]; then
if [ "$STILLFAIL_CORE" = ts ]; then
  # android_core.c (still.fail's dev.mbui.CoreHost), linked into the JNI library with the UI (the engine's .so files
  # there first)
  "$CC" -O2 -fPIC -I"$HERMES_HOST" -I"$HERMES_HOST/engine" -c "$HERMES_HOST/android_core.c" -o "$OUT/android_core.o"
elif [ "$STILLFAIL_CORE" = dual ]; then
  # (beside the Pion core's core_api.h names: its own, hermes_mb_core_*, and its natives handed it by the library's)
  "$CC" -O2 -fPIC -DSTILLFAIL_CORE_DUAL -I"$HERMES_HOST" -I"$HERMES_HOST/engine" -c "$HERMES_HOST/android_core.c" \
    -o "$OUT/android_core.o"
fi

# Pion's runtime allocates with mimalloc, as MoonBit's did in mbui's libmbui.so (the same release by its checksum, built
# the same way through android/mimalloc_android.c): pion_rt.c
# built with PION_RT_MALLOC/CALLOC/REALLOC/FREE naming mimalloc's, for what the runtime owns alone (its slabs, objects
# and backings; pion_ptr_alloc/pion_ptr_free and libc's own buffers stay libc's, as C on either side frees them). No
# override of malloc: the JVM, Hermes, the shell and the host's C keep scudo, and mimalloc's symbols stay hidden.
MI_VERSION=2.1.7
MI=$OUT/mimalloc-$MI_VERSION
if [ ! -f "$MI/src/static.c" ]; then
  rm -rf "$OUT/mimalloc-tmp" && mkdir -p "$OUT/mimalloc-tmp"
  curl -fsSL --retry 3 -o "$OUT/mimalloc-tmp/mimalloc.tar.gz" \
    "https://github.com/microsoft/mimalloc/archive/refs/tags/v$MI_VERSION.tar.gz"
  [ "$(shasum -a 256 "$OUT/mimalloc-tmp/mimalloc.tar.gz" | awk '{print $1}')" = 0eed39319f139afde8515010ff59baf24de9e47ea316a315398e8027d198202d ] \
    || { echo "android-pion.sh: mimalloc: not the release asked for" >&2; exit 1; }
  tar xzf "$OUT/mimalloc-tmp/mimalloc.tar.gz" -C "$OUT/mimalloc-tmp"
  rm -rf "$MI" && mv "$OUT/mimalloc-tmp/mimalloc-$MI_VERSION" "$MI" && rm -rf "$OUT/mimalloc-tmp"
fi
"$CC" -O3 -fPIC -DNDEBUG -DMI_SECURE=0 -fvisibility=hidden -I"$MI/include" -I"$MI/src" \
  -c "$A/android/mimalloc_android.c" -o "$OUT/mimalloc.o"

# (PION_RT_LIB emptied: a libpionrt.a the environment names, the host's or one built without these flags, would be
# linked in place of the runtime built here for Android with mimalloc)
rm -f "$OUT/ui/pion_rt.o"
if [ "$STILLFAIL_CORE" = ts ]; then
  wait $LIBS || { cat "$OUT/app-libs.log"; exit 1; }
  cat "$OUT/app-libs.log"
  PION_RT_LIB= \
  PION_RT_CFLAGS="-I$MI/include -DPION_RT_ALLOC_HEADER=\"mimalloc.h\" -DPION_RT_MALLOC=mi_malloc -DPION_RT_CALLOC=mi_calloc -DPION_RT_REALLOC=mi_realloc -DPION_RT_FREE=mi_free" \
  STILLFAIL_UI_WORK=$OUT/ui sh "$D/link-stillfail-ts.sh" android "$jni/libinvar_android.so" \
    "$OUT/android_core.o" "$OUT/mimalloc.o" -L"$jni" -lstillfail_hermes
elif [ "$STILLFAIL_CORE" = dual ]; then
  wait $LIBS || { cat "$OUT/app-libs.log"; exit 1; }
  cat "$OUT/app-libs.log"
  PION_RT_LIB= \
  PION_RT_CFLAGS="-I$MI/include -DPION_RT_ALLOC_HEADER=\"mimalloc.h\" -DPION_RT_MALLOC=mi_malloc -DPION_RT_CALLOC=mi_calloc -DPION_RT_REALLOC=mi_realloc -DPION_RT_FREE=mi_free" \
  STILLFAIL_CORE=dual STILLFAIL_UI_WORK=$OUT/ui sh "$D/link-stillfail.sh" android "$jni/libinvar_android.so" \
    "$OUT/android_core.o" "$OUT/mimalloc.o" -L"$jni" -lstillfail_hermes -lstillfail_shell
  # Gate: both cores linked, each under its own names (the library would not link with one name twice)
  NM_="$NDK/toolchains/llvm/prebuilt/$HOST_TAG/bin/llvm-nm"
  for sym in mb_core_start hermes_mb_core_start core_mode_rt_choose; do
    "$NM_" --defined-only "$jni/libinvar_android.so" | awk '{print $NF}' | grep -qx "$sym" \
      || { echo "android-pion.sh: STILLFAIL_CORE=dual's libinvar_android.so has no $sym" >&2; exit 1; }
  done
else
  PION_RT_LIB= \
  PION_RT_CFLAGS="-I$MI/include -DPION_RT_ALLOC_HEADER=\"mimalloc.h\" -DPION_RT_MALLOC=mi_malloc -DPION_RT_CALLOC=mi_calloc -DPION_RT_REALLOC=mi_realloc -DPION_RT_FREE=mi_free" \
  STILLFAIL_CORE=pion STILLFAIL_UI_WORK=$OUT/ui sh "$D/link-stillfail.sh" android "$jni/libinvar_android.so" \
    "$OUT/mimalloc.o" -L"$jni" -lstillfail_shell
  # Gate: STILLFAIL_CORE=pion ships only libinvar_android.so + libstillfail_shell.so and zero core.hbc.
  for bad in libhermes.so libstillfail_hermes.so libjsi.so libfbjni.so libc++_shared.so; do
    [ ! -e "$jni/$bad" ] || { echo "android-pion.sh: STILLFAIL_CORE=pion must not ship $bad" >&2; exit 1; }
  done
  [ ! -e "$apk/assets/core.hbc" ] || { echo "android-pion.sh: STILLFAIL_CORE=pion must not ship core.hbc" >&2; exit 1; }
  # (its libraries as linked, before platform/apk strips them (--strip-unneeded): a local symbol of the engine's is
  # seen here, which the packed APK's check below no longer could)
  READELF="$NDK/toolchains/llvm/prebuilt/$HOST_TAG/bin/llvm-readelf" NM="$NDK/toolchains/llvm/prebuilt/$HOST_TAG/bin/llvm-nm" \
    sh "$D/check-zero-hermes.sh" linux "$jni" "$jni/"*.so || exit 1
fi
# (the runtime itself calls mimalloc: its object asks for mi_malloc. The library's own mi_malloc proves nothing, as
# mimalloc.o's initializers keep it whether or not the runtime calls it)
[ -f "$OUT/ui/pion_rt.o" ] || { echo "android-pion.sh: link-stillfail.sh built no runtime at $OUT/ui/pion_rt.o" >&2; exit 1; }
"$NDK/toolchains/llvm/prebuilt/$HOST_TAG/bin/llvm-nm" --undefined-only "$OUT/ui/pion_rt.o" | grep -q '^ *U mi_malloc$' \
  || { echo "android-pion.sh: the Pion runtime (pion_rt.o) does not allocate with mimalloc" >&2; exit 1; }
T1=$(now)
# (its function symbols, as mbui's scripts/android.sh writes libmbui.so's: read from the library as linked, before the
# APK's packing strips it; never the build's failure)
if [ -n "${MBUI_SYMBOLS:-}" ]; then
  rm -f "$MBUI_SYMBOLS"
  NM="$NDK/toolchains/llvm/prebuilt/$HOST_TAG/bin/llvm-nm"
  if mkdir -p "$(dirname "$MBUI_SYMBOLS")" && "$NM" -n --defined-only "$jni/libinvar_android.so" > "$OUT/symbols.nm" \
    && awk '$2 ~ /^[tTwW]$/ { print $1, $3 }' "$OUT/symbols.nm" | xz -6 > "$MBUI_SYMBOLS.part" \
    && [ -s "$MBUI_SYMBOLS.part" ] && mv "$MBUI_SYMBOLS.part" "$MBUI_SYMBOLS"; then
    echo "android-pion.sh: symbols $(size "$MBUI_SYMBOLS") bytes ($(awk '$2 ~ /^[tTwW]$/' "$OUT/symbols.nm" | wc -l | tr -d ' ') functions): $MBUI_SYMBOLS"
  else
    rm -f "$MBUI_SYMBOLS.part"
    echo "android-pion.sh: warning: no symbols written to $MBUI_SYMBOLS" >&2
  fi
fi
fi

# apk.json for this APK: android/apk.json's, its paths from here, with the sources and libraries above
# (the app's rules, and the same kept of invar's host as of the app's own Java)
{ cat android/app/proguard-rules.pro; grep 'dev\.mbui\.\*\*' android/app/proguard-rules.pro | sed 's/dev\.mbui\.\*\*/dev.invar.**/g'; } \
  > "$OUT/proguard-rules.pro"
if [ "$STILLFAIL_CORE" = pion ]; then
  grep -v 'com\.facebook\.' "$OUT/proguard-rules.pro" > "$OUT/proguard-rules.pro.tmp"
  mv "$OUT/proguard-rules.pro.tmp" "$OUT/proguard-rules.pro"
fi
grep -q 'dev\.invar\.\*\*' "$OUT/proguard-rules.pro" || { echo "android-pion.sh: the R8 rules keep nothing of dev.mbui.**" >&2; exit 1; }
node - "$A/android" "$OUT" "$INVAR/android/app/src/main/java/dev/invar" "$STILLFAIL_CORE" << 'NODE'
const fs = require("fs"), path = require("path");
const [android, out, invarJava, coreMode] = process.argv.slice(2);
const rel = p => path.relative(out, path.resolve(android, p));
const cfg = JSON.parse(fs.readFileSync(path.join(android, "apk.json"), "utf8"));
// (dev.mbui.env, .ground, .edge said again for invar's MainActivity, which reads dev.invar.*; the app's own Java reads
// dev.mbui.env as before)
let man = fs.readFileSync(path.resolve(android, cfg.manifest), "utf8").replace(
  /^(\s*)(<meta-data android:name="dev\.mbui\.(env|ground|edge)"[^>]*\/>)$/gm,
  (m, sp, tag) => `${m}\n${sp}${tag.replace('"dev.mbui.', '"dev.invar.')}`);
if (!man.includes('"dev.invar.env"')) throw new Error("android-pion.sh: the manifest has no dev.mbui.env");
// Its components named whole: the app's own Java's (dev.mbui, as before), else invar's host's (dev.invar).
const appJava = path.join(android, "app/src/main/java/dev/mbui");
const whole = name => {
  const cls = name.split("$")[0];
  if (fs.existsSync(path.join(appJava, cls + ".java"))) return "dev.mbui." + name;
  if (fs.existsSync(path.join(invarJava, cls + ".java"))) return "dev.invar." + name;
  throw new Error(`android-pion.sh: the manifest's .${name} is neither the app's nor invar's`);
};
// A host's activity is invar's class, kept under its old name too: an <activity-alias> dev.mbui.<name>, exported, with
// its intent filters (the launcher's icon, links, shares), the activity itself keeping its attributes and none of them.
man = man.replace(/^(\s*)<activity\b([^>]*?)android:name="\.([A-Za-z0-9_$]+)"([^>]*?)(?<!\/)>([\s\S]*?)<\/activity>/gm,
  (m, sp, before, name, after, body) => {
    const cls = whole(name);
    if (cls.startsWith("dev.mbui.")) return m;
    const filters = body.match(/^\s*<intent-filter[\s\S]*?<\/intent-filter>\n?/gm) || [];
    const rest = filters.reduce((b, f) => b.replace(f, ""), body);
    if (!filters.length) return `${sp}<activity${before}android:name="${cls}"${after}>${rest}</activity>`;
    return `${sp}<activity${before}android:name="${cls}"${after}>${rest}</activity>\n` +
      `${sp}<activity-alias android:name="dev.mbui.${name}" android:targetActivity="${cls}" android:exported="true">\n` +
      filters.join("") + `${sp}</activity-alias>`;
  });
man = man.replace(/(<(?:application|activity|service|receiver|provider)\b[^>]*?android:name=")\.([A-Za-z0-9_$]+)"/g,
  (m, head, name) => `${head}${whole(name)}"`);
if (/android:name="\.[A-Za-z]/.test(man)) throw new Error("android-pion.sh: a component of the manifest is not named whole");
for (const n of ["dev.mbui.StillfailApp", "dev.invar.MainActivity", "dev.mbui.MainActivity"])
  if (!man.includes(`"${n}"`)) throw new Error(`android-pion.sh: the manifest has no ${n}`);
fs.writeFileSync(path.join(out, "AndroidManifest.xml"), man);
cfg["//"] = `made by scripts/android-pion.sh from android/apk.json (STILLFAIL_UI=pion STILLFAIL_CORE=${coreMode}): do not edit`;
cfg.namespace = "dev.invar";
cfg.manifest = "AndroidManifest.xml";
cfg.java = ["java"];
cfg.res = ["res-invar", ...cfg.res.map(rel)];
cfg.assets = ["apk/assets"];
cfg.jniLibs = ["apk/jniLibs"];
cfg.rules = ["proguard-rules.pro"];
if (coreMode === "pion") {
  // Drop Hermes / fbjni / soloader AARs and JARs so STILLFAIL_CORE=pion ships zero Facebook/Hermes bytecode too.
  cfg.deps = (cfg.deps || []).filter(d => !d.startsWith("com.facebook."));
  const lockLines = fs.readFileSync(path.resolve(android, cfg.lock), "utf8")
    .split("\n")
    .filter(l => !l.startsWith("com.facebook."));
  fs.writeFileSync(path.join(out, "apk.lock"), lockLines.join("\n"));
  cfg.lock = "apk.lock";
} else {
  cfg.lock = rel(cfg.lock);
}
for (const v of Object.values(cfg.variants || {})) if (v.res) v.res = v.res.map(rel);
fs.writeFileSync(path.join(out, "apk.json"), JSON.stringify(cfg, null, 2) + "\n");
NODE
if [ "$STAGE_ONLY" = 1 ]; then
  exit 0
fi
if [ "$STILLFAIL_CORE" != pion ]; then
  wait $HBC || { cat "$OUT/app-assets.log"; exit 1; }
  cat "$OUT/app-assets.log"
fi
T2=$(now)
n=${MBUI_BUILD:-1}
rm -f "$APK_FILE"
"$D/platform/apk" build "$OUT/apk.json" --variant "$VARIANT" --version-code "$n" --version-name "0.1.$n" \
  --abi arm64-v8a --out "$APK_FILE"
ls -la "$APK_FILE"
if [ "$STILLFAIL_CORE" = pion ]; then
  # Gate: the APK whole (what platform/apk packed, its dependencies' too) carries nothing of Hermes: its entries read
  # back, a listing that cannot be read failing as one that names them would.
  entries=$(unzip -Z1 "$APK_FILE") || { echo "android-pion.sh: $APK_FILE cannot be listed" >&2; exit 1; }
  [ -n "$entries" ] || { echo "android-pion.sh: $APK_FILE lists nothing" >&2; exit 1; }
  if printf '%s\n' "$entries" | grep -Ei '(^|/)(lib(hermes|stillfail_hermes|jsi|fbjni|c\+\+_shared)[^/]*\.so|core\.hbc)$|com/facebook/'; then
    echo "android-pion.sh: STILLFAIL_CORE=pion's $APK_FILE carries the above of Hermes" >&2
    exit 1
  fi
  # (and every native library it carries, whatever its name: what it loads and what it names, read with the NDK's tools)
  sos=$(printf '%s\n' "$entries" | grep -E '^lib/[^/]+/[^/]+\.so$' || true)
  [ -n "$sos" ] || { echo "android-pion.sh: $APK_FILE carries no native library" >&2; exit 1; }
  rm -rf "$OUT/apk-libs" && mkdir -p "$OUT/apk-libs"
  unzip -q -o "$APK_FILE" 'lib/*' -d "$OUT/apk-libs"
  NDK_BIN="$NDK/toolchains/llvm/prebuilt/$HOST_TAG/bin"
  printf '%s\n' "$sos" | sed "s|^|$OUT/apk-libs/|" | tr '\n' '\0' |
    READELF="$NDK_BIN/llvm-readelf" NM="$NDK_BIN/llvm-nm" xargs -0 sh "$D/check-zero-hermes.sh" linux "$OUT/apk-libs" || exit 1
fi
if [ "$STILLFAIL_CORE" = dual ]; then
  # Gate: the APK carries both cores whole: Hermes's parts and its bytecode beside the Pion core's shell
  entries=$(unzip -Z1 "$APK_FILE") || { echo "android-pion.sh: $APK_FILE cannot be listed" >&2; exit 1; }
  for want in lib/arm64-v8a/libinvar_android.so lib/arm64-v8a/libstillfail_shell.so lib/arm64-v8a/libstillfail_hermes.so \
    lib/arm64-v8a/libhermes.so lib/arm64-v8a/libfbjni.so assets/core.hbc; do
    printf '%s\n' "$entries" | grep -qx "$want" || { echo "android-pion.sh: STILLFAIL_CORE=dual's $APK_FILE has no $want" >&2; exit 1; }
  done
fi
echo "android-pion.sh: STILLFAIL_UI=pion STILLFAIL_CORE=$STILLFAIL_CORE APK in $(secs $T0 $(now)) s (libinvar_android.so $(size "$jni/libinvar_android.so") B:$(secs $T0 $T1) s, packed $(secs $T2 $(now)) s)"
