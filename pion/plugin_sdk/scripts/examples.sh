#!/usr/bin/env bash
# Builds `monoid-plugin` and the example plugins (`--target wasm32 --wasm-plugin`), then verifies
# each against its committed manifest: manifest validation, SHA-256 (the build is reproducible,
# so the committed hash must match), import/export audit with zero `pion_rt` imports, and a size
# budget. Modules are optimised by the pinned `wasm-opt` (scripts/wasm-opt.sh). `--stamp` rewrites the manifests' `wasm.sha256` instead (after changing the SDK or an
# example, or bumping the toolchain).
#
# usage: scripts/examples.sh [--stamp] <out-dir>
set -euo pipefail

stamp=0
if [ "${1:-}" = "--stamp" ]; then
  stamp=1
  shift
fi
out="${1:?usage: scripts/examples.sh [--stamp] <out-dir>}"
here="$(cd "$(dirname "$0")/.." && pwd)"
pionc="${PIONC:-pionc}"
max_bytes=81920
examples="sched_vn_affinity tool_linear_demo connect_echo_demo kv_counter hook_audit view_counter_demo provider_cred_demo provider_stt_stream_demo provider_stt_batch_demo"

mkdir -p "$out"
export PION_WASM_OPT="${PION_WASM_OPT:-$(bash "$here/scripts/wasm-opt.sh")}"
"$pionc" build --release "$here/packages/plugin_cli" -o "$out/monoid-plugin"

pids=()
for ex in $examples; do
  "$pionc" build --release --target wasm32 --wasm-plugin "$here/examples/$ex" -o "$out/$ex.wasm" &
  pids+=("$!")
done
for p in "${pids[@]}"; do
  wait "$p"
done

for ex in $examples; do
  manifest="$here/examples/$ex/manifest.json"
  wasm="$out/$ex.wasm"
  if [ "$stamp" = 1 ]; then
    "$out/monoid-plugin" stamp "$manifest" "$wasm"
  fi
  "$out/monoid-plugin" verify --json "$manifest" "$wasm" > "$out/$ex.verify.json" || {
    cat "$out/$ex.verify.json"
    echo "FAIL: $ex does not verify (run scripts/examples.sh --stamp after an intended change)" >&2
    exit 1
  }
  "$out/monoid-plugin" verify "$manifest" "$wasm"
  bytes=$(wc -c < "$wasm" | tr -d ' ')
  if [ "$bytes" -ge "$max_bytes" ]; then
    echo "FAIL: $ex.wasm is $bytes bytes (budget < $max_bytes)" >&2
    exit 1
  fi
  grep -q '"pionRtImports":0' "$out/$ex.verify.json"
done
