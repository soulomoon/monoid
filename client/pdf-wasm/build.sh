#!/bin/sh
# Builds the browser PDF worker wasm (`pdf-worker.wasm`) into DIR (default out/pdf-wasm).
# Standalone Cargo workspace (does not touch client/Cargo.lock) using pure safe Rust `hayro`.
#   build.sh [DIR]
# binaryen's `wasm-opt -Oz` makes the cargo output smaller (3.60 MiB to 2.96 MiB), so a build that finds no wasm-opt
# fails instead of shipping the larger file. PION_WASM_OPT names the binary. Without it the script uses `wasm-opt` or
# `moon-wasm-opt` on PATH, then ~/.moon/bin. PION_NO_WASM_OPT=1 builds without wasm-opt.
# CI installs binaryen version_125 (.github/actions/setup-native-linux). Change this line together with that pin, so
# that the key of the artifact (scripts/native.ts) changes too.
set -eu
export PATH="$HOME/.cargo/bin:$PATH"
out=${1:-}
root=$(cd "$(dirname "$0")" && pwd)
cd "$root"

locked=""
if [ -f "$root/Cargo.lock" ]; then
  locked="--locked"
fi

CARGO_ENCODED_RUSTFLAGS="-Ctarget-feature=+simd128" \
  cargo build $locked --profile wasm-release --target wasm32-unknown-unknown

target=${CARGO_TARGET_DIR:-$root/target}
wasm_in="$target/wasm32-unknown-unknown/wasm-release/stillfail_pdf_wasm.wasm"
out=${out:-$root/../../out/pdf-wasm}
mkdir -p "$out"
wasm_out="$out/pdf-worker.wasm"

if [ "${PION_NO_WASM_OPT:-0}" = "1" ]; then
  cp -f "$wasm_in" "$wasm_out"
  ls -la "$wasm_out"
  exit 0
fi

wasm_opt=${PION_WASM_OPT:-}
if [ -n "$wasm_opt" ]; then
  if [ ! -x "$wasm_opt" ]; then
    echo "build.sh: PION_WASM_OPT=$wasm_opt is not an executable" >&2
    exit 1
  fi
elif command -v wasm-opt >/dev/null 2>&1; then
  wasm_opt=$(command -v wasm-opt)
elif command -v moon-wasm-opt >/dev/null 2>&1; then
  wasm_opt=$(command -v moon-wasm-opt)
elif [ -x "$HOME/.moon/bin/moon-wasm-opt" ]; then
  wasm_opt="$HOME/.moon/bin/moon-wasm-opt"
else
  echo "build.sh: no wasm-opt for pdf-worker.wasm (install binaryen or set PION_WASM_OPT; PION_NO_WASM_OPT=1 builds without it)" >&2
  exit 1
fi

"$wasm_opt" -Oz --strip-debug --strip-producers \
  --enable-bulk-memory --enable-nontrapping-float-to-int \
  --enable-sign-ext --enable-mutable-globals --enable-simd \
  "$wasm_in" -o "$wasm_out"
size_in=$(wc -c < "$wasm_in")
size_out=$(wc -c < "$wasm_out")
if [ "$size_out" -ge "$size_in" ]; then
  echo "build.sh: $wasm_out is $size_out bytes, not smaller than cargo's $size_in: $wasm_opt did not optimize it" >&2
  exit 1
fi
ls -la "$wasm_out"
