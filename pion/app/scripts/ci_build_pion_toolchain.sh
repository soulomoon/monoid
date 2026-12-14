#!/bin/sh
# Fast CI builder for a pinned `AFK-surf/pion` release toolchain.
# Parallelizes QBE + libpionrt.a + libpionrt_cli.a compilation (and seed gzip
# decompression) and builds seed -> stage 1 -> stage 2 (`pionc --release`)
# without repeating the Stage-2b fixed-point self-rebuild that AFK-surf/pion's
# own CI already verifies on every commit. Installs the exact relocatable
# layout expected by `pionc`.
#
# Invariant for `--use-seed`: caller must only pass `--use-seed` when
# `pion/app/TOOLCHAIN == pion/app/TOOLCHAIN_SEED`, i.e., the pinned
# `AFK-surf/pion` commit is itself a seed-refresh commit whose checked-in
# `bootstrap/pionc-seed.ssa.gz` is the verified Stage-2 == Stage-3 fixed point
# of that exact commit's compiler sources.
#
# Usage:
#   sh pion/app/scripts/ci_build_pion_toolchain.sh <pion-src> <prefix> [--use-seed]
set -eu

if [ $# -lt 2 ]; then
  echo "usage: $0 <pion-src> <prefix> [--use-seed]" >&2
  exit 64
fi

PION_SRC="$(CDPATH= cd -- "$1" && pwd)"
PREFIX="$2"
shift 2
USE_SEED=0
while [ $# -gt 0 ]; do
  case "$1" in
    --use-seed) USE_SEED=1 ;;
    *)
      echo "unknown flag: $1" >&2
      exit 64
      ;;
  esac
  shift
done

# Every job that saves a `pion-ui-toolchain-*` cache builds it here, and one key must always hold the same bytes: the
# pionc a run restores is what every one of its CAS keys is made from (2026-12-10: a gold-linked and a bfd-linked pionc
# under one key left every package of the next run cold). So the compiler and linker are chosen here alone, whatever
# `CC` the job set for its own builds: on Linux x64 the fast linker most of pion-ui.yml's jobs built it with (lld, else
# gold, else cc's own), elsewhere the platform's compiler as its builders always used.
unset CC
# (this script's own directory for the linker's wrapper, never one a caller's environment named: only what it made is
# removed)
_pion_tc_cc_dir=""
linux_cc() {
  for ld_name in lld gold; do
    if printf 'int main(void){return 0;}\n' | cc -x c - -fuse-ld="$ld_name" -o "$_pion_tc_cc_dir/ld_probe" 2>/dev/null; then
      rm -f "$_pion_tc_cc_dir/ld_probe"
      printf '#!/bin/sh\nexec cc -fuse-ld=%s "$@"\n' "$ld_name" > "$_pion_tc_cc_dir/cc"
      chmod +x "$_pion_tc_cc_dir/cc"
      echo "$_pion_tc_cc_dir/cc"
      return 0
    fi
  done
  echo cc
}

UNAME_S="$(uname -s)"
UNAME_M="$(uname -m)"
LINK_LIBS="-lm -lpthread"
STRIP_CMD="strip --strip-unneeded"
AR_FLAGS="rcsD"
SEED_OBJ=0
STAGE1_TARGET=""
EXE=""
AS_FLAGS=""
SEED_RELEASE=0
RT_PROBE_FLAGS=""
case "$UNAME_S:$UNAME_M" in
  Darwin:arm64)
    CC=clang
    RT_FLAGS="-O2 -fno-asynchronous-unwind-tables"
    RT_PROBE_FLAGS="-mno-outline -fno-jump-tables"
    STRIP_CMD="strip -x"
    AR_FLAGS="rcs"
    QBE_TARGET="arm64_apple"
    ;;
  Linux:x86_64)
    _pion_tc_cc_dir="$(mktemp -d)"
    CC="$(linux_cc)"
    RT_FLAGS="-O2 -fPIC -fno-unwind-tables -fno-asynchronous-unwind-tables -fno-ident"
    RT_PROBE_FLAGS="-fno-semantic-interposition -fno-jump-tables -falign-functions=1 -falign-jumps=1 -falign-loops=1"
    QBE_TARGET="amd64_sysv"
    SEED_OBJ=1
    ;;
  Linux:aarch64|Linux:arm64)
    CC=cc
    RT_FLAGS="-Os -mbranch-protection=none -fno-stack-protector -fPIC -fno-unwind-tables -fno-asynchronous-unwind-tables -fno-ident"
    RT_PROBE_FLAGS="-fno-semantic-interposition -fno-jump-tables"
    QBE_TARGET="arm64"
    STAGE1_TARGET="arm64"
    ;;
  MINGW*:x86_64|MSYS*:x86_64)
    # MinGW-w64 gcc (Git Bash / MSYS2 on Windows), as AFK-surf/pion's scripts/test-windows.sh bootstraps.
    CC=gcc
    RT_FLAGS="-O2 -fno-asynchronous-unwind-tables"
    QBE_TARGET="amd64_win"
    LINK_LIBS="-lm -lws2_32 -Wl,--stack,16777216"
    AS_FLAGS="-Wa,-mbig-obj"
    EXE=".exe"
    # One compiler build instead of two on the slower Windows runner: the seed builds `--release` straight away.
    # What pionc emits follows from its sources, not from which compiler built it. Its amd64_win objects written
    # directly and in parallel: the seed is linked here against the pinned runtime, whose files are opened
    # uninheritable since pion#318 (the "failed to write CAS unit ssa" of pion#313's parallel writes on GitHub's runners).
    SEED_RELEASE=1
    ;;
  *)
    echo "FAIL: unsupported CI host $UNAME_S/$UNAME_M" >&2
    exit 1
    ;;
