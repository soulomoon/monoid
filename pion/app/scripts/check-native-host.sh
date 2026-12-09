#!/bin/sh
# Native build gate for `pion/app/packages/stillfail_host` on Android arm64 and Windows x64 / ARM64: builds the staticlib
# with `build-stillfail.sh`, checks the host / core / JNI symbols it must define, and links it whole (with a
# target-built `libpionrt`, a stand-in `sf_shell_*` and the platform's system libraries) so that no symbol is left
# unresolved.
#
# Usage:
#   sh pion/app/scripts/check-native-host.sh <android|windows> [out_dir]
#
# Environment:
#   PIONC          pionc (as build-stillfail.sh)
#   PION_RT_SRC    pion_rt.c to build the target's libpionrt from (default: <pionc>/../share/pion/runtime/pion_rt.c)
#   android: ANDROID_NDK_HOME / ANDROID_NDK_LATEST_HOME / ANDROID_NDK_ROOT (or an NDK under ~/Library/Android/sdk/ndk)
#   windows: MBUI_WIN_ARCH x64 (default) or arm64; CC / CXX clang for x86_64-pc-windows-msvc, or aarch64-pc-windows-msvc
#            for arm64 (Windows SDK + MSVC headers and that machine's libraries; default clang / clang++)
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname "$0")" && pwd)"
APP_DIR="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(CDPATH= cd -- "$APP_DIR/../.." && pwd)"

[ "$#" -ge 1 ] || { echo "usage: $0 <android|windows> [out_dir]" >&2; exit 2; }
PLATFORM="$1"
OUT_DIR="${2:-$APP_DIR/out/native-$PLATFORM}"
mkdir -p "$OUT_DIR"
OUT_DIR="$(CDPATH= cd -- "$OUT_DIR" && pwd)"

PIONC_BIN="${PIONC:-$(command -v pionc)}"
export PIONC="$PIONC_BIN"
RT_SRC="${PION_RT_SRC:-$(dirname "$PIONC_BIN")/../share/pion/runtime/pion_rt.c}"
[ -f "$RT_SRC" ] || { echo "check-native-host.sh: pion_rt.c not found at $RT_SRC (set PION_RT_SRC)" >&2; exit 1; }

# The ABI of the Rust shell (`client/shell/src/ffi.rs`) as the host calls it, answering nothing.
write_shell_stub() {
  cat > "$1" << 'STUB'
#include <stddef.h>
#include <stdint.h>
void *sf_shell_start(const char *d, void (*c)(void *, uint64_t, const uint8_t *, size_t, const uint8_t *, size_t), void *x) { (void)d; (void)c; (void)x; return NULL; }
void sf_shell_stop(void *s) { (void)s; }
void sf_shell_set_say(const void *s, void (*f)(void *, const uint8_t *, size_t, const uint8_t *, size_t), void *x) { (void)s; (void)f; (void)x; }
void sf_shell_set_media(const void *s, uint8_t (*f)(void *, uint64_t, uint8_t, uint8_t, uint64_t, uint64_t, const uint8_t *, size_t), void *x) { (void)s; (void)f; (void)x; }
void sf_shell_call(const void *s, uint64_t i, const uint8_t *o, size_t ol, const uint8_t *j, size_t jl, const uint8_t *b, size_t bl) { (void)s; (void)i; (void)o; (void)ol; (void)j; (void)jl; (void)b; (void)bl; }
uint8_t *sf_shell_call_sync(const void *s, const uint8_t *o, size_t ol, const uint8_t *j, size_t jl, size_t *out) { (void)s; (void)o; (void)ol; (void)j; (void)jl; if (out) *out = 0; return NULL; }
uint8_t sf_shell_screen_ack(const void *s, uint64_t c, double t) { (void)s; (void)c; (void)t; return 0; }
uint8_t sf_shell_screen_ack_wait(const void *s, uint64_t c, double t, uint32_t w) { (void)s; (void)c; (void)t; (void)w; return 0; }
uint8_t sf_shell_screen_input(const void *s, uint64_t c, const uint8_t *j, size_t l) { (void)s; (void)c; (void)j; (void)l; return 0; }
void sf_free(uint8_t *p, size_t l) { (void)p; (void)l; }
STUB
}

