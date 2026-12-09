#!/usr/bin/env bash
# Runs `pion/plugin_sdk`'s example plugins as their real `--wasm-plugin` modules on `pion/wasm_vm`
# (src/main.pion). Without `--built` it first builds and verifies them into <out-dir>
# (`pion/plugin_sdk/scripts/examples.sh`); with it, <out-dir> already holds them, as after
# `pion/plugin_sdk/scripts/ci.sh <out-dir>`.
#
# usage: pion/wasm_vm/tests/plugin_examples/run.sh [--built] [<out-dir>]
set -euo pipefail

built=0
if [ "${1:-}" = "--built" ]; then
  built=1
  shift
fi
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../../../.." && pwd)"
out="${1:-$(mktemp -d)}"
mkdir -p "$out"
out="$(cd "$out" && pwd)"

ENV_OUT="$(sh "$repo/pion/station/scripts/ensure-pionc.sh" --print-env)"
eval "$ENV_OUT"
export PIONC

if [ "$built" = 0 ]; then
  bash "$repo/pion/plugin_sdk/scripts/examples.sh" "$out"
fi
"$PIONC" fmt --check "$here"
"$PIONC" build --release "$here" -o "$out/wasm_vm_plugin_examples"
"$out/wasm_vm_plugin_examples" "$repo/pion/plugin_sdk/examples" "$out"
