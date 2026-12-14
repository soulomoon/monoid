#!/bin/sh
# The app's terminals, end to end on this machine (macOS arm64 or Linux): `native/terminal_ghostty_test.c` linked with
# `native/terminal_ghostty.c`, libghostty-vt (`scripts/native.ts`'s `ghostty-vt` for this machine) and invar's
# `packages/host/compat/pion_mb_compat.c` (what Pion's terminal calls go through), as link-stillfail.sh links the app's,
# and run. The rest of invar's host that pion_mb_compat.c names (windows, rendering, ...) is not linked: each of those
# names is defined here to abort, so the test reaches no host but the terminal's.
#
#   sh pion/app/scripts/check-terminal.sh [invar host package dir]
#
# The host package defaults to the one `pionc fetch pion/app` resolves (PIONC as link-stillfail.sh). CC the compiler
# (default cc), STILLFAIL_GHOSTTY_VT_DIR libghostty-vt already at hand.
set -eu
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname "$0")" && pwd)"
APP_DIR="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(CDPATH= cd -- "$APP_DIR/../.." && pwd)"
CC="${CC:-cc}"
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) T=darwin-arm64 SYS="-framework CoreFoundation" ;;
  Linux-x86_64) T=linux-x64 SYS="-lpthread -lm" ;;
  Linux-aarch64) T=linux-arm64 SYS="-lpthread -lm" ;;
  *) echo "check-terminal.sh: no libghostty-vt for $(uname -s) $(uname -m)" >&2; exit 2 ;;
esac
GVT="${STILLFAIL_GHOSTTY_VT_DIR:-$(cd "$REPO_ROOT" && node scripts/native.ts path ghostty-vt "$T")}"
HOST_DIR="${1:-}"
if [ -z "$HOST_DIR" ]; then
  PIONC_BIN="${PIONC:-$(command -v pionc || echo "$HOME/.pion/bin/pionc")}"
  HOST_DIR="$(cd "$REPO_ROOT" && "$PIONC_BIN" fetch pion/app |
    python3 -c 'import json, sys; print(next(p["dir"] for p in json.load(sys.stdin)["packages"] if p["name"] == "host"))')"
fi
[ -f "$HOST_DIR/compat/pion_mb_compat.c" ] || { echo "check-terminal.sh: no compat/pion_mb_compat.c in $HOST_DIR" >&2; exit 1; }
W="$(mktemp -d)"
trap 'rm -rf "$W"' EXIT
$CC -O2 -c "$APP_DIR/native/terminal_ghostty.c" -I"$GVT/include" -I"$HOST_DIR/compat" -o "$W/terminal_ghostty.o"
$CC -O2 -c "$HOST_DIR/compat/pion_mb_compat.c" -I"$HOST_DIR/compat" -I"$HOST_DIR/native" -o "$W/compat.o"
$CC -O2 -c "$APP_DIR/native/terminal_ghostty_test.c" -o "$W/test.o"
# (the host's names pion_mb_compat.c asks for, but the terminal's: aborting if anything reaches one)
nm -u "$W/compat.o" | awk '{print $NF}' | sed 's/^_//' | grep -E '^(mb_|invar_host_)' | grep -v '^mb_host_term_' |
  awk '{print "void " $0 "(void) { abort(); }"}' > "$W/stubs.body"
{ echo '#include <stdlib.h>'; cat "$W/stubs.body"; } > "$W/stubs.c"
$CC -O0 -w -c "$W/stubs.c" -o "$W/stubs.o"
# shellcheck disable=SC2086 # SYS the system's libraries, a word each
$CC -o "$W/terminal_ghostty_test" "$W/test.o" "$W/terminal_ghostty.o" "$W/compat.o" "$W/stubs.o" "$GVT/lib/libghostty-vt.a" $SYS
"$W/terminal_ghostty_test"
echo "check-terminal.sh: $T libghostty-vt ($GVT), invar's host at $HOST_DIR"
