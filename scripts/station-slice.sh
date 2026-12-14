#!/bin/sh
# The station's test files of one slice, I/N (scripts/check.sh's station-tests, CI's check-station), dealt by what
# each costs a runner's cores: the long files at their seconds below, the longest first, then every other file at two
# (a slice of some 108 of them took 200 core-seconds on Studio), each onto the slice with the least so far (the lowest
# among equals). Dealt one long file to a slice by place, rules-fork (125 core-seconds, its model's draws on four
# workers) took 2 in its slice beside its share of the rest, check-station (2) 148-218 s where the others were 73-171,
# eight runs of 2026-11-14. Seconds are user and system time alone on Studio with four workers (LOCK_FORK_WORKERS=4,
# as CI's runners have), 2026-11-14. On CI those two model runners cost more than that beside a slice's other files:
# dealt at 125 and 46, check-station (0) with rules-fork was 145-187 s and (1) with lock-roster4 127-152, the others
# 79-137 (fork-pr-6238 43593595033, ci/film-macos-oldest 43593584773, feat/mbui-viz 43593193529), so they count 230
# and 90, what those runs make of them. A file named here and gone is skipped; one grown long is added.
# Measured again file by file (each alone, four side by side, Studio, 2026-11-14): every file of 5 s or more at
# its seconds, rules-fork and lock-roster4 kept at what CI makes of their models' workers. Dealt with the old list's
# nine long files and 2 for the rest, slice 3 held 322 measured seconds where the others held 215-288, and was
# check-station (3) 184-204 s on every push for hours (comma-stats 27 s, replica-retire 20, mb-reader-timeline 18,
# mb-replica 16, autoarchive-last-bounded 14, accounts-routes 12, counted 2 each); dealt by these, 241-259 and
# rules-fork's slice 297. A file grown long is added, one named here and gone skipped.
# Measured again (every file, six side by side, Studio, 2026-11-16), after the lock models kept the signatures they had
# checked (lock-world-sim.ts) and the Comma statistics' tests stopped waiting 5 s a try on a database they hold
# (stats.ts `BUSY_MS`): each file at the larger of its core-seconds and its seconds, as its slot is held that long;
# rules-fork and lock-roster4 at what CI made of them before (230 and 90) times what their own time came to (129 core-s
# of 177, 27 of 63); cold-routes at its core-seconds (its 31 s are a Mac's qlmanage over a video that is none).
# Check-station (0) with rules-fork had been 119-187 s and (1) 127-190 where the others were 93-169 (2026-11-16).
# Measured again (2026-11-23, Linux x64, the 848 files each alone in its own process, four side by side as CI's
# runners have, LOCK_FORK_WORKERS=4): every file of 5 s or more at its seconds, the rest at 2 (those averaged 2.1). The
# list had stopped at 2026-11-16's 85 files while the files grew to 848: the MoonBit stations' live, e2e and fault
# files came at 2, and check-station (0) and (3) neared their 5 minutes (p90 271 and 254 s, the others 212-222, main's
# 34 runs of 2026-11-22). The list is dealt longest first whatever its order (the awk below sorts it), so a file added
# at its end is dealt in its place; dealt by these, the six slices hold within a few seconds of each other.
# Run in station/.
s=${1:-0/1}
case "$s" in
  *[!/0-9]*|*/*/*|/*|*/) echo "station-slice.sh: invalid slice '$s' (expected I/N with 0 <= I < N)" >&2; exit 2 ;;
  */*) ;;
  *) echo "station-slice.sh: invalid slice '$s' (expected I/N with 0 <= I < N)" >&2; exit 2 ;;
esac
i=${s%/*} n=${s#*/}
if [ "$n" -lt 1 ] || [ "$i" -ge "$n" ]; then
  echo "station-slice.sh: invalid slice '$s' (expected I/N with 0 <= I < N)" >&2
  exit 2
