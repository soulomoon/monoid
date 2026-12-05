#!/bin/sh
# Static hygiene gates for pion/ui and pion/app.
# Uses explicit `if grep ...; then exit 1; fi` (never `! grep` under `set -e`,
# which bash ignores for non-final commands).
#
# Usage: sh pion/app/scripts/check-hygiene.sh [repo-root]
set -eu

ROOT="${1:-.}"

for req_dir in \
  "$ROOT/pion/app/packages" \
  "$ROOT/pion/app/packages/core" \
  "$ROOT/pion/app" \
  "$ROOT/pion/ui"; do
  if [ ! -d "$req_dir" ]; then
    echo "::error::check-hygiene.sh: required directory missing: $req_dir" >&2
    exit 1
  fi
done
for req_file in \
  "$ROOT/pion/app/packages/sfreplay/pion.toml" \
  "$ROOT/pion/app/packages/sfreplay/src/platform_wasm.pion"; do
  if [ ! -f "$req_file" ]; then
    echo "::error::check-hygiene.sh: required file missing: $req_file" >&2
    exit 1
  fi
done

if grep -rn --include='*.pion' "Glass::liquid" "$ROOT/pion/app/packages/"; then
  echo "::error::Direct paint::Glass::liquid call is forbidden in pion/app/packages/" >&2
  exit 1
fi

if grep -rn --include='*.pion' --include='*.c' --include='*.h' "pion_mbc_test_" "$ROOT/pion/app/packages/core/"; then
  echo "::error::Test hook pion_mbc_test_* must not appear in production pion/app/packages/core/" >&2
  exit 1
fi

if grep -rn --include='*.pion' "debug_assert(" "$ROOT/pion/app/" "$ROOT/pion/ui/"; then
  echo "::error::debug_assert( is forbidden in pion/app/ and pion/ui/ (CI runs --release where debug_assert is stripped)" >&2
  exit 1
fi

if ! grep -q '"src/platform_native.pion" = \["native"\]' "$ROOT/pion/app/packages/sfreplay/pion.toml"; then
  echo "::error::sfreplay/pion.toml must gate src/platform_native.pion to [\"native\"] target" >&2
  exit 1
fi

if grep -rn 'extern "C"' "$ROOT/pion/app/packages/sfreplay/src/platform_wasm.pion"; then
  echo "::error::extern \"C\" is forbidden in sfreplay/src/platform_wasm.pion" >&2
  exit 1
fi

echo "OK: check-hygiene.sh passed all 5 static hygiene gates"
