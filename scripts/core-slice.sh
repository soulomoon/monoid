#!/bin/sh
# The client core's test files of one slice, I/N (scripts/check.sh's core-tests, CI's check-core), dealt by what each
# costs a runner's cores: the long files at their seconds below, the longest first, then every other file at two, each
# onto the slice with the least so far (the lowest among equals). Run in client/core-ts/.
# Measured across all 298 files on Linux x64 (pvg-office-1, 2026-12-04, each file alone in its own process, four side by
# side, 0 failures, total 1525.6 s): every file of 5 s or more at its rounded seconds, the rest at 2. Updating the table
# captures newly added heavy files (notably vault-replace-recovery 22 s, which previously landed uncalibrated near the
# end of slice 1/3 and pushed check-core (1) to 221 s vs 114/117 s on slices 0/2, plus device-auth-clarity 7 s,
# history-perf 7 s, agy-file-input 6 s, coldstart-fanout 6 s, workspace-vault-join 6 s, station-file-preview 6 s,
# transcripts-shown 6 s, station 6 s) and grown files (topic-bytes 82 s, real-size-app 64 s, topic-work 63 s,
# profile-rows 31 s, core-flows 27 s, station-flows 23 s, downloads 22 s, cloud-lock-coordination 18 s, cold-open 17 s)
# so longest-first dealing through test/run-files.mjs keeps all three slices balanced with no late-tail stragglers.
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
long="test/topic-bytes.test.ts:82 test/real-size-app.test.ts:64 test/topic-work.test.ts:63"
long="$long test/mesh.test.ts:49 test/vault.test.ts:38 test/profile-rows.test.ts:31"
long="$long test/lock-handover-crowd.test.ts:31 test/core-flows.test.ts:27 test/station-flows.test.ts:23"
long="$long test/downloads.test.ts:22 test/vault-replace-recovery.test.ts:22 test/list-rows.test.ts:21"
long="$long test/rows-changed.test.ts:21 test/vault-tofu.test.ts:20 test/fill.test.ts:19"
long="$long test/cold-start-db.test.ts:19 test/view-work.test.ts:18 test/cloud-lock-coordination.test.ts:18"
long="$long test/cold-open.test.ts:17 test/lock-topic-work.test.ts:16 test/screens.test.ts:16"
long="$long test/chat-told.test.ts:15 test/lock-handover.test.ts:14 test/answer-timing.test.ts:13"
long="$long test/lock-pair-faults.test.ts:12 test/composer.test.ts:12 test/kept.test.ts:12"
long="$long test/views.test.ts:11 test/lock-admits.test.ts:11 test/lock-left-out.test.ts:10"
long="$long test/chat-open-cost.test.ts:10 test/data.test.ts:10 test/lock-pair-modes-faults.test.ts:10"
long="$long test/lock-handover-crowd-reads.test.ts:10 test/decorate-twice.test.ts:10 test/core.test.ts:9"
long="$long test/personal-calls-answer.test.ts:9 test/lock-statements.test.ts:9 test/vault-cross-workspace.test.ts:8"
long="$long test/lock-statements-made.test.ts:8 test/lock-station-states.test.ts:7 test/reconnect-recovery.test.ts:7"
long="$long test/device-auth-clarity.test.ts:7 test/lock-adopt-new-root.test.ts:7 test/lock-pair.test.ts:7"
long="$long test/workspace-vault.test.ts:7 test/lock-handover-model.test.ts:7 test/profiles-part.test.ts:7"
long="$long test/history-perf.test.ts:7 test/agy-file-input.test.ts:6 test/coldstart-fanout.test.ts:6"
long="$long test/personal-replaced-keepers.test.ts:6 test/workspace-vault-join.test.ts:6 test/station-file-preview.test.ts:6"
long="$long test/chat-moved.test.ts:6 test/font-files.test.ts:6 test/lock-pending.test.ts:6"
long="$long test/transcripts-shown.test.ts:6 test/station.test.ts:6 test/lock-moved-state.test.ts:6"
long="$long test/lock-pair-find.test.ts:5 test/drive-kept.test.ts:5 test/shared-changed.test.ts:5"
long="$long test/cloud-asked.test.ts:5 test/lock-state-invariants.test.ts:5 test/bridge.test.ts:5"
long="$long test/lock-signs-again.test.ts:5 test/device-close.test.ts:5 test/transfers.test.ts:5"
long="$long test/drive.test.ts:5 test/drive-browse.test.ts:5 test/typography-prefs.test.ts:5"
long="$long test/part-told.test.ts:5 test/fonts.test.ts:5"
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
    for (r = 1; r <= NR; r++) if (!(all[r] in want)) put(all[r], 2)
  }'
