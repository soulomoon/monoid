#!/bin/sh
# The client core's test files of one slice, I/N (scripts/check.sh's core-tests, CI's check-core), dealt by what each
# costs a runner's cores: the long files at their seconds below, the longest first, then every other file at one, each
# onto the slice with the least so far (the lowest among equals). Run in client/core-ts/.
# Calibrated from the per-file max across post-#11130 live CI `[timing]` runs 48020674493, 48095649158, and
# 48101083631 (8 completed slices; 48101083631 0/3 timed out) on ubuntu-24.04 (2026-12-08, 334 files): after #11130
# sped up lock-handover-crowd from 146-174 s to 27-31 s while still weighted at 146 s, slice 1/3 dropped to
# sum=192-210 s (110 s wall) while slice 0/3 carried topic-work (204 s) plus profile-rows/downloads/station-flows/
# kept/lock-admits/screens (sum=547 s, 258 s test / 292 s job on 48095649158 and >300 s timeout on 48101083631).
# Reweighting moves those heavy tests off 0/3 onto 1/3 and 2/3 (442 s/slice across 107 / 114 / 113 files on the
# three-run max weights, leaving 19 s as the heaviest sibling on 0/3).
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
long="test/topic-work.test.ts:204 test/topic-bytes.test.ts:64 test/real-size-app.test.ts:55"
long="$long test/mesh.test.ts:48 test/profile-rows.test.ts:42 test/downloads.test.ts:32"
long="$long test/lock-handover-crowd.test.ts:31 test/list-rows.test.ts:30 test/vault.test.ts:28"
long="$long test/station-flows.test.ts:24 test/kept.test.ts:23 test/fill.test.ts:22"
long="$long test/lock-admits.test.ts:21 test/lock-topic-work.test.ts:19 test/rows-changed.test.ts:19"
long="$long test/screens.test.ts:19 test/view-work.test.ts:19 test/lock-moved-state.test.ts:16"
long="$long test/lock-pair-modes-faults.test.ts:16 test/lock-station-states.test.ts:15 test/lock-left-out.test.ts:14"
long="$long test/lock-pair-faults.test.ts:14 test/views.test.ts:14 test/lock-handover.test.ts:13"
long="$long test/personal-calls-answer.test.ts:13 test/cold-open.test.ts:12 test/lock-handover-crowd-reads.test.ts:12"
long="$long test/vault-tofu.test.ts:12 test/core-flows.test.ts:11 test/lock-statements.test.ts:11"
long="$long test/lock-statements-made.test.ts:10 test/cloud-lock-coordination.test.ts:9 test/vault-replace-recovery.test.ts:9"
long="$long test/answer-timing.test.ts:8 test/composer.test.ts:8 test/lock-adopt-new-root.test.ts:8"
long="$long test/passwords.test.ts:8 test/chat-told.test.ts:7 test/cold-start-db.test.ts:7"
long="$long test/lock-pair.test.ts:7 test/chat-open-cost.test.ts:6 test/data.test.ts:6"
long="$long test/lock-pair-find.test.ts:6 test/station-file-preview.test.ts:6 test/lock-handover-model.test.ts:5"
long="$long test/lock-pending.test.ts:5 test/lock-signs-again.test.ts:5 test/pick-stations.test.ts:5"
long="$long test/workspace-vault-join.test.ts:5 test/chat-moved.test.ts:4 test/font-files.test.ts:4"
long="$long test/history-perf.test.ts:4 test/lock-prompts.test.ts:4 test/lock-state-invariants.test.ts:4"
long="$long test/mesh-credential.test.ts:4 test/part-told.test.ts:4 test/plugin-module.test.ts:4"
long="$long test/reconnect-recovery.test.ts:4 test/workspace-vault.test.ts:4 test/lock-hub-dials.test.ts:3"
long="$long test/memberships.test.ts:3 test/plugin-asks.test.ts:3 test/profiles-part.test.ts:3"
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
