#!/bin/sh
# Before a pion/app/TOOLCHAIN or invar pin moves: every static gate pion-ui-check holds the pins to, then one compile of
# every CI workspace's tests with the new pionc (`pionc test --no-run --json`), so all of a new compiler's diagnostics
# (a new E_* check that refuses old code) come out in one run rather than one CI job at a time. Each step runs whatever
# the one before it said; the script fails if any did, naming each.
#
# Usage: sh pion/app/scripts/ci-upgrade-preflight.sh [--pionc PATH] [--static-only]
#   --pionc PATH   the compiler to build with (default: $PIONC, else the TOOLCHAIN pin's
#                  ~/.cache/pion-ui-toolchain/<sha>/bin/pionc, as ci_build_pion_toolchain.sh installs it)
#   --static-only  the static gates alone, no pionc
set -eu

ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
cd "$ROOT"

PIONC_ARG=""
STATIC_ONLY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --pionc)
      [ $# -ge 2 ] || { echo "ci-upgrade-preflight.sh: --pionc needs a path" >&2; exit 2; }
      PIONC_ARG=$2
      shift 2
      ;;
    --static-only)
      STATIC_ONLY=1
      shift
      ;;
    -h | --help)
      sed -n '2,11p' "$0"
      exit 0
      ;;
    *)
      echo "ci-upgrade-preflight.sh: unknown argument: $1 (see --help)" >&2
      exit 2
      ;;
  esac
done

WORK=$(mktemp -d "${TMPDIR:-/tmp}/ci-upgrade-preflight.XXXXXX")
trap 'rm -rf "$WORK"' EXIT INT TERM
FAILED=""
STEPS=0

# step NAME CMD...: runs CMD, its output in a log of its own, said whatever it ends in
step() {
  name=$1
  shift
  STEPS=$((STEPS + 1))
  log="$WORK/step-$STEPS.log"
  t0=$(date +%s)
  if "$@" > "$log" 2>&1; then
    echo "ok    $name ($(($(date +%s) - t0))s)"
  else
    rc=$?
    echo "FAIL  $name (exit $rc, $(($(date +%s) - t0))s):"
    sed 's/^/      /' "$log"
    FAILED="$FAILED
  $name"
  fi
}

echo "== static gates"
step "check-toolchain.sh" sh pion/app/scripts/check-toolchain.sh
step "check-toolchain.sh --self-test" sh pion/app/scripts/check-toolchain.sh --self-test
step "check-invar-pin.sh" sh pion/app/scripts/check-invar-pin.sh
step "check-hygiene.sh" sh pion/app/scripts/check-hygiene.sh
step "check-shell-syntax.py" python3 pion/app/scripts/check-shell-syntax.py
step "ci-timeouts.py" python3 scripts/ci-timeouts.py

if [ "$STATIC_ONLY" = 0 ]; then
  if [ -n "$PIONC_ARG" ]; then
    PIONC=$PIONC_ARG
  elif [ -z "${PIONC:-}" ]; then
    sha=$(sh pion/app/scripts/check-toolchain.sh --read pion/app/TOOLCHAIN) || {
      echo "ci-upgrade-preflight.sh: pion/app/TOOLCHAIN is not one commit (check-toolchain.sh --read)" >&2
      exit 1
    }
    PIONC="$HOME/.cache/pion-ui-toolchain/$sha/bin/pionc"
  fi
  [ -x "$PIONC" ] || {
    echo "ci-upgrade-preflight.sh: no pionc at $PIONC: build the pin's with pion/app/scripts/ci_build_pion_toolchain.sh, or pass --pionc" >&2
    exit 1
  }
  echo "== every CI workspace's tests compiled with $PIONC"

  # (pion-client-core-test's layout: the client core's workspace with core_runtime among its members, beside the
  # workspaces its pion.toml names, and the station's SQLite bridge its real-SQLite tests link)
  cc_root="$WORK/client-core-tests"
  mkdir -p "$cc_root/pion/station/packages"
  cp -a pion/base pion/client-core pion/rules pion/plugin_registry pion/plugin_sdk "$cc_root/pion/"
  cp -a pion/station/packages/sqlite_ffi "$cc_root/pion/station/packages/"
  awk '
    { print }
    /^members = \[$/ { print "  \"packages/core_runtime\","; members++ }
    END { if (members != 1) exit 1 }
  ' pion/client-core/pion.toml > "$cc_root/pion/client-core/pion.toml"

  for ws in pion/ui pion/base pion/rules pion/sched pion/fullstack pion/plugin_sdk pion/plugin_registry; do
    step "pionc test --no-run $ws" "$PIONC" test --release --no-run --json "$ws"
  done
  step "pionc test --no-run pion/client-core (with core_runtime)" "$PIONC" test --release --no-run --json "$cc_root/pion/client-core"
  # (pion-ui-check's twelve core app packages)
  step "pionc test --no-run pion/app (12 core packages)" "$PIONC" test --release --no-run --json pion/app \
    -p core -p sfscreens -p sfapp_assets_native -p sfcore -p sfbase \
    -p app_state -p settings -p sfgraphic -p sffixture -p sfreplay \
    -p sfdesk -p sf_smoke
fi

if [ -n "$FAILED" ]; then
  echo "ci-upgrade-preflight.sh: failed:$FAILED"
  exit 1
fi
echo "ci-upgrade-preflight.sh: all $STEPS steps passed"
