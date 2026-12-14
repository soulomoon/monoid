#!/bin/sh
set -eu

REPO_ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
HELPER="$REPO_ROOT/.github/ensure-win-unzip.sh"
PY="$(command -v python3 || command -v python)"

TMP="$(mktemp -d "${TMPDIR:-/tmp}/test-ensure-win-unzip.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

# Build a small test archive matching fetch-webview2.sh's nested layout.
mkdir -p "$TMP/src/build/native/include"
printf '/* WebView2 test header */\n' > "$TMP/src/build/native/include/WebView2.h"
(cd "$TMP/src" && "$PY" -m zipfile -c "$TMP/test.nupkg" build)

# Build a restricted bin dir with sh, mkdir, cat, chmod, grep, python3, and NO unzip.
NO_UNZIP_BIN="$TMP/no-unzip-bin"
mkdir -p "$NO_UNZIP_BIN"
for cmd in sh mkdir cat chmod grep; do
  ln -s "$(command -v "$cmd")" "$NO_UNZIP_BIN/$cmd"
done
ln -s "$PY" "$NO_UNZIP_BIN/python3"

# 1. When unzip is absent, sourcing helper installs shim into RUNNER_TEMP/shim, updates PATH & GITHUB_PATH,
#    and extracts archives with `unzip -q` (fetch-webview2.sh), `-qo` (download-artifact.sh), `-oq`, `-d`, and `--`.
RUNNER_TEMP="$TMP/rt1"
GITHUB_PATH="$TMP/gh_path_1"
mkdir -p "$RUNNER_TEMP"
: > "$GITHUB_PATH"
(
  export PATH="$NO_UNZIP_BIN"
  export RUNNER_TEMP GITHUB_PATH
  ! command -v unzip >/dev/null 2>&1 || { echo "FAIL: unzip unexpectedly present in stripped PATH" >&2; exit 1; }
  . "$HELPER"
  [ "$ENSURE_WIN_UNZIP_INSTALLED" = "1" ] || { echo "FAIL: expected ENSURE_WIN_UNZIP_INSTALLED=1" >&2; exit 1; }
  [ "$(command -v unzip)" = "$RUNNER_TEMP/shim/unzip" ] || { echo "FAIL: shim not first in PATH" >&2; exit 1; }
  grep -qx "$RUNNER_TEMP/shim" "$GITHUB_PATH" || { echo "FAIL: GITHUB_PATH missing shim dir" >&2; exit 1; }

  # Exact fetch-webview2.sh pattern: (cd "$D/$V" && unzip -q ../$V.nupkg)
  mkdir -p "$TMP/out1/1.0"
  (cd "$TMP/out1/1.0" && unzip -q "$TMP/test.nupkg")
  grep -q "WebView2 test header" "$TMP/out1/1.0/build/native/include/WebView2.h"

  # Exact download-artifact.sh pattern: unzip -qo "$zip" -d "$out_dir"
  mkdir -p "$TMP/out2"
  unzip -qo "$TMP/test.nupkg" -d "$TMP/out2"
  grep -q "WebView2 test header" "$TMP/out2/build/native/include/WebView2.h"

  # Combined -oq and separate -o -q -d
  mkdir -p "$TMP/out2b"
  unzip -oq "$TMP/test.nupkg" -d "$TMP/out2b"
  grep -q "WebView2 test header" "$TMP/out2b/build/native/include/WebView2.h"

  # -- separator
  mkdir -p "$TMP/out3"
  (cd "$TMP/out3" && unzip -- "$TMP/test.nupkg")
  grep -q "WebView2 test header" "$TMP/out3/build/native/include/WebView2.h"

  # Fail-closed on unsupported options (-n, -qn, -Z1, -p, bare -) and member filters
  for bad in "-n" "-qn" "-Z1" "-p" "-"; do
    if unzip "$bad" "$TMP/test.nupkg" 2>/dev/null; then
      echo "FAIL: $bad should fail closed" >&2; exit 1
    fi
  done
  if unzip -q "$TMP/test.nupkg" "build/*" 2>/dev/null; then
    echo "FAIL: member filter should fail closed" >&2; exit 1
  fi
)

# 2. When real unzip is already on PATH, sourcing helper is a no-op.
WITH_UNZIP_BIN="$TMP/with-unzip-bin"
mkdir -p "$WITH_UNZIP_BIN"
for cmd in sh mkdir cat chmod grep; do
  ln -s "$(command -v "$cmd")" "$WITH_UNZIP_BIN/$cmd"
done
printf '#!/bin/sh\nexit 0\n' > "$WITH_UNZIP_BIN/unzip"
chmod +x "$WITH_UNZIP_BIN/unzip"
RUNNER_TEMP="$TMP/rt2"
GITHUB_PATH="$TMP/gh_path_2"
mkdir -p "$RUNNER_TEMP"
: > "$GITHUB_PATH"
(
  export PATH="$WITH_UNZIP_BIN"
  export RUNNER_TEMP GITHUB_PATH
  . "$HELPER"
  [ "$ENSURE_WIN_UNZIP_INSTALLED" = "0" ] || { echo "FAIL: expected ENSURE_WIN_UNZIP_INSTALLED=0" >&2; exit 1; }
  [ ! -e "$RUNNER_TEMP/shim/unzip" ] || { echo "FAIL: should not create shim when unzip exists" >&2; exit 1; }
  [ ! -s "$GITHUB_PATH" ] || { echo "FAIL: should not touch GITHUB_PATH when unzip exists" >&2; exit 1; }
  # 3. ENSURE_WIN_UNZIP_FORCE=1 + ENSURE_WIN_UNZIP_DIR + ENSURE_WIN_UNZIP_NO_GITHUB_PATH=1 writes an isolated shim without touching PATH/GITHUB_PATH.
  ENSURE_WIN_UNZIP_FORCE=1 ENSURE_WIN_UNZIP_DIR="$TMP/forced-shim" ENSURE_WIN_UNZIP_NO_GITHUB_PATH=1 . "$HELPER"
  [ "$ENSURE_WIN_UNZIP_INSTALLED" = "1" ] || { echo "FAIL: expected ENSURE_WIN_UNZIP_INSTALLED=1 when forced" >&2; exit 1; }
  [ -x "$TMP/forced-shim/unzip" ] || { echo "FAIL: forced shim not created" >&2; exit 1; }
  [ ! -s "$GITHUB_PATH" ] || { echo "FAIL: forced isolated shim must not touch GITHUB_PATH" >&2; exit 1; }
  [ "$(command -v unzip)" = "$WITH_UNZIP_BIN/unzip" ] || { echo "FAIL: forced isolated shim must not prepend PATH" >&2; exit 1; }
  mkdir -p "$TMP/out4"
  PATH="$NO_UNZIP_BIN" "$TMP/forced-shim/unzip" -qo "$TMP/test.nupkg" -d "$TMP/out4"
  grep -q "WebView2 test header" "$TMP/out4/build/native/include/WebView2.h"
)

echo "ensure-win-unzip test ok"
