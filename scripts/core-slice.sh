#!/bin/sh
# The client core's test files of one slice, I/N (scripts/check.sh's core-tests, CI's check-core), dealt by what each
# costs a runner's cores: the long files at their seconds below, the longest first, then every other file at one, each
# onto the slice with the least so far (the lowest among equals). Run in client/core-ts/.
# Calibrated from the per-file max across 3 recent 346-file live CI `[timing]` runs (48275063315, 48274784109,
# 48273001601) on ubuntu-24.04 (2026-12-09, 346 files): stale weights left slice 1/3 at sum=406-407 s (209-212 s step)
# and slice 0/3 at sum=511 s (253 s step on slower Azure SKU) while slice 2/3 sat at sum=285-291 s (154-160 s step).
# Reweighting balances all 3 slices to 447 / 447 / 446 s across 112 / 116 / 118 files (moving view-work,
# lock-topic-work, core-flows, cold-open, views, and chat-told off slice 0/3 so lock-admits:18 is its heaviest sibling).
# real-size-app.test.ts (38) is gone: its test runs in topic-bytes.test.ts's process on the one real-size sweep both
# read (real-size-asked.ts `sweep`), leaving 435 / 435 / 434.
# topic-work.test.ts (2026-12-10) runs its statements on SQLite's WASM build with the statement kernel's meter (the
# scale gate, scripts/scale-gate.ts) where it ran on node:sqlite: 15% more CPU over the same sweeps (185 -> 213 s of
# CPU on pvg-office-2, two runs), so 207 -> 240 until a runner's [timing] says.
s=${1:-0/1}
case "$s" in
  *[!/0-9]*|*/*/*|/*|*/) echo "core-slice.sh: invalid slice '$s' (expected I/N with 0 <= I < N)" >&2; exit 2 ;;
  */*) ;;
  *) echo "core-slice.sh: invalid slice '$s' (expected I/N with 0 <= I < N)" >&2; exit 2 ;;
esac
i=${s%/*} n=${s#*/}
if [ "$n" -lt 1 ] || [ "$i" -ge "$n" ]; then
  echo "core-slice.sh: invalid slice '$s' (expected I/N with 0 <= I < N)" >&2
  exit 2
fi
long="test/topic-work.test.ts:240 test/topic-bytes.test.ts:68 test/lock-handover-crowd.test.ts:38"
long="$long test/mesh.test.ts:38 test/view-work.test.ts:38"
long="$long test/lock-topic-work.test.ts:34 test/vault.test.ts:33 test/profile-rows.test.ts:28"
long="$long test/rows-changed.test.ts:23 test/station-flows.test.ts:22 test/core-flows.test.ts:20"
long="$long test/list-rows.test.ts:19 test/cold-open.test.ts:18 test/lock-admits.test.ts:18"
long="$long test/views.test.ts:18 test/chat-told.test.ts:17 test/lock-station-states.test.ts:15"
long="$long test/chat-open-cost.test.ts:14 test/cloud-lock-coordination.test.ts:14 test/downloads.test.ts:14"
long="$long test/fill.test.ts:14 test/lock-handover.test.ts:13 test/lock-moved-state.test.ts:13"
long="$long test/cold-start-db.test.ts:12 test/lock-pair-faults.test.ts:12 test/lock-handover-crowd-reads.test.ts:11"
long="$long test/lock-statements.test.ts:11 test/composer.test.ts:10 test/kept.test.ts:10"
long="$long test/lock-left-out.test.ts:10 test/station-file-preview.test.ts:10 test/vault-replace-recovery.test.ts:10"
long="$long test/vault-tofu.test.ts:10 test/answer-timing.test.ts:9 test/lock-statements-made.test.ts:9"
long="$long test/passwords.test.ts:9 test/screens.test.ts:9 test/lock-adopt-new-root.test.ts:8"
long="$long test/lock-handover-model.test.ts:8 test/history-perf.test.ts:7 test/lock-pair-modes-faults.test.ts:7"
long="$long test/workspace-vault-join.test.ts:7 test/data.test.ts:6 test/lock-hub-dials.test.ts:6"
long="$long test/lock-pair.test.ts:6 test/personal-calls-answer.test.ts:6 test/reconnect-recovery.test.ts:6"
long="$long test/workspace-vault.test.ts:6 test/xshare.test.ts:6 test/lock-pair-find.test.ts:5"
long="$long test/lock-pending.test.ts:5 test/lock-signs-again.test.ts:5 test/memberships.test.ts:5"
long="$long test/mesh-credential.test.ts:5 test/profiles-part.test.ts:5 test/chat-moved.test.ts:4"
long="$long test/lock-moved.test.ts:4 test/lock-prompts.test.ts:4 test/part-told.test.ts:4"
long="$long test/pick-stations.test.ts:4 test/decorate-twice.test.ts:3 test/font-files.test.ts:3"
long="$long test/lock-calls-answer.test.ts:3 test/plugin-module.test.ts:3 test/projects-core.test.ts:3"
ls test/*.test.ts | awk -v i="$i" -v n="$n" -v long="$long" '
  function put(f, c,   g, b) { b = 0; for (g = 1; g < n; g++) if (load[g] < load[b]) b = g; load[b] += c; if (b == i) print f }
  BEGIN { k = split(long, l, " ") }
  { have[$0] = 1; all[NR] = $0 }
  END {
    for (j = 1; j <= k; j++) { split(l[j], q, ":"); want[q[1]] = 1; if (q[1] in have) { m++; lf[m] = q[1]; lc[m] = q[2] + 0 } }
    for (a = 2; a <= m; a++) {
      f = lf[a]; c = lc[a]
      for (b = a - 1; b >= 1 && (lc[b] < c || (lc[b] == c && lf[b] > f)); b--) { lf[b + 1] = lf[b]; lc[b + 1] = lc[b] }
      lf[b + 1] = f; lc[b + 1] = c
    }
    for (j = 1; j <= m; j++) put(lf[j], lc[j])
    for (r = 1; r <= NR; r++) if (!(all[r] in want)) put(all[r], 1)
  }'