esac

# (the stages below link through pionc, which reads `CC` from the environment)
export CC
echo "toolchain compiler: $CC $(cat "${_pion_tc_cc_dir:-/nonexistent}/cc" 2>/dev/null | tail -n 1)"
trap 'rm -rf ${_pion_tc_cc_dir:+"$_pion_tc_cc_dir"}' EXIT

for _rt_flag in $RT_PROBE_FLAGS; do
  if printf 'int x;\n' | "$CC" -Werror "$_rt_flag" -x c -c - -o /dev/null 2>/dev/null; then
    RT_FLAGS="$RT_FLAGS $_rt_flag"
  fi
done

if [ ! -x "$PREFIX/bin/pionc$EXE" ]; then
  OUT_DIR="$PION_SRC/out"
  RT_DIR="$PION_SRC/runtime"
  mkdir -p "$OUT_DIR"
  TMP_DIR="$(mktemp -d)"
  trap 'rm -rf "$TMP_DIR" ${_pion_tc_cc_dir:+"$_pion_tc_cc_dir"}' EXIT

  QBE="$OUT_DIR/qbe$EXE"
  RT_LIB="$OUT_DIR/libpionrt.a"
  RT_CLI_LIB="$OUT_DIR/libpionrt_cli.a"
  RELEASE_BIN="$OUT_DIR/pionc_release$EXE"

  # 1. Build QBE, libpionrt.a (+ libpionrt_cli.a), and decompress seed.ssa in parallel.
  # Delegate runtime compilation to pion's canonical `scripts/build-runtime.sh` when present
  # (pion >= b37d036617) so flags, stripping, deterministic `ar`, and the 64 KB gate never drift.
  CC="$CC" sh "$PION_SRC/scripts/build-qbe.sh" "$QBE" >"$TMP_DIR/qbe.log" 2>&1 &
  PID_QBE=$!
  if [ -f "$PION_SRC/scripts/build-runtime.sh" ]; then
    CC="$CC" sh "$PION_SRC/scripts/build-runtime.sh" --out-dir "$OUT_DIR" --cli >"$TMP_DIR/rt.log" 2>&1 &
    PID_RT=$!
    PID_CLI=""
  else
    (
      # shellcheck disable=SC2086
      "$CC" -std=c11 $RT_FLAGS -Wall -Wextra -Werror -c "$RT_DIR/pion_rt.c" -o "$OUT_DIR/pion_rt.o"
      if [ -n "$STRIP_CMD" ]; then
        $STRIP_CMD "$OUT_DIR/pion_rt.o"
      fi
      rm -f "$RT_LIB"
      ZERO_AR_DATE=1 ar "$AR_FLAGS" "$RT_LIB" "$OUT_DIR/pion_rt.o"
      LIB_SIZE="$(wc -c < "$RT_LIB" | tr -d ' ')"
      if [ "$LIB_SIZE" -ge 65536 ]; then
        echo "FAIL: libpionrt.a (${LIB_SIZE} bytes) exceeds 65536-byte budget" >&2
        exit 1
      fi
    ) >"$TMP_DIR/rt.log" 2>&1 &
    PID_RT=$!
    # shellcheck disable=SC2086
    "$CC" -std=c11 $RT_FLAGS -Wall -Wextra -Werror -c "$RT_DIR/pion_cli.c" -o "$OUT_DIR/pion_cli.o" >"$TMP_DIR/cli.log" 2>&1 &
    PID_CLI=$!
  fi
  gzip -dc "$PION_SRC/bootstrap/pionc-seed.ssa.gz" > "$TMP_DIR/seed.ssa" 2>"$TMP_DIR/gzip.log" &
  PID_GZIP=$!

  RC_QBE=0; RC_RT=0; RC_CLI=0; RC_GZIP=0
  wait "$PID_QBE" || RC_QBE=$?
  wait "$PID_RT" || RC_RT=$?
  if [ -n "$PID_CLI" ]; then
    wait "$PID_CLI" || RC_CLI=$?
  fi
  wait "$PID_GZIP" || RC_GZIP=$?
  cat "$TMP_DIR/qbe.log" "$TMP_DIR/rt.log" "$TMP_DIR/gzip.log"
  if [ -f "$TMP_DIR/cli.log" ]; then
    cat "$TMP_DIR/cli.log"
  fi
  if [ "$RC_QBE" -ne 0 ] || [ "$RC_RT" -ne 0 ] || [ "$RC_CLI" -ne 0 ] || [ "$RC_GZIP" -ne 0 ]; then
    echo "FAIL: parallel QBE/runtime/seed build failed (qbe=$RC_QBE rt=$RC_RT cli=$RC_CLI gzip=$RC_GZIP)" >&2
    exit 1
  fi
  if [ -n "$PID_CLI" ]; then
    rm -f "$RT_CLI_LIB"
    ZERO_AR_DATE=1 ar "$AR_FLAGS" "$RT_CLI_LIB" "$OUT_DIR/pion_rt.o" "$OUT_DIR/pion_cli.o"
  fi

  # 2. Seed -> pionc_seed
  SEED_BIN="$TMP_DIR/pionc_seed$EXE"
  if [ "$SEED_OBJ" -eq 1 ]; then
    "$QBE" -t "$QBE_TARGET" --obj -o "$TMP_DIR/seed.o" "$TMP_DIR/seed.ssa"
  else
    "$QBE" -t "$QBE_TARGET" -o "$TMP_DIR/seed.s" "$TMP_DIR/seed.ssa"
    # shellcheck disable=SC2086
    "$CC" $AS_FLAGS -c "$TMP_DIR/seed.s" -o "$TMP_DIR/seed.o"
  fi
  # shellcheck disable=SC2086
  "$CC" "$TMP_DIR/seed.o" "$RT_CLI_LIB" $LINK_LIBS -o "$SEED_BIN"

  # 3. Either reuse exact fixed-point seed (--use-seed, verified by AFK-surf/pion CI
  #    Stage 2 == Stage 3 cross-host SSA parity) or run Stage 1 (dev) -> Stage 2 (--release)
  if [ "$USE_SEED" -eq 1 ]; then
    cp "$SEED_BIN" "$RELEASE_BIN"
  elif [ "$SEED_RELEASE" -eq 1 ]; then
    (
      cd "$PION_SRC"
      unset PION_TARGET PION_SRC PION_REGISTRY || true
      PION_QBE="$QBE" PION_RT_LIB="$RT_CLI_LIB" PION_CACHE_DIR="$TMP_DIR/cas_rel" "$SEED_BIN" build --release \
        -o "$RELEASE_BIN" compiler/src/core compiler/src/cli
    )
  else
    S1_BIN="$TMP_DIR/pionc_s1$EXE"
    (
      cd "$PION_SRC"
      export PION_QBE="$QBE"
      export PION_RT_LIB="$RT_CLI_LIB"
      unset PION_TARGET PION_SRC PION_REGISTRY || true
      if [ -n "$STAGE1_TARGET" ]; then
        PION_TARGET="$STAGE1_TARGET" PION_CACHE_DIR="$TMP_DIR/cas_s1" "$SEED_BIN" build \
          -o "$S1_BIN" compiler/src/core compiler/src/cli
      else
        PION_CACHE_DIR="$TMP_DIR/cas_s1" "$SEED_BIN" build \
          -o "$S1_BIN" compiler/src/core compiler/src/cli
      fi
      PION_CACHE_DIR="$TMP_DIR/cas_rel" "$S1_BIN" build --release \
        -o "$RELEASE_BIN" compiler/src/core compiler/src/cli
    )
  fi

  # 4. Install relocatable toolchain layout
  mkdir -p "$PREFIX/bin" "$PREFIX/lib" "$PREFIX/share/pion/runtime"
  cp "$RELEASE_BIN" "$PREFIX/bin/pionc$EXE"
  cp "$QBE" "$PREFIX/bin/qbe$EXE"
  chmod +x "$PREFIX/bin/pionc$EXE" "$PREFIX/bin/qbe$EXE"
  cp "$RT_LIB" "$PREFIX/lib/libpionrt.a"
  cp "$RT_DIR/pion_wasm_rt.mjs" "$PREFIX/share/pion/pion_wasm_rt.mjs"
  cp "$RT_DIR/pion_wasm_rt_web.mjs" "$PREFIX/share/pion/pion_wasm_rt_web.mjs"
  cp "$RT_DIR/pion_rt.c" "$PREFIX/share/pion/runtime/pion_rt.c"
  cp "$RT_DIR/pion_rt.h" "$PREFIX/share/pion/runtime/pion_rt.h"
  cp "$RT_DIR/pion_prof.c" "$PREFIX/share/pion/runtime/pion_prof.c"
  cp "$RT_DIR/pion_prof.h" "$PREFIX/share/pion/runtime/pion_prof.h"
  # (what this build keys its CAS on, `cache_fp`, said in the log of the run that built it; never fatal)
  "$PREFIX/bin/pionc$EXE" doctor --json || true
fi