fi
# Measured again on CI's own runners (2026-11-25, two runs of all seven slices of 45696584284 and 45698095993, each file
# timed from its start to its end four at a time in its slice's order, as run-files.mjs runs them): every file of 5 s
# or more at the mean of its two seconds, the rest at 2 (those averaged 1.8). Timed so on the runners, each file's
# seconds already hold what its slice's other files cost it, the lock models' four workers too, so no file is set by
# hand. The rules had gone through Pion's Wasm 4.8 times faster (#8402): rules-fork-person-a, -b and -c took 25-54 s
# and rules-fork 41 where they were dealt at 340 and 180, while legacy-agent-build, comma-stats-age-fair,
# projects-jsonl-and-sync and others of 20-45 s came at 2, so check-station (5) and (6) took 238-290 s where (0) and
# (2) took 164-192. Dealt by these, the seven slices of those runs come to 154-168 s, (0) with mb-fault-replica-retire
# alone at its 168.
# mb-fault-replica-retire's three tests are three files since (2026-11-26), its 168 shared by what each took alone on
# afk-ap-pool-eqk7e8 (Linux x64, two runs each, means 8.3, 38.5 and 106.2 s): the copies 9, the move 42, the faults 117.
# Recalibrated (2026-11-29): the seven LOCK_FORK_WORKERS=4 model files burn 3.4-4.1x CPU (measured via wait4 on
# afk-ap-pool-eqk7e8: rules-fork 97.4 core-s, rules-fork-person-a 74.5, lock-roster4 68.6, rules-fork-person-c 62.3,
# rules-fork-person-b 60.8, lock-fork-choice 21.3, lock-roster 9.7). Weighted only by wall time after #8770, slice 5
# drew rules-fork + lock-roster4 and slice 3 drew rules-fork-person-b/c + lock-fork-choice while slices 0-2 drew none,
# pushing check-station (5) to 211 s mean / 254-304 s max (timeout on fork-pr-9354 #46266763055) where slice 2 was
# 161 s. Those seven are now weighted at their CI-scaled core-seconds (1.75x eqk7e8 core-s, giving r=0.97 against
# 8 recent CI runs); grown files (mb-dirsync, agy, replica-stations, chat-handover-told) and 30 newly >= 5 s unlisted
# files from a uniform 951-file Linux x64 sweep are updated; shrunk comma-surface-scope (1.4 s) drops back to 2, and
# fsync-fixed legacy-edits-build (20.3 s -> 5.7 s solo) is set to 5. Each of the five heavy 4-worker files now lands on
# its own slice (814-816 units).
# Measured again on CI's runners (2026-12-10, two runs of all eight slices, each file's top-level tests summed as
# run-files.mjs reports them on every run now, the median of the two): every file of 5 s or more at its median, the rest
# at 2; the seven LOCK_FORK_WORKERS=4 model files keep their CI-scaled core-seconds above (what they cost a slice's
# other files beside their own wall). The list had stopped at 951 files while they grew to 1016: 21 of 5 s or more
# were unlisted or off by more than twice (mb-reader-usage-page 151 s dealt at 57, move-plan-bounded 47 at 23,
# workspace-connects 35 at 17), and the slices of today's runs ran 105-215 s. mb-reader-usage-page alone holds a
# slice at 114-189 s whatever the deal. run-files.mjs's `[timing]` lines name each run's files off this list by more
# than twice.
# Measured again on CI's runners (2026-12-13, three green eight-slice runs 49033735789, 49044860250 and
# 49075211846, 24 slices across 1082 test files): every file of 5 s or more at its three-run recalibrated
# seconds, the rest at 2; the seven LOCK_FORK_WORKERS=4 core_weighted files are recalibrated at 1.4x their
# three-run mean from 24-slice regression (r=0.918), and scale-reads (25 s) and scale-propagate (20 s) live here.
# The model files dealt at their core-seconds, not their wall (run-files.mjs leaves them out of its comparison):
core_weighted="test/rules-fork.test.ts test/rules-fork-person-a.test.ts test/lock-roster4.test.ts test/rules-fork-person-c.test.ts test/rules-fork-person-b.test.ts test/lock-fork-choice.test.ts test/lock-roster.test.ts"
long="test/hub.test.ts:74 test/chat-handover.test.ts:73"
long="$long test/memory-sync-random.test.ts:70 test/agy.test.ts:63 test/chat-handover-back.test.ts:63"
long="$long test/move-accounts.test.ts:63 test/rules-fork.test.ts:60 test/replica-heap-bounded.test.ts:57"
long="$long test/mb-dirsync.test.ts:56 test/replica-retire.test.ts:55 test/lock-roster4.test.ts:50"
long="$long test/mb-replica.test.ts:49 test/replica-stations.test.ts:48 test/chat-handover-moves.test.ts:47"
long="$long test/mb-reader-usage-page-compact.test.ts:46 test/move-plan-bounded.test.ts:46 test/chat-handover-steps.test.ts:44"
long="$long test/workspace-connects.test.ts:44 test/chat-handover-told.test.ts:42"
long="$long test/rules-fork-person-c.test.ts:42 test/rules-fork-person-b.test.ts:41"
long="$long test/mb-reader-timeline.test.ts:40 test/mb-reader-usage-page.test.ts:40 test/cloud-archive.test.ts:37"
long="$long test/rules-fork-person-a.test.ts:37 test/dirsync.test.ts:36 test/mb-legacy.test.ts:35"
long="$long test/builders-replica.test.ts:34 test/projects-jsonl-and-sync.test.ts:33"
long="$long test/override-replace.test.ts:28 test/hub-tools.test.ts:27 test/remote.test.ts:26"
long="$long test/scale-reads.test.ts:25 test/accounts-routes.test.ts:24 test/store.test.ts:24"
long="$long test/connect-directory.test.ts:23 test/replica-transcript.test.ts:23"
long="$long test/repo-branch-cleanup.test.ts:23 test/lock-fork-choice.test.ts:21 test/cold-hub.test.ts:20"
long="$long test/legacy-decision-session-store.test.ts:20 test/legacy-said-write-bounded.test.ts:20"
long="$long test/scale-propagate.test.ts:20 test/usage-15m.test.ts:20 test/new-account-cap.test.ts:17"
long="$long test/replica-s3.test.ts:17 test/hub-routes.test.ts:16 test/usage-cache.test.ts:16"
long="$long test/chat-list-home-interleaved.test.ts:15 test/comma-router-once.test.ts:15"
long="$long test/rules-lock.test.ts:15 test/agent-start-errors.test.ts:14 test/cas-image.test.ts:14"
long="$long test/hub-e2e.test.ts:14 test/json-startup.test.ts:14 test/mb-usage-counter.test.ts:14"
long="$long test/xshare-hub.test.ts:14 test/card-answers-window.test.ts:13"
long="$long test/chat-list-scope-visibility.test.ts:13 test/move-sizes.test.ts:13"
long="$long test/preset-projects.test.ts:13 test/autoarchive-last-bounded.test.ts:12"
long="$long test/lock-moved-model.test.ts:12 test/usage-counter.test.ts:12"
long="$long test/vault-mine-authors-bounded.test.ts:12 test/w10-0-station-pion-guards.test.ts:12"
long="$long test/reader-line.test.ts:11 test/relay.test.ts:11 test/thumbs.test.ts:11"
long="$long test/usage-compact-source.test.ts:11 test/builders-stateful.test.ts:10"
long="$long test/chat-handover-usage.test.ts:10 test/cloud-archive-interop.test.ts:10"
long="$long test/mb-recent-chat.test.ts:10 test/p0-privacy-delete-archive.test.ts:10"
long="$long test/shared-upload-delete.test.ts:10 test/delete-marks-bounded.test.ts:9"
long="$long test/handover-bounded.test.ts:9 test/handover-codex-stop-switch.test.ts:9"
long="$long test/mb-reader-shared-rows-perf.test.ts:9 test/replica-archive-batch.test.ts:9"
long="$long test/replica-handoff.test.ts:9 test/selection-intent.test.ts:9 test/builders-core.test.ts:8"
long="$long test/cc-thread-index.test.ts:8 test/chat-list-index.test.ts:8 test/codex.test.ts:8"
long="$long test/context.test.ts:8 test/feishu.test.ts:8 test/latest-thread-index.test.ts:8"
long="$long test/legacy-decision-session-dropped.test.ts:8 test/legacy-edits-widget-gate.test.ts:8"
long="$long test/manual-archive-mention.test.ts:8 test/mb-packed.test.ts:8"
long="$long test/pending-delivery-reader.test.ts:8 test/share-pool-login.test.ts:8 test/updates.test.ts:8"
long="$long test/widget-source-index.test.ts:8 test/catalog-access.test.ts:7 test/chat-moving-writes.test.ts:7"
long="$long test/jobs-logs.test.ts:7 test/jobs.test.ts:7 test/legacy-said-store.test.ts:7"
long="$long test/lock-roster.test.ts:7 test/mb-reader-session-place.test.ts:7"
long="$long test/mb-reader-shared-chats.test.ts:7 test/restate-card-concurrent-write.test.ts:7"
long="$long test/state-default-card-reader.test.ts:7 test/state-question-reader.test.ts:7"
long="$long test/autoarchive-unread-bounded.test.ts:6 test/browser-signin-revocation.test.ts:6"
long="$long test/builders-index.test.ts:6 test/builders-permit.test.ts:6 test/builders-recent.test.ts:6"
long="$long test/card-outbox-scan.test.ts:6 test/chat-handover-opener.test.ts:6"
long="$long test/chat-list-home-index.test.ts:6 test/chat-list-index-entry-rowid.test.ts:6"
long="$long test/comma-stats.test.ts:6 test/legacy-closed-index-store.test.ts:6"
long="$long test/messages-page-legacy-letters.test.ts:6 test/projects-classification.test.ts:6"
long="$long test/reader-contract-packed.test.ts:6 test/reclaim-storage.test.ts:6"
long="$long test/search-scope-lifecycle.test.ts:6 test/session-chat-index.test.ts:6"
long="$long test/session-counts.test.ts:6 test/sidebar-said-rowid.test.ts:6 test/signed.test.ts:6"
long="$long test/slack-routes.test.ts:6 test/subagent-hook.test.ts:6 test/telegram.test.ts:6"
long="$long test/waiting-progress.test.ts:6 test/builders-requested.test.ts:5 test/chat-configure.test.ts:5"
long="$long test/chat-handover-history.test.ts:5 test/comma-adaptive-page.test.ts:5"
long="$long test/comma-cmft-v2.test.ts:5 test/default-visibility.test.ts:5 test/group-connect.test.ts:5"
long="$long test/job-chat-latest-prepared-bounded.test.ts:5 test/legacy-decision-time-store.test.ts:5"
long="$long test/legacy-said-read-bounded.test.ts:5 test/mb-outflow-chats.test.ts:5"
long="$long test/mb-session-backfill.test.ts:5 test/mesh-handover.test.ts:5 test/move-scheduler.test.ts:5"
long="$long test/old-turn-count-startup.test.ts:5 test/open-stuck.test.ts:5"
long="$long test/platform-edit-legacy-bounded.test.ts:5 test/policy-decisions-bounded.test.ts:5"
long="$long test/process-jobs-index.test.ts:5 test/projects-bounded.test.ts:5 test/replica-manifest.test.ts:5"
long="$long test/replica-path-escape-security.test.ts:5 test/usage-chat-backfill.test.ts:5"
ls test/*.test.ts | awk -v i="$i" -v n="$n" -v long="$long" '
  function put(f, c,   g, b) { b = 0; for (g = 1; g < n; g++) if (load[g] < load[b]) b = g; load[b] += c; if (b == i) print f }
  BEGIN { k = split(long, l, " ") }
  { have[$0] = 1; all[NR] = $0 }
  END {
    for (j = 1; j <= k; j++) { split(l[j], q, ":"); want[q[1]] = 1; if (q[1] in have) { m++; lf[m] = q[1]; lc[m] = q[2] + 0 } }
    # (the longest first, by name among equals, whatever order the list says them in: one added at its end is still
    # dealt in its place)
    for (a = 2; a <= m; a++) {
      f = lf[a]; c = lc[a]
      for (b = a - 1; b >= 1 && (lc[b] < c || (lc[b] == c && lf[b] > f)); b--) { lf[b + 1] = lf[b]; lc[b + 1] = lc[b] }
      lf[b + 1] = f; lc[b + 1] = c
    }
    for (j = 1; j <= m; j++) put(lf[j], lc[j])
    for (r = 1; r <= NR; r++) if (!(all[r] in want)) put(all[r], 2)
  }'
