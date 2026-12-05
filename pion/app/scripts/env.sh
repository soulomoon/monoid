# Sourced by pion/app's build and release scripts: this app's directory (A: pion/app, its platform files and out/),
# this checkout as still.fail's sources the core is built from (SF_SRC), the Hermes core's host (HERMES_HOST:
# client/hermes-host, its engine and the C each platform's core is) and the headers the UI's native code shares
# (NATIVE: pion/app/native).
A=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
export SF_SRC=${SF_SRC:-$(cd "$A/../.." && pwd)}
export HERMES_HOST=$SF_SRC/client/hermes-host
export NATIVE=$A/native
# (scripts/core.sh's Rust shell, for the macOS apps with the core: a target of this app's own)
export CARGO_TARGET_DIR=${CARGO_TARGET_DIR:-$A/out/core-target}
