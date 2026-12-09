#!/bin/sh
# Build pure-Pion + Invar `still.fail` client (`pion/app/packages/stillfail_host`)
# with zero MoonBit and zero Hermes dependencies across macOS, iOS, Linux, Windows,
# Android, and Web (wasm32).
#
# Usage:
#   sh pion/app/scripts/build-stillfail.sh <macos|ios-sim|ios|linux|windows|android|web> [out_path]
#
# `web` writes a directory (default out/web) ready for a browser or still.fail's web (/mbui/).
#
# The core the native UI runs on (`STILLFAIL_CORE`, `pion/app/packages/core/native/pion_core_engine.h`):
#   pion (default)  `packages/stillfail_host`: `pion/client-core` (`core_runtime`) and the Rust shell linked in, zero
#                   Hermes; macOS and Linux build an executable.
#   ts              `packages/stillfail_host_ts`: the UI alone as a static library on every platform (default
#                   out/libstillfail_ui_ts_<platform>.a), for an app that links its own `client/hermes-host/core_api.h`
#                   core (`client/core-ts` in Hermes: apple_core.mm, linux_core.c, win_core.c, android_core.c). It
#                   leaves only `core_api.h`'s names (and `mb_core_data_dir` off Apple) undefined, and defines no
#                   `mb_core_*`, `pion_core_runtime_*` or `sf_shell_*`. The web always uses the page's core.
#   dual            Android alone: `packages/stillfail_host_dual`, the Pion core's library (as `pion`) with its host
#                   compiled `-DSTILLFAIL_CORE_DUAL`, for `android-pion.sh` to link beside the Hermes core
#                   (`client/hermes-host/android_core.c` built `-DSTILLFAIL_CORE_DUAL`): each process runs one of them.
#
# Environment overrides:
#   PIONC              Path to pionc binary (default: pionc on PATH or ~/.pion/bin/pionc)
#   STILLFAIL_SHELL_DIR Directory containing prebuilt libstillfail_shell.{a,so,lib}
#   BUILD_MODE         --release (default) or --dev
#   PIONC_JOBS         pionc --jobs (default: pionc's own)
#   STILLFAIL_CORE     pion (default), ts or dual (Android alone) (above)
#   STILLFAIL_STATICLIB 1: macOS and Linux build the Pion core's app as a static library too (link-stillfail.sh)
#   PION_WASM_OPT      web: the wasm-opt pionc runs on the release wasm (else `wasm-opt`/`moon-wasm-opt` on PATH or
#                      ~/.moon/bin). A release web build without one fails: unoptimized it is ~6 MB larger raw.
#                      PION_NO_WASM_OPT=1 builds without it on purpose.
#   ESBUILD            web: the esbuild that minifies the bundle's JS (else `esbuild` on PATH; set, it must run).
#                      STILLFAIL_WEB_JS_MINIFY=0 copies the JS as it is; =1 fails when there is no esbuild.
set -eu
# shellcheck disable=SC2086 # BUILD_MODE carries pionc flags

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname "$0")" && pwd)"
APP_DIR="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(CDPATH= cd -- "$APP_DIR/../.." && pwd)"
BUILD_MODE="${BUILD_MODE:---release}"
if [ -n "${PIONC_JOBS:-}" ]; then
  BUILD_MODE="$BUILD_MODE --jobs $PIONC_JOBS"
fi

usage() {
  echo "usage: $0 <macos|ios-sim|ios|linux|windows|android|web> [out_path]" >&2
  exit 2
}

[ "$#" -ge 1 ] || usage
PLATFORM="$1"
OUT_ARG="${2:-}"

find_pionc() {
  if [ -n "${PIONC:-}" ]; then
    printf '%s\n' "$PIONC"
  elif command -v pionc >/dev/null 2>&1; then
    command -v pionc
  elif [ -x "$HOME/.pion/bin/pionc" ]; then
    printf '%s\n' "$HOME/.pion/bin/pionc"
  else
    echo "build-stillfail.sh: pionc not found (set PIONC)" >&2
    exit 1
  fi
}

