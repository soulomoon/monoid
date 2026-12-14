#!/bin/sh
# Build the native Pion Core E2E stdio driver (`core_runtime_e2e_stdio`) linking:
# - Pion `packages/core_runtime` (real `ClientCore` + `shell_native::open`)
# - `packages/core_abi/native/core_pion.c` (`pion/client-core/packages/core_abi/native/core_api.h` C ABI)
# - `pion/base/packages/shell/native/shell_pion.c` + real Rust `libstillfail_shell`
# - `packages/core_runtime/native/core_secure_e2e.c` (file-backed sealer + `asked.log`, no OS Keychain/libsecret)
# - `packages/core_runtime/native/core_runtime_stdio.c` (JSONL stdin/stdout host driver)
#
# Usage: sh pion/client-core/scripts/build-e2e-stdio.sh <out_bin>
# Prints `SHELL_LIB_DIR=<dir>` on stdout as its last line so callers can set LD_LIBRARY_PATH / DYLD_LIBRARY_PATH.
set -eu

if [ $# -lt 1 ]; then
  echo "usage: $0 <out_bin>" >&2
  exit 2
fi

OUT_BIN="$1"
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../../.." && pwd)"

if [ -n "${PION_RT_SRC:-}" ] && [ -f "$PION_RT_SRC" ]; then
  PION_RT_FILE="$PION_RT_SRC"
  PION_RT_DIR="$(dirname -- "$PION_RT_SRC")"
elif [ -n "${PION_RT_DIR:-}" ]; then
  PION_RT_FILE="$PION_RT_DIR/pion_rt.c"
elif [ -n "${PION_RT_SRC:-}" ] && [ -d "$PION_RT_SRC" ]; then
  PION_RT_DIR="$PION_RT_SRC"
  PION_RT_FILE="$PION_RT_SRC/pion_rt.c"
else
  PION_RT_DIR=""
  PION_RT_FILE=""
fi
if [ -z "${PIONC:-}" ] || [ -z "$PION_RT_FILE" ] || [ ! -f "$PION_RT_FILE" ]; then
  eval "$(PION_TOOLCHAIN_FILE="$ROOT/pion/app/TOOLCHAIN" sh "$ROOT/pion/station/scripts/ensure-pionc.sh" --print-env)"
  if [ -n "${PION_RT_SRC:-}" ] && [ -f "$PION_RT_SRC" ]; then
    PION_RT_FILE="$PION_RT_SRC"
    PION_RT_DIR="$(dirname -- "$PION_RT_SRC")"
  else
    PION_RT_DIR="${PION_RT_DIR:-$PION_RT_SRC}"
    PION_RT_FILE="$PION_RT_DIR/pion_rt.c"
  fi
fi

UNAME_S="$(uname -s)"
UNAME_M="$(uname -m)"
case "$UNAME_M" in
  arm64|aarch64) ARCH="arm64" ;;
  x86_64|amd64) ARCH="x64" ;;
  *) echo "build-e2e-stdio.sh: unsupported arch $UNAME_M" >&2; exit 1 ;;
esac

SHELL_LIB=""
SHELL_LIB_DIR=""
EXTRA_LIBS=""
if [ -f "$ROOT/client/target/debug/libstillfail_shell.so" ]; then
  SHELL_LIB="$ROOT/client/target/debug/libstillfail_shell.so"
  SHELL_LIB_DIR="$ROOT/client/target/debug"
elif [ -f "$ROOT/client/target/debug/libstillfail_shell.dylib" ]; then
  SHELL_LIB="$ROOT/client/target/debug/libstillfail_shell.dylib"
  SHELL_LIB_DIR="$ROOT/client/target/debug"
