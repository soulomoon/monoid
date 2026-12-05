#!/bin/sh
# Link the pure-Pion still.fail UI (`STILLFAIL_CORE=ts`, `packages/stillfail_host_ts`) into an app's program with the
# app's own `client/hermes-host/core_api.h` core. Thin wrapper over `link-stillfail.sh` (`STILLFAIL_CORE=ts`).
set -eu
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname "$0")" && pwd)"
STILLFAIL_CORE=ts exec sh "$SCRIPT_DIR/link-stillfail.sh" "$@"
