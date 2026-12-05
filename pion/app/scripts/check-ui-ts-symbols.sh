#!/bin/sh
# Symbol gate for the `STILLFAIL_CORE=ts` UI library (`packages/stillfail_host_ts`, `build-stillfail.sh` with
# `STILLFAIL_CORE=ts`): what it leaves for the app's core to define is `client/hermes-host/core_api.h`'s names alone
# (plus `mb_core_data_dir`, the Linux / Windows / Android core's place for its files), it defines no `mb_core_*` (but
# the weak fallbacks below), and it neither defines nor references `pion/client-core` (`pion_core_runtime_*`,
# `pion_core_secure_*`, `mb_core_attach_pion_runtime`) or the Rust shell (`sf_shell_*`, `sf_free`, `bsh_*`).
#
# Usage: sh pion/app/scripts/check-ui-ts-symbols.sh <staticlib> [nm]
set -eu

[ "$#" -ge 1 ] || { echo "usage: $0 <staticlib> [nm]" >&2; exit 2; }
LIB="$1"
NM="${2:-nm}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# (Mach-O names carry a leading underscore: dropped, so one list serves every platform.)
# Run the two archive scans in parallel so large Windows/ARM64 staticlibs do not pay twice serially.
( "$NM" -g --defined-only "$LIB" 2>/dev/null | awk 'NF >= 3 {print $NF}' | sed 's/^_//' | sort -u > "$TMP/defined" ) &
pid_def=$!
( "$NM" -u "$LIB" 2>/dev/null | awk 'NF >= 1 && $0 !~ /:$/ {print $NF}' | sed 's/^_//' | sort -u > "$TMP/undefined" ) &
pid_undef=$!
rc_def=0; rc_undef=0
wait "$pid_def" || rc_def=$?
wait "$pid_undef" || rc_undef=$?
[ "$rc_def" -eq 0 ] || exit "$rc_def"
[ "$rc_undef" -eq 0 ] || exit "$rc_undef"
comm -23 "$TMP/undefined" "$TMP/defined" > "$TMP/external"

FORBIDDEN='^(pion_core_runtime_|pion_core_secure_|mb_core_attach_pion_runtime$|sf_shell_|sf_free$|bsh_)'
bad="$(cat "$TMP/defined" "$TMP/undefined" | grep -E "$FORBIDDEN" | sort -u || true)"
if [ -n "$bad" ]; then
  echo "check-ui-ts-symbols.sh: $LIB names pion/client-core or the shell:" >&2
  echo "$bad" >&2
  exit 1
fi
ALLOWED='^mb_core_(start|send|stop|screen_ack|screen_ack_wait|screen_input|route_media|data_dir)$'
# The library defines no `mb_core_*` of its own: one it did would bind the app's core calls to itself, and would also
# drop out of the external list below (`comm -23`) unseen. The only ones it may define are the weak fallbacks for what
# `apple_core.mm` / `apple_engine.m` answer when linked (`stillfail_reports_apple.m`'s `mb_core_shell_stats` and
# `mb_core_sample_js`, invar `ios_app.m`'s `mb_core_tap_line`, `mb_core_perf_line`, and `mb_core_pushed`), which no
# portable `nm` tells from strong ones: they are named here, never a `core_api.h` name.
WEAK_FALLBACKS='^mb_core_(shell_stats|sample_js|tap_line|perf_line|pushed)$'
own="$(grep -E '^mb_core_' "$TMP/defined" | grep -vE "$WEAK_FALLBACKS" || true)"
if [ -n "$own" ]; then
  echo "check-ui-ts-symbols.sh: $LIB defines mb_core_* (the app's core is to define them):" >&2
  echo "$own" >&2
  exit 1
fi
core="$(grep -E '^mb_core_' "$TMP/external" || true)"
extra="$(printf '%s\n' "$core" | grep -vE "$ALLOWED" | grep -v '^$' || true)"
if [ -n "$extra" ]; then
  echo "check-ui-ts-symbols.sh: $LIB asks its core for more than core_api.h:" >&2
  echo "$extra" >&2
  exit 1
fi
[ -n "$core" ] || { echo "check-ui-ts-symbols.sh: $LIB asks nothing of a core (not the UI library?)" >&2; exit 1; }
echo "OK: $(basename "$LIB") leaves for its core only: $(printf '%s' "$core" | tr '\n' ' ')"
# (`grep -c` ends 1 on no match, which a caller's `pipefail` would take for a failure: none off Apple)
weak_n="$(grep -cE "$WEAK_FALLBACKS" "$TMP/defined" || true)"
if [ "${weak_n:-0}" -gt 0 ]; then
  echo "OK: 0 mb_core_* defined (beyond the weak $weak_n Apple fallbacks)"
else
  echo "OK: 0 mb_core_* defined"
fi
echo "OK: 0 pion_core_runtime_* / pion_core_secure_* / sf_shell_* / bsh_* symbols defined or referenced ($(wc -l < "$TMP/defined" | tr -d ' ') global defined, $(wc -l < "$TMP/external" | tr -d ' ') external)"