# check_syms <nm> <archive> <symbol>...: each symbol is defined (and global) in the archive.
check_syms() {
  nm_bin="$1"
  lib="$2"
  shift 2
  [ -f "$lib" ] || { echo "check-native-host.sh: $lib not found" >&2; exit 1; }
  out="$("$nm_bin" -g --defined-only "$lib" 2>/dev/null | awk -v want="$*" '
    BEGIN { n = split(want, req, " ") }
    NF >= 2 && $0 !~ /:$/ {
      s = $NF
      sub(/\r$/, "", s)
      if (s != "") def[s] = 1
    }
    END {
      missing = ""
      for (i = 1; i <= n; i++) {
        if (!(req[i] in def)) missing = missing " " req[i]
      }
      if (missing != "") {
        print "MISSING" missing
        exit 1
      }
      total = 0
      for (k in def) total++
      print total
    }
  ')" || {
    if [ -n "$out" ]; then
      echo "check-native-host.sh: $lib lacks:${out#MISSING}" >&2
    else
      echo "check-native-host.sh: failed to inspect symbols in $lib" >&2
    fi
    exit 1
  }
  echo "OK: $# symbols defined in $(basename "$lib") ($out global)"
}

size_of() {
  wc -c < "$1" | tr -d ' '
}

case "$PLATFORM" in
  android)
    NDK="${ANDROID_NDK_HOME:-${ANDROID_NDK_LATEST_HOME:-${ANDROID_NDK_ROOT:-}}}"
    if [ -z "$NDK" ]; then
      for cand in "$HOME/Library/Android/sdk/ndk"/* "$HOME/Android/Sdk/ndk"/*; do
        [ -d "$cand/toolchains/llvm/prebuilt" ] && NDK="$cand"
      done
    fi
    [ -n "$NDK" ] || { echo "check-native-host.sh: no Android NDK (set ANDROID_NDK_HOME)" >&2; exit 1; }
    export ANDROID_NDK_HOME="$NDK"
    BIN="$(ls -d "$NDK/toolchains/llvm/prebuilt"/*/bin | head -n 1)"
    NDK_CC="$BIN/aarch64-linux-android24-clang"
    LIB="$OUT_DIR/libstillfail_android_arm64.a"

    sh "$SCRIPT_DIR/build-stillfail.sh" android "$LIB"
    check_syms "$BIN/llvm-nm" "$LIB" \
      invar_main stillfail_pion_main JNI_OnLoad Java_dev_invar_Native_start \
      Java_dev_mbui_CoreHost_startAlone Java_dev_mbui_CoreHost_stopAlone Java_dev_mbui_CoreHost_acquireAlone Java_dev_mbui_CoreHost_releaseAlone Java_dev_mbui_CoreHost_running \
      Java_dev_mbui_AdbCore_send stillfail_host_android_core_start stillfail_host_android_core_stop \
      pion_stillfail_host_attach stillfail_host_android_init stillfail_host_android_data_dir \
      pion_sf_android_tell pion_core_runtime_start pion_core_secure_get pion_core_secure_take pion_core_secure_android_use \
      mb_core_start mb_core_send mb_core_stop mb_core_screen_ack mb_core_screen_ack_wait mb_core_route_media \
      mb_post mb_host_run mb_host_web_auth mb_host_web_auth_take_pending mb_host_app_scheme mb_stream_route_take mb_stream_route_acks mb_stream_route_acks_wait \
      bsh_start bsh_random

    "$NDK_CC" -O2 -fPIC -c "$RT_SRC" -o "$OUT_DIR/pion_rt.o"
    "$BIN/llvm-ar" rcs "$OUT_DIR/libpionrt.a" "$OUT_DIR/pion_rt.o"
    write_shell_stub "$OUT_DIR/sf_shell_stub.c"
    "$NDK_CC" -O2 -fPIC -shared -o "$OUT_DIR/libstillfail_shell.so" "$OUT_DIR/sf_shell_stub.c"
    # QBE addresses Pion's own globals PC-relatively, so the app's JNI library binds its own definitions
    # (`-Bsymbolic`) instead of leaving them preemptible.
    INIT_SYM="$(sh "$SCRIPT_DIR/core-init-sym.sh" "$BIN/llvm-nm" "$LIB")"
    "$NDK_CC" -shared -o "$OUT_DIR/libstillfail.so" "$INIT_SYM" \
      -Wl,-Bsymbolic -Wl,--no-undefined -Wl,--gc-sections \
      -Wl,--whole-archive "$LIB" -Wl,--no-whole-archive "$OUT_DIR/libpionrt.a" \
      -L"$OUT_DIR" -lstillfail_shell -lEGL -lGLESv3 -landroid -llog -ljnigraphics -ldl -lz -lm
    "$BIN/llvm-nm" -D --defined-only "$OUT_DIR/libstillfail.so" | awk '{print $NF}' > "$OUT_DIR/dynsym.txt"
    for sym in JNI_OnLoad Java_dev_invar_Native_start invar_main Java_dev_mbui_CoreHost_startAlone \
      Java_dev_mbui_CoreHost_stopAlone Java_dev_mbui_CoreHost_acquireAlone Java_dev_mbui_CoreHost_releaseAlone \
      Java_dev_mbui_CoreHost_running Java_dev_mbui_AdbCore_send; do
      grep -qx "$sym" "$OUT_DIR/dynsym.txt" || { echo "check-native-host.sh: libstillfail.so does not export $sym" >&2; exit 1; }
    done
    "$BIN/llvm-strip" -o "$OUT_DIR/libstillfail.stripped.so" "$OUT_DIR/libstillfail.so"
    # STILLFAIL_CORE=dual's own C as `packages/stillfail_host_dual` and android-pion.sh compile it (its warnings errors):
    # the host's dispatch and the core's switch, and Hermes's android_core.c under its own names beside the Pion core,
    # which defines none of the library's (each name once in the APK's library)
    DUAL="$OUT_DIR/dual"
    mkdir -p "$DUAL"
    HH="$REPO_ROOT/client/hermes-host"
    SH="$APP_DIR/packages/stillfail_host/native"
    for src in "$APP_DIR/native/core_mode_switch.c" "$SH/stillfail_host_android.c" "$SH/stillfail_host_glue.c"; do
      "$NDK_CC" -std=c11 -O2 -fPIC -Wall -Wextra -Werror -DPION_CORE_IN_PION_APP -DSTILLFAIL_CORE_DUAL -I"$HH" \
        -I"$APP_DIR/native" -I"$APP_DIR/packages/core/native" -c "$src" -o "$DUAL/$(basename "$src" .c).o"
    done
    "$NDK_CC" -O2 -fPIC -Wall -Werror -DSTILLFAIL_CORE_DUAL -I"$HH" -I"$HH/engine" -c "$HH/android_core.c" \
      -o "$DUAL/android_core.o"
    "$BIN/llvm-nm" -g --defined-only "$DUAL/android_core.o" | awk '{print $NF}' | sort -u > "$DUAL/hermes.txt"
    for sym in hermes_mb_core_start hermes_mb_core_send hermes_mb_core_stop hermes_android_start_alone hermes_android_adb_send; do
      grep -qx "$sym" "$DUAL/hermes.txt" || { echo "check-native-host.sh: dual android_core.o does not define $sym" >&2; exit 1; }
    done
    { "$BIN/llvm-nm" -g --defined-only "$LIB" "$DUAL/core_mode_switch.o" "$DUAL/stillfail_host_android.o" \
        "$DUAL/stillfail_host_glue.o" 2>/dev/null | awk 'NF >= 3 {print $NF}'; } | sort -u > "$DUAL/pion.txt"
    clash="$(comm -12 "$DUAL/hermes.txt" "$DUAL/pion.txt")"
    [ -z "$clash" ] || { echo "check-native-host.sh: dual android_core.o defines what the Pion core's library does: $clash" >&2; exit 1; }
    echo "OK: Android arm64 staticlib $(size_of "$LIB") B; JNI library linked with no undefined symbols:" \
      "$(size_of "$OUT_DIR/libstillfail.so") B ($(size_of "$OUT_DIR/libstillfail.stripped.so") B stripped)"
    ;;

  windows)
    export CC="${CC:-clang}"
    export CXX="${CXX:-clang++}"
    case "${MBUI_WIN_ARCH:-x64}" in
      x64) WIN_ARCH=x64 WIN_TRIPLE=x86_64 ;;
      arm64) WIN_ARCH=arm64 WIN_TRIPLE=aarch64 ;;
      *) echo "check-native-host.sh: MBUI_WIN_ARCH is x64 or arm64, not $MBUI_WIN_ARCH" >&2; exit 2 ;;
    esac
    case "$("$CC" -dumpmachine | tr -d '\r')" in
      "$WIN_TRIPLE"-*-windows-msvc) ;;
      *) echo "check-native-host.sh: $CC targets $("$CC" -dumpmachine | tr -d '\r'), not $WIN_TRIPLE-pc-windows-msvc" >&2; exit 1 ;;
    esac
    # invar's Windows host includes WebView2's SDK from its own checkout (packages/host/tools/fetch-webview2.sh).
    # Fast-path when the locked host checkout already has WebView2LoaderStatic.lib in the pion cache so Windows
    # runners avoid spawning `pionc fetch` + python3 + `fetch-webview2.sh` on every warm run.
    HOST_DIR=""
    WV2_LIB=""
    host_loc="$(awk '
      function flush() { if (n == "host" && r != "") { print r "\t" s; found = 1; exit } n = r = s = "" }
      /^\[\[/ { flush(); next }
      /^name = / { n = $3; gsub(/"/, "", n) }
      /^rev = / { r = $3; gsub(/"/, "", r) }
      /^subdir = / { s = $3; gsub(/"/, "", s) }
      END { if (!found) flush() }
    ' "$APP_DIR/pion.lock" 2>/dev/null | tr -d '\r' || true)"
    if [ -n "$host_loc" ]; then
      host_rev="$(printf '%s\n' "$host_loc" | cut -f1)"
      host_sub="$(printf '%s\n' "$host_loc" | cut -f2)"
      cand="${PION_CACHE_DIR:-$HOME/.cache/pion}/git/checkouts/$host_rev${host_sub:+/$host_sub}"
      for f in "$cand"/native/webview2/*/build/native/"$WIN_ARCH"/WebView2LoaderStatic.lib; do
        if [ -f "$f" ]; then
          HOST_DIR="$cand"
          WV2_LIB="$f"
          break
        fi
      done
    fi
    if [ -z "$WV2_LIB" ]; then
      HOST_DIR="$(cd "$REPO_ROOT" && "$PIONC_BIN" fetch pion/app | python3 -c '
import json, sys
print(next(p["dir"] for p in json.load(sys.stdin)["packages"] if p["name"] == "host"))')"
      sh "$HOST_DIR/tools/fetch-webview2.sh"
      for f in "$HOST_DIR"/native/webview2/*/build/native/"$WIN_ARCH"/WebView2LoaderStatic.lib; do
        if [ -f "$f" ]; then
          WV2_LIB="$f"
          break
        fi
      done
      [ -n "$WV2_LIB" ] || { echo "check-native-host.sh: WebView2LoaderStatic.lib ($WIN_ARCH) not found under $HOST_DIR/native/webview2" >&2; exit 1; }
    fi
    LIB="$OUT_DIR/libstillfail_win_$WIN_ARCH.a"

    # Link-only symbol gate (never executed): skip -O2 optimization on the runtime and no-op stub and compile
    # both beside build-stillfail.sh so slow Windows runners do not spend ~15-20 s serially before lld-link.
    write_shell_stub "$OUT_DIR/sf_shell_stub.c"
    (
      # shellcheck disable=SC2086 # PION_RT_CFLAGS may hold multiple compiler flags
      "$CC" ${PION_RT_CFLAGS:--O0} -c "$RT_SRC" -o "$OUT_DIR/pion_rt.obj"
      "$CC" -O0 -c "$OUT_DIR/sf_shell_stub.c" -o "$OUT_DIR/sf_shell_stub.obj"
    ) > "$OUT_DIR/rt_compile.log" 2>&1 &
    PID_RT=$!
    trap 'kill "$PID_RT" 2>/dev/null || true' INT TERM

    RC_BUILD=0
    sh "$SCRIPT_DIR/build-stillfail.sh" windows "$LIB" || RC_BUILD=$?
    RC_SYM=0
    if [ "$RC_BUILD" -eq 0 ]; then
      check_syms llvm-nm "$LIB" \
        main pion_stillfail_host_attach pion_sf_win_tell pion_core_runtime_start pion_core_secure_get pion_core_secure_take \
        mb_core_start mb_core_send mb_core_stop mb_core_screen_ack mb_core_screen_ack_wait mb_core_route_media \
        mb_post mb_host_run mb_stream_route_take mb_stream_route_acks mb_stream_route_acks_wait \
        stillfail_host_station_win_init invar_host_app_calls_utf8 bsh_start bsh_random || RC_SYM=$?
    fi
    RC_RT=0
    wait "$PID_RT" || RC_RT=$?
    trap - INT TERM
    cat "$OUT_DIR/rt_compile.log"
    [ "$RC_BUILD" -eq 0 ] || exit "$RC_BUILD"
    [ "$RC_SYM" -eq 0 ] || exit "$RC_SYM"
    [ "$RC_RT" -eq 0 ] || exit "$RC_RT"
    # `main` comes from the archive; lld-link pulls the rest by reference and fails on any unresolved symbol. (Never
    # run, so no identical-code folding: /OPT:NOICF spares lld-link that pass over the whole program.)
    "$CXX" -fuse-ld=lld -o "$OUT_DIR/stillfail.exe" \
      "$OUT_DIR/pion_rt.obj" "$OUT_DIR/sf_shell_stub.obj" "$LIB" "$WV2_LIB" \
      -ld3d11 -ldxgi -ld3dcompiler -ldwrite -ld2d1 -lwindowscodecs -lole32 -loleaut32 -luser32 -lgdi32 \
      -lshell32 -ldwmapi -lshlwapi -lws2_32 -lwinhttp -lbcrypt -lwebauthn -luiautomationcore -lmfplat \
      -lmfreadwrite -lmfuuid -lxinput -lkernel32 -ladvapi32 -luserenv -lntdll -ltaskschd -lruntimeobject -lcrypt32 \
      -Wl,/STACK:16777216 -Wl,/OPT:NOICF
    # (the program is the machine's asked for: an x64 object or library linked in would have failed above)
    llvm-readobj --file-headers "$OUT_DIR/stillfail.exe" | tr -d '\r' | grep -E '^ *Machine: ' | tee "$OUT_DIR/machine.txt"
    grep -qi "IMAGE_FILE_MACHINE_$(echo "$WIN_ARCH" | sed 's/x64/AMD64/' | tr a-z A-Z)" "$OUT_DIR/machine.txt" ||
      { echo "check-native-host.sh: stillfail.exe is not $WIN_ARCH" >&2; exit 1; }
    echo "OK: Windows $WIN_ARCH staticlib $(size_of "$LIB") B; stillfail.exe linked with no unresolved symbols: $(size_of "$OUT_DIR/stillfail.exe") B"
    ;;

  *)
    echo "usage: $0 <android|windows> [out_dir]" >&2
    exit 2
    ;;
esac