PIONC_BIN="$(find_pionc)"
OUT_ROOT="${OUT_ROOT:-$APP_DIR/out}"
STILLFAIL_CORE="${STILLFAIL_CORE:-pion}"
case "$STILLFAIL_CORE" in
  pion) HOST_PKG="$APP_DIR/packages/stillfail_host"; LIB_TAG=""; CORE_LINK="" ;;
  ts)   HOST_PKG="$APP_DIR/packages/stillfail_host_ts"; LIB_TAG="_ui_ts"; CORE_LINK="the app's core_api.h core (STILLFAIL_CORE=ts)" ;;
  dual) HOST_PKG="$APP_DIR/packages/stillfail_host_dual"; LIB_TAG="_ui_dual"; CORE_LINK="libstillfail_shell.so and the Hermes core (STILLFAIL_CORE=dual)" ;;
  *) echo "build-stillfail.sh: STILLFAIL_CORE must be pion, ts or dual, not $STILLFAIL_CORE" >&2; exit 2 ;;
esac
[ "$STILLFAIL_CORE" != dual ] || [ "$PLATFORM" = android ] || {
  echo "build-stillfail.sh: STILLFAIL_CORE=dual is Android's alone, not $PLATFORM's" >&2
  exit 2
}

# STILLFAIL_CORE=ts on macOS and Linux: the UI's static library, for the app to link with its own core; and with
# STILLFAIL_STATICLIB=1 (link-stillfail.sh's) the Pion core's app as one (STILLFAIL_CORE=pion), which the platform's
# script links with the shell as the app's own way of linking says (mac-app.sh, linux.sh), never pionc's executable.
build_ts_staticlib() {
  out="${OUT_ARG:-$OUT_ROOT/libstillfail${LIB_TAG}_$1.a}"
  mkdir -p "$(dirname "$out")"
  "$PIONC_BIN" build $BUILD_MODE --emit-staticlib "$out" "$HOST_PKG"
  echo "Built pure-Pion $1 staticlib (STILLFAIL_CORE=$STILLFAIL_CORE): $out"
}

resolve_shell_dir() {
  kind="$1"
  target="$2"
  if [ -n "${STILLFAIL_SHELL_DIR:-}" ]; then
    printf '%s\n' "$STILLFAIL_SHELL_DIR"
    return 0
  fi
  (cd "$REPO_ROOT" && node scripts/native.ts path "$kind" "$target")
}

