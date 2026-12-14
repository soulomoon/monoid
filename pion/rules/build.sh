#!/usr/bin/env bash
# Builds pion/rules to WebAssembly (pion/rules/js/rules.wasm) and syncs pion_wasm_rt.mjs
# using the pinned station Pion toolchain (`pion/station/TOOLCHAIN`) unless PIONC is overridden.
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$DIR/../.." && pwd)"
if [ -z "${PIONC:-}" ]; then
  PIONC="$(sh "$REPO/pion/station/scripts/ensure-pionc.sh" --print-path)"
fi
PIONC_SHARE="$(cd "$(dirname "$PIONC")/.." && pwd)/share/pion"
mkdir -p "$DIR/js"

PION_WASM_RT="${PION_WASM_RT:-$PIONC_SHARE/pion_wasm_rt.mjs}"
if [ ! -f "$PION_WASM_RT" ]; then
  echo "pion/rules/build.sh: missing pion_wasm_rt.mjs at $PION_WASM_RT (pass PION_WASM_RT matching PIONC)" >&2
  exit 1
fi
# After bundling, import.meta.url points at station/main.js. The standalone CLI
# would mistake the station for its own entry point and run its first argument.
if ! grep -q '^// CLI Runner:' "$PION_WASM_RT"; then
  echo "pion/rules/build.sh: missing // CLI Runner: marker in $PION_WASM_RT" >&2
  exit 1
fi

# Disable host wasm-opt so rules.wasm is byte-deterministic across dev machines and CI (which lacks wasm-opt).
PION_NO_WASM_OPT=1 "$PIONC" build --release --target wasm32 -p wasm_entry -o "$DIR/js/rules.wasm" "$DIR"
sed '/^\/\/ CLI Runner:/,$d' "$PION_WASM_RT" | sed '${/^$/d;}' > "$DIR/js/pion_wasm_rt.mjs"
ls -lh "$DIR/js/rules.wasm"
