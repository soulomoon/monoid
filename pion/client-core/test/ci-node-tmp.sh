#!/usr/bin/env bash
# Print a private directory for SQLite scratch files only if parity_cli can run there.
# The caller removes it. No output means to keep the original TMPDIR.
set -euo pipefail
[ -d /dev/shm ] || exit 0
[ "$(df -Pk /dev/shm 2>/dev/null | awk 'NR == 2 { print $4 }')" -ge 1048576 ] 2>/dev/null || exit 0
dir="$(mktemp -d /dev/shm/pion-client-core-node.XXXXXX 2>/dev/null)" || exit 0
if cp /bin/true "$dir/exec-probe" 2>/dev/null && "$dir/exec-probe" 2>/dev/null; then
  rm -f "$dir/exec-probe" 2>/dev/null || true
  printf '%s\n' "$dir"
else
  rm -rf "$dir" 2>/dev/null || true
fi
