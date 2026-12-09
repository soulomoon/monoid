#!/usr/bin/env bash
# Holds an arm64 build of stillfail-sched to this machine's: cross-builds the CLI for linux arm64 (zig's static musl
# as the C compiler and linker), runs both vector files under qemu-user and compares `plugin-conformance --emit`
# (every case's decision, faults and fuel, run twice) byte for byte with the native CLI's.
#
#   bash pion/sched/scripts/arm64-parity.sh <work dir> [<native stillfail-sched>]
#
# With no native CLI it leaves the arm64 emit in <work dir>/arm64.jsonl for the caller to compare (CI builds both at
# once).
# Takes PIONC (default `pionc`), ZIG (default `zig`) and QEMU (default `qemu-aarch64-static`, else `qemu-aarch64`).
set -euo pipefail

if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
  echo "usage: arm64-parity.sh <work dir> [<native stillfail-sched>]" >&2
  exit 2
fi
work="$1"
native="${2:-}"
root="$(cd "$(dirname "$0")/../../.." && pwd)"
pionc="${PIONC:-pionc}"
zig="${ZIG:-zig}"
qemu="${QEMU:-}"
if [ -z "$qemu" ]; then
  qemu="$(command -v qemu-aarch64-static || command -v qemu-aarch64)" || {
    echo "arm64-parity.sh: no qemu-aarch64 (set QEMU)" >&2
    exit 2
  }
fi
mkdir -p "$work"
work="$(cd "$work" && pwd)"

cat > "$work/cc-arm64.sh" <<EOF
#!/bin/sh
exec $(printf '%q' "$zig") cc -target aarch64-linux-musl -static -fno-sanitize=undefined "\$@"
EOF
chmod +x "$work/cc-arm64.sh"

cd "$root"
CC="$work/cc-arm64.sh" "$pionc" build --release --target arm64 -p sched_cli -o "$work/stillfail-sched-arm64" pion/sched
arm=("$qemu" "$work/stillfail-sched-arm64")

"${arm[@]}" conformance pion/sched/vectors/conformance.json
"${arm[@]}" plugin-conformance pion/sched/vectors/plugin_conformance.json
"${arm[@]}" plugin-conformance pion/sched/vectors/plugin_conformance.json --emit > "$work/arm64.jsonl"
[ -n "$native" ] || exit 0
"$native" plugin-conformance pion/sched/vectors/plugin_conformance.json --emit > "$work/amd64.jsonl"
a="$(sha256sum < "$work/amd64.jsonl" | cut -d' ' -f1)"
b="$(sha256sum < "$work/arm64.jsonl" | cut -d' ' -f1)"
echo "plugin-conformance --emit: native $a, arm64 $b ($(wc -l < "$work/amd64.jsonl") cases)"
if [ "$a" != "$b" ]; then
  diff "$work/amd64.jsonl" "$work/arm64.jsonl" | head -20 >&2 || true
  echo "arm64-parity.sh: arm64 decides differently from the native build" >&2
  exit 1
fi
