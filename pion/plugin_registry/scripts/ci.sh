#!/usr/bin/env bash
# The whole `pion/plugin_registry` gate: format, check, release-mode tests, then `registry_e2e` on the real
# `sched_vn_affinity` example plugin built by the pinned toolchain and `wasm-opt` (its committed manifest's hash
# must match, or the approval is refused).
#
# usage: pion/plugin_registry/scripts/ci.sh [<out-dir>]
set -euo pipefail

here="$(cd "$(dirname "$0")/.." && pwd)"
repo="$(cd "$here/../.." && pwd)"
out="${1:-$(mktemp -d)}"
mkdir -p "$out"
out="$(cd "$out" && pwd)"

ENV_OUT="$(sh "$repo/pion/station/scripts/ensure-pionc.sh" --print-env)"
eval "$ENV_OUT"
export PIONC

"$PIONC" fmt --check "$here"
"$PIONC" check --locked --json "$here" > "$out/check.json" || {
  cat "$out/check.json"
  exit 1
}
"$PIONC" test --release --locked --json "$here" > "$out/test.json" || {
  cat "$out/test.json"
  exit 1
}
grep -q '"failed":0' "$out/test.json" || {
  cat "$out/test.json"
  exit 1
}

sdk="$repo/pion/plugin_sdk"
export PION_WASM_OPT="${PION_WASM_OPT:-$(bash "$sdk/scripts/wasm-opt.sh")}"
"$PIONC" build --release --target wasm32 --wasm-plugin "$sdk/examples/sched_vn_affinity" -o "$out/sched_vn_affinity.wasm"
"$PIONC" run --release --locked "$here/packages/registry_e2e" -- \
  "$sdk/examples/sched_vn_affinity/manifest.json" "$out/sched_vn_affinity.wasm" | tee "$out/e2e.json"
grep -q '"ok":true' "$out/e2e.json"