else
  if [ "$UNAME_S" = "Darwin" ]; then
    KIND="shell-apple"
    TARGET="darwin-$ARCH"
    LIB_NAME="libstillfail_shell.a"
  else
    KIND="shell"
    TARGET="linux-$ARCH"
    LIB_NAME="libstillfail_shell.so"
  fi
  SHELL_LIB_DIR="$(cd "$ROOT" && node scripts/native.ts path "$KIND" "$TARGET")"
  SHELL_LIB="$SHELL_LIB_DIR/$LIB_NAME"
  if [ "$UNAME_S" = "Darwin" ]; then
    if [ -f "$SHELL_LIB_DIR/libstillfail_shell.libs" ]; then
      EXTRA_LIBS="$(tr '\n' ' ' < "$SHELL_LIB_DIR/libstillfail_shell.libs")"
    else
      EXTRA_LIBS="-framework Security -framework CoreFoundation -framework SystemConfiguration -liconv -lresolv"
    fi
  fi
fi

if [ ! -f "$SHELL_LIB" ]; then
  echo "build-e2e-stdio.sh: missing shell library at $SHELL_LIB" >&2
  exit 1
fi
if [ "$UNAME_S" = "Darwin" ]; then
  EXTRA_LIBS="$EXTRA_LIBS -Wl,-U,_mb_perf_on -Wl,-U,_mb_perf_note"
fi

BUILD_DIR="$(mktemp -d "${TMPDIR:-/tmp}/pion-core-e2e-stdio.XXXXXX")"
trap 'rm -rf "$BUILD_DIR"' EXIT

"$PIONC" build --no-main \
  --emit-staticlib "$BUILD_DIR/libpion_core_runtime.a" \
  "$ROOT/pion/client-core/packages/core_runtime"

HOST_INC="-I$ROOT/pion/client-core/packages/core_abi/native -I$ROOT/pion/app/native"
STRICT="-Wall -Wextra -Werror"

# shellcheck disable=SC2086
cc -O2 -I"$PION_RT_DIR" -c "$PION_RT_FILE" -o "$BUILD_DIR/pion_rt.o"
# shellcheck disable=SC2086
cc -O2 $STRICT -c "$ROOT/pion/base/packages/shell/native/shell_pion.c" -o "$BUILD_DIR/shell_pion.o"
# shellcheck disable=SC2086
cc -O2 $STRICT $HOST_INC -I"$PION_RT_DIR" -c "$ROOT/pion/client-core/packages/core_abi/native/core_pion.c" -o "$BUILD_DIR/core_pion.o"
# shellcheck disable=SC2086
cc -O2 $STRICT -DPION_CORE_E2E_HOOKS $HOST_INC -c "$ROOT/pion/client-core/packages/core_runtime/native/core_runtime_bridge.c" -o "$BUILD_DIR/core_runtime_bridge.o"
# shellcheck disable=SC2086
cc -O2 $STRICT $HOST_INC -c "$ROOT/pion/client-core/packages/core_runtime/native/core_secure_e2e.c" -o "$BUILD_DIR/core_secure_e2e.o"
# shellcheck disable=SC2086
cc -O2 $STRICT $HOST_INC -c "$ROOT/pion/client-core/packages/core_runtime/native/core_runtime_stdio.c" -o "$BUILD_DIR/core_runtime_stdio.o"

mkdir -p "$(dirname -- "$OUT_BIN")"
TMP_OUT="$OUT_BIN.tmp.$$"
# shellcheck disable=SC2086
cc -O2 \
  "$BUILD_DIR/core_runtime_stdio.o" \
  "$BUILD_DIR/core_runtime_bridge.o" \
  "$BUILD_DIR/core_secure_e2e.o" \
  "$BUILD_DIR/core_pion.o" \
  "$BUILD_DIR/shell_pion.o" \
  "$BUILD_DIR/libpion_core_runtime.a" \
  "$BUILD_DIR/pion_rt.o" \
  "$SHELL_LIB" \
  $EXTRA_LIBS \
  -lpthread -lm -ldl \
  -o "$TMP_OUT"
mv -f "$TMP_OUT" "$OUT_BIN"

printf 'SHELL_LIB_DIR=%s\n' "$SHELL_LIB_DIR"