case "$PLATFORM" in
  macos)
    if [ "$STILLFAIL_CORE" = ts ] || [ "${STILLFAIL_STATICLIB:-}" = 1 ]; then
      build_ts_staticlib macos
      exit 0
    fi
    ARCH="$(uname -m)"
    case "$ARCH" in
      arm64|aarch64) SHELL_TARGET="darwin-arm64" ;;
      x86_64|amd64)  SHELL_TARGET="darwin-x64" ;;
      *) echo "build-stillfail.sh: unsupported macOS arch: $ARCH" >&2; exit 1 ;;
    esac
    OUT="${OUT_ARG:-$OUT_ROOT/stillfail-macos}"
    mkdir -p "$(dirname "$OUT")"
    SHELL_DIR="$(resolve_shell_dir shell-apple "$SHELL_TARGET")"
    LIBRARY_PATH="$SHELL_DIR${LIBRARY_PATH:+:$LIBRARY_PATH}" \
      "$PIONC_BIN" build $BUILD_MODE "$HOST_PKG" \
      -l stillfail_shell \
      -o "$OUT"
    echo "Built pure-Pion macOS client: $OUT"
    ;;

  ios-sim|ios)
    if [ "$PLATFORM" = "ios-sim" ]; then
      SDK="iphonesimulator"
      PION_TARGET="ios_sim_arm64"
      DEFAULT_OUT="$OUT_ROOT/libstillfail${LIB_TAG}_ios_sim.a"
    else
      SDK="iphoneos"
      PION_TARGET="ios_arm64"
      DEFAULT_OUT="$OUT_ROOT/libstillfail${LIB_TAG}_ios.a"
    fi
    OUT="${OUT_ARG:-$DEFAULT_OUT}"
    mkdir -p "$(dirname "$OUT")"
    SDK_PATH="$(xcrun --sdk "$SDK" --show-sdk-path)"
    "$PIONC_BIN" build $BUILD_MODE \
      --target "$PION_TARGET" \
      --sysroot "$SDK_PATH" \
      --emit-staticlib "$OUT" \
      "$HOST_PKG"
    echo "Built pure-Pion $PLATFORM staticlib: $OUT (link with ${CORE_LINK:-libstillfail_shell.a} in the Xcode app target)"
    ;;

  linux)
    if [ "$STILLFAIL_CORE" = ts ] || [ "${STILLFAIL_STATICLIB:-}" = 1 ]; then
      build_ts_staticlib linux
      exit 0
    fi
    ARCH="$(uname -m)"
    case "$ARCH" in
      x86_64|amd64)  SHELL_TARGET="linux-x64" ;;
      arm64|aarch64) SHELL_TARGET="linux-arm64" ;;
      *) echo "build-stillfail.sh: unsupported Linux arch: $ARCH" >&2; exit 1 ;;
    esac
    OUT="${OUT_ARG:-$OUT_ROOT/stillfail-linux}"
    mkdir -p "$(dirname "$OUT")"
    SHELL_DIR="$(resolve_shell_dir shell "$SHELL_TARGET")"
    LIBRARY_PATH="$SHELL_DIR${LIBRARY_PATH:+:$LIBRARY_PATH}" \
      "$PIONC_BIN" build $BUILD_MODE "$HOST_PKG" \
      -l stillfail_shell \
      -o "$OUT"
    echo "Built pure-Pion Linux client: $OUT (run with LD_LIBRARY_PATH=$SHELL_DIR)"
    ;;

  windows)
    # MBUI_WIN_ARCH (as scripts/win.sh): x64 (default, pionc's amd64_win) or arm64 (arm64_win)
    case "${MBUI_WIN_ARCH:-x64}" in
      x64) WIN_ARCH=x64 PION_TARGET=amd64_win ;;
      arm64) WIN_ARCH=arm64 PION_TARGET=arm64_win ;;
      *) echo "build-stillfail.sh: MBUI_WIN_ARCH is x64 or arm64, not $MBUI_WIN_ARCH" >&2; exit 2 ;;
    esac
    OUT="${OUT_ARG:-$OUT_ROOT/libstillfail${LIB_TAG}_win_$WIN_ARCH.a}"
    mkdir -p "$(dirname "$OUT")"
    # invar's Windows host is MSVC-ABI C++ (WRL, WebView2): compile everything with clang for
    # x86_64-pc-windows-msvc, or aarch64-pc-windows-msvc for arm64 (MinGW gcc lacks those headers), after invar's
    # packages/host/tools/fetch-webview2.sh. pionc runs CC and CXX as they are, with no target flag: for arm64 they
    # are a clang that targets aarch64-pc-windows-msvc by itself (Visual Studio's ARM64 LLVM on ARM64 Windows, or
    # a clang named aarch64-pc-windows-msvc-clang(++) beside x64's: clang takes its target from that prefix).
    CC="${CC:-clang}" CXX="${CXX:-clang++}" "$PIONC_BIN" build $BUILD_MODE \
      --target "$PION_TARGET" \
      --emit-staticlib "$OUT" \
      "$HOST_PKG"
    echo "Built pure-Pion Windows $WIN_ARCH staticlib: $OUT (link with ${CORE_LINK:-stillfail_shell.lib} + WebView2LoaderStatic.lib)"
    ;;

  android)
    OUT="${OUT_ARG:-$OUT_ROOT/libstillfail${LIB_TAG}_android_arm64.a}"
    mkdir -p "$(dirname "$OUT")"
    SYSROOT_ARGS=""
    if [ -n "${ANDROID_NDK_SYSROOT:-}" ]; then
      SYSROOT_ARGS="--sysroot $ANDROID_NDK_SYSROOT"
    fi
    # shellcheck disable=SC2086
    # invar's android_host.c starts the app through `invar_main` (`Java_dev_invar_Native_start`). Over the Pion core,
    # `stillfail_host_android.c`'s `invar_main` sets the core's package constants under the lock `CoreHost.startAlone`
    # takes too (a push's process, or the core started ahead, may start it first) before pionc's entry sets the rest.
    ENTRY=invar_main
    [ "$STILLFAIL_CORE" = ts ] || ENTRY=stillfail_pion_main
    "$PIONC_BIN" build $BUILD_MODE \
      --target android_arm64 \
      --entry-symbol "$ENTRY" \
      $SYSROOT_ARGS \
      --emit-staticlib "$OUT" \
      "$HOST_PKG"
    echo "Built pure-Pion Android arm64 staticlib: $OUT (link into the JNI library with libpionrt, ${CORE_LINK:-libstillfail_shell.so} and -Wl,-Bsymbolic: scripts/check-native-host.sh android)"
    ;;

  web)
    # A directory the browser loads as it is (or still.fail's web serves as /mbui/, web/src/mbui/core.ts loading its
    # host.js and app.js): Invar's browser host and runtime from the pinned invar checkout, this app's bridge and loader
    # (pion/app/web), and packages/stillfail_web built to wasm32.
    OUT="${OUT_ARG:-$OUT_ROOT/web}"
    mkdir -p "$OUT"
    # pionc's own lookup (main.pion drv_resolve_wasm_opt): PION_WASM_OPT, then PATH, then ~/.moon/bin. Refuse here
    # what pionc would only warn about, so no release bundle ships unoptimized by a runner missing binaryen.
    case " $BUILD_MODE " in
      *" --release "*)
        if [ "${PION_NO_WASM_OPT:-0}" != "1" ]; then
          if [ -n "${PION_WASM_OPT:-}" ]; then
            if [ ! -x "$PION_WASM_OPT" ]; then
              echo "build-stillfail.sh: PION_WASM_OPT=$PION_WASM_OPT is not an executable" >&2
              exit 1
            fi
          elif ! command -v wasm-opt >/dev/null 2>&1 && ! command -v moon-wasm-opt >/dev/null 2>&1 &&
            [ ! -x "$HOME/.moon/bin/moon-wasm-opt" ]; then
            echo "build-stillfail.sh: no wasm-opt for the release wasm (install binaryen or set PION_WASM_OPT; PION_NO_WASM_OPT=1 builds without it)" >&2
            exit 1
          fi
        fi
        ;;
    esac
    ESBUILD_BIN=""
    if [ "${STILLFAIL_WEB_JS_MINIFY:-}" != "0" ]; then
      if [ -n "${ESBUILD:-}" ]; then
        ESBUILD_BIN="$ESBUILD"
        if ! "$ESBUILD_BIN" --version >/dev/null 2>&1; then
          echo "build-stillfail.sh: ESBUILD=$ESBUILD does not run" >&2
          exit 1
        fi
      elif command -v esbuild >/dev/null 2>&1; then
        ESBUILD_BIN="$(command -v esbuild)"
      elif [ "${STILLFAIL_WEB_JS_MINIFY:-}" = "1" ]; then
        echo "build-stillfail.sh: STILLFAIL_WEB_JS_MINIFY=1 but no esbuild (set ESBUILD or put esbuild on PATH)" >&2
        exit 1
      fi
    fi
    "$PIONC_BIN" build $BUILD_MODE \
      --target wasm32 \
      "$APP_DIR/packages/stillfail_web" \
      -o "$OUT/stillfail_web.wasm"
    if [ -z "${INVAR_WEB_DIR:-}" ]; then
      INVAR_REV="$(awk '/^name = "host_web"$/ {f=1} f && /^rev = / {gsub(/"/, "", $3); print $3; exit}' "$APP_DIR/pion.lock")"
      INVAR_WEB_DIR="${PION_CACHE_DIR:-$HOME/.cache/pion}/git/checkouts/$INVAR_REV/web"
    fi
    # The JS goes out as invar's own web build sends it (`invar web build`, invar#340): esbuild --minify for es2022,
    # each file on its own (no bundling: the files import one another by name, and app.js stays a classic script).
    put_js() {
      if [ -n "$ESBUILD_BIN" ]; then
        "$ESBUILD_BIN" "$1" --minify --target=es2022 --log-level=warning --outfile="$2"
      else
        cp -f "$1" "$2"
      fi
      chmod u+w "$2"
    }
    for f in host.js pion_host_bridge.mjs pion_wasm_rt_web.mjs; do
      if [ ! -f "$INVAR_WEB_DIR/$f" ]; then
        echo "build-stillfail.sh: $INVAR_WEB_DIR/$f not found (set INVAR_WEB_DIR to the pinned invar checkout's web/)" >&2
        exit 1
      fi
      put_js "$INVAR_WEB_DIR/$f" "$OUT/$f"
    done
    for f in pion_mbcore_bridge.mjs stillfail_web.mjs pdf_provider.mjs pdf_worker.mjs app.js; do
      put_js "$APP_DIR/web/$f" "$OUT/$f"
    done
    PDF_WASM_SRC=""
    if [ -n "${PDF_WASM_DIR:-}" ] && [ -f "$PDF_WASM_DIR/pdf-worker.wasm" ]; then
      PDF_WASM_SRC="$PDF_WASM_DIR/pdf-worker.wasm"
    elif [ "${STILLFAIL_NO_PDF_WASM:-0}" != "1" ] && command -v node >/dev/null 2>&1; then
      if PDF_FETCHED="$(node "$REPO_ROOT/scripts/native.ts" fetch pdf-wasm wasm32)" && [ -f "$PDF_FETCHED/pdf-worker.wasm" ]; then
        PDF_WASM_SRC="$PDF_FETCHED/pdf-worker.wasm"
      fi
    fi
    if [ -z "$PDF_WASM_SRC" ] && [ -f "$REPO_ROOT/out/pdf-wasm/pdf-worker.wasm" ]; then
      PDF_WASM_SRC="$REPO_ROOT/out/pdf-wasm/pdf-worker.wasm"
    fi
    if [ -n "$PDF_WASM_SRC" ]; then
      cp -f "$PDF_WASM_SRC" "$OUT/pdf-worker.wasm"
      chmod u+w "$OUT/pdf-worker.wasm"
    else
      case " $BUILD_MODE " in
        *" --release "*)
          if [ "${STILLFAIL_NO_PDF_WASM:-0}" != "1" ]; then
            echo "build-stillfail.sh: pdf-worker.wasm not found for release web build (run client/pdf-wasm/build.sh or set PDF_WASM_DIR; STILLFAIL_NO_PDF_WASM=1 skips it)" >&2
            exit 1
          fi
          ;;
      esac
    fi
    cp -f "$APP_DIR/web/index.html" "$OUT/index.html"
    JS_HOW="as is"
    [ -z "$ESBUILD_BIN" ] || JS_HOW="minified"
    echo "Built pure-Pion web bundle: $OUT (stillfail_web.wasm + Invar host.js/pion_host_bridge.mjs/pion_wasm_rt_web.mjs + pion_mbcore_bridge.mjs/stillfail_web.mjs/pdf_provider.mjs/pdf_worker.mjs/app.js/index.html; JS $JS_HOW)"
    ;;

  *)
    usage
    ;;
esac
