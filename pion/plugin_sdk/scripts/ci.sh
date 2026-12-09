#!/usr/bin/env bash
# The whole `pion/plugin_sdk` gate: format, check, release-mode tests, then the example plugins
# built for `--target wasm32 --wasm-plugin` and verified by `monoid-plugin verify`.
#
# usage: pion/plugin_sdk/scripts/ci.sh [<out-dir>]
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
bash "$here/scripts/examples.sh" "$out"
# (the app's tests run the view example as a copy of its own)
python3 "$here/scripts/check-app-fixture.py" "$out"
