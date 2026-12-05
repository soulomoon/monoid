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
long="test/rules-fork.test.ts:170 test/rules-fork-person-a.test.ts:130 test/lock-roster4.test.ts:120"
long="$long test/rules-fork-person-c.test.ts:109"
long="$long test/rules-fork-person-b.test.ts:106 test/memory-sync-random.test.ts:95"
long="$long test/builders-replica.test.ts:89"
long="$long test/replica-heap-bounded.test.ts:72"
long="$long test/replica-retire.test.ts:71 test/mb-dirsync.test.ts:66 test/chat-handover-back.test.ts:65"
long="$long test/agy.test.ts:64 test/hub-tools.test.ts:62"
long="$long test/hub.test.ts:62 test/move-accounts.test.ts:62"
long="$long test/mb-reader-usage-page.test.ts:57 test/mb-reader-timeline.test.ts:53"
long="$long test/chat-handover.test.ts:46"
long="$long test/projects-jsonl-and-sync.test.ts:45"
long="$long test/chat-handover-steps.test.ts:39"
long="$long test/replica-stations.test.ts:39"
long="$long test/chat-handover-moves.test.ts:38 test/lock-fork-choice.test.ts:37 test/store.test.ts:36"
long="$long test/chat-handover-told.test.ts:35"
long="$long test/mb-legacy.test.ts:31"
long="$long test/mb-replica.test.ts:25 test/lock-world-3.test.ts:23"
long="$long test/move-plan-bounded.test.ts:23 test/builders-core.test.ts:22"
long="$long test/builders-stateful.test.ts:22 test/upkeep-state-and-foreign-worktrees.test.ts:22"
long="$long test/override-replace.test.ts:22"
long="$long test/builders-usage.test.ts:20 test/lock-moved-model.test.ts:20"
long="$long test/replica-transcript.test.ts:20"
long="$long test/usage-15m.test.ts:19 test/accounts-routes.test.ts:18"
long="$long test/mb-usage-counter.test.ts:18 test/vault-restore-startup.test.ts:18 test/lock-roster.test.ts:17"
long="$long test/workspace-connects.test.ts:17 test/builders-index.test.ts:16"
long="$long test/builders-recent.test.ts:16 test/dirsync.test.ts:16"
long="$long test/json-startup.test.ts:15 test/lock-world-2.test.ts:15"
long="$long test/remote.test.ts:15 test/rules-lock.test.ts:15"
long="$long test/subagent-hook.test.ts:15 test/comma-router-once.test.ts:14"
long="$long test/legacy-said-write-bounded.test.ts:14"
long="$long test/usage-counter.test.ts:14"
long="$long test/chat-list-scope-visibility.test.ts:13 test/hub-routes.test.ts:13 test/lock-world-1.test.ts:13"
long="$long test/reader-data.test.ts:13 test/builders-requested.test.ts:12"
long="$long test/chat-handover-usage.test.ts:12 test/manual-archive-mention.test.ts:12"
long="$long test/mb-fault-net-and-backpressure.test.ts:12"
long="$long test/mb-recent-chat.test.ts:12 test/mb-station-e2e.test.ts:12 test/thumbs.test.ts:12"
long="$long test/vault-once-handover.test.ts:12 test/autoarchive-last-bounded.test.ts:11"
long="$long test/builders-legacy.test.ts:11 test/chat-list-home-interleaved.test.ts:11"
long="$long test/legacy-decision-session-store.test.ts:11"
long="$long test/relay.test.ts:11 test/share.test.ts:11"
long="$long test/usage-compact-source.test.ts:11 test/builders-search.test.ts:10"
long="$long test/card-answers-window.test.ts:10 test/codex.test.ts:10 test/mb-fault-lock-and-mesh.test.ts:10"
long="$long test/mb-reader-shared-rows-perf.test.ts:10 test/preset-projects.test.ts:10"
long="$long test/w10-0-station-pion-guards.test.ts:10"
long="$long test/delete-marks-bounded.test.ts:9 test/handover-bounded.test.ts:9"
long="$long test/latest-thread-index.test.ts:9 test/legacy-edits-widget-gate.test.ts:9"
long="$long test/lock-forks.test.ts:9 test/mb-replica-carry.test.ts:9"
long="$long test/move-sizes.test.ts:9 test/pending-delivery-reader.test.ts:9 test/read-tail.test.ts:9"
long="$long test/state-question-reader.test.ts:9 test/updates.test.ts:9"
long="$long test/workspace-up-jobs-index.test.ts:9 test/autoarchive-unread-bounded.test.ts:8"
long="$long test/card-answers-legacy-edits.test.ts:8 test/cold-hub.test.ts:8 test/comma-stats.test.ts:8"
long="$long test/context.test.ts:8 test/jobs.test.ts:8"
long="$long test/reclaim-rebuildable-orphans.test.ts:8"
long="$long test/replica-handoff.test.ts:8 test/repo-branch-cleanup.test.ts:8 test/sending-pack.test.ts:8"
long="$long test/card-outbox-scan.test.ts:7 test/cc-thread-index.test.ts:7"
long="$long test/chat-list-index-entry-rowid.test.ts:7 test/chat-list-index.test.ts:7"
long="$long test/comma-stats-age-fair.test.ts:7 test/hermes.test.ts:7 test/hub-e2e.test.ts:7"
long="$long test/jobs-logs.test.ts:7 test/legacy-closed-index-store.test.ts:7"
long="$long test/legacy-decision-session-dropped.test.ts:7 test/legacy-said-store.test.ts:7"
long="$long test/mb-legacy-ids.test.ts:7"
long="$long test/reader-contract-packed.test.ts:7 test/replica-manifest.test.ts:7"
long="$long test/restate-card-concurrent-write.test.ts:7 test/slack-routes.test.ts:7"
long="$long test/vault-keeper.test.ts:7 test/waiting-progress.test.ts:7 test/workspace-activity.test.ts:7"
long="$long test/active-jobs-upgrade-integration.test.ts:6 test/admit.test.ts:6"
long="$long test/builders-vault.test.ts:6 test/card-post-index.test.ts:6"
long="$long test/cc-index-builder.test.ts:6 test/chat-configure.test.ts:6 test/chat-list-home-index.test.ts:6"
long="$long test/chat-list-index-reader.test.ts:6 test/cold-compat.test.ts:6 test/comma-adaptive-page.test.ts:6"
long="$long test/comma-task-page.test.ts:6 test/group-connect.test.ts:6"
long="$long test/job-chat-latest-prepared-bounded.test.ts:6 test/legacy-decision-time-store.test.ts:6"
long="$long test/lock-root-gone-ways.test.ts:6 test/main-thread-waits.test.ts:6 test/mb-footprint.test.ts:6"
long="$long test/mb-packed.test.ts:6"
long="$long test/mb-session-backfill.test.ts:6 test/move-scheduler.test.ts:6"
long="$long test/new-account-cap.test.ts:6 test/notice-last-bounded.test.ts:6 test/open-stuck.test.ts:6"
long="$long test/pending-existence.test.ts:6"
long="$long test/platform-edit-legacy-bounded.test.ts:6 test/process-jobs-index.test.ts:6"
long="$long test/projects-bounded.test.ts:6 test/projects-classification.test.ts:6 test/reader-line.test.ts:6"
long="$long test/reclaim-storage.test.ts:6 test/replica-export.test.ts:6 test/replica-s3.test.ts:6"
long="$long test/search-scope-lifecycle.test.ts:6 test/session-chat-index.test.ts:6"
long="$long test/session-list-scope-work.test.ts:6 test/session-up-jobs-index.test.ts:6"
long="$long test/sidebar-said-rowid.test.ts:6 test/signed.test.ts:6 test/state-default-card-reader.test.ts:6"
long="$long test/transcripts.test.ts:6"
long="$long test/widget-source-index.test.ts:6 test/worktree-cow.test.ts:6 test/agent-start-errors.test.ts:5"
long="$long test/archive-mark-index.test.ts:5 test/autoarchive-marks-bounded.test.ts:5"
long="$long test/card-before-answered-bounded.test.ts:5 test/chat-handover-flush.test.ts:5"
long="$long test/comma-stats-build-bounded.test.ts:5 test/feishu.test.ts:5"
long="$long test/job-chat-origin-prepared-bounded.test.ts:5 test/legacy-agent-build.test.ts:5"
long="$long test/legacy-edits-build.test.ts:5 test/legacy-login-store.test.ts:5"
long="$long test/legacy-people-since-store.test.ts:5 test/logins.test.ts:5"
long="$long test/mb-legacy-rest.test.ts:5 test/mb-lookups.test.ts:5"
long="$long test/mb-outflow-chats.test.ts:5 test/mb-reader-shared-chats.test.ts:5"
long="$long test/old-turn-count-startup.test.ts:5"
long="$long test/run-held.test.ts:5 test/runtime-io-main-thread.test.ts:5 test/screens.test.ts:5"
long="$long test/session-list-index.test.ts:5 test/usage-retire.test.ts:5"
long="$long test/usage-timing-bounded.test.ts:5 test/vault-outcome-outbox.test.ts:5"
long="$long test/vault-uses-index.test.ts:5 test/warm-evict.test.ts:5"
# Measured unlisted station/test files (2026-12-04, Linux x64, 4-way on pvg-office-1, 762 unlisted of 951 total):
# 143 newly added/grown files rounding to >= 5 s (up to 16 s) added below; duplicate reclaim-storage.test.ts entry removed.
long="$long test/memory-home-switch.test.ts:16 test/chat-handover-history.test.ts:15"
long="$long test/xshare-hub.test.ts:14 test/messages-page-legacy-letters.test.ts:13"
long="$long test/chat-handover-opener.test.ts:13 test/browser-signin-revocation.test.ts:13"
long="$long test/builders-permit.test.ts:13 test/memory-runners-bounded.test.ts:12"
long="$long test/model-servers.test.ts:11 test/multi-workspace-agents.test.ts:11"
long="$long test/memory-sync.test.ts:11 test/sessions-handover.test.ts:11"
long="$long test/page-letter-index.test.ts:10 test/usage-compact-write.test.ts:10"
long="$long test/mesh-handover.test.ts:10 test/mb-session-up-jobs.test.ts:9"
long="$long test/claude-setup-token.test.ts:9 test/replica-path-escape-security.test.ts:9"
long="$long test/post-block-builder.test.ts:9 test/mb-search.test.ts:9 test/cc.test.ts:9"
long="$long test/legacy-said-read-bounded.test.ts:9 test/session-counts.test.ts:9"
long="$long test/pool-repick.test.ts:9 test/policy-decisions-bounded.test.ts:8"
long="$long test/chat-archive.test.ts:8 test/mb-idle-programs.test.ts:8"
long="$long test/usage-chat-backfill.test.ts:8 test/long-chat.test.ts:8 test/selection-intent.test.ts:8"
long="$long test/fb44-auth-failover.test.ts:8 test/reader-processes.test.ts:8"
long="$long test/regenerate-title.test.ts:8 test/session-directory-index.test.ts:8"
long="$long test/pool-shared-account.test.ts:7 test/replica-chat-builder.test.ts:7"
long="$long test/usage-fill.test.ts:7 test/notice-legacy-edits-bounded.test.ts:7"
long="$long test/restate-card-live-repair.test.ts:7 test/mb-memory-merge.test.ts:7"
long="$long test/mb-search-history.test.ts:7 test/replica-low-disk.test.ts:7"
long="$long test/card-posts-builder.test.ts:7 test/mb-reader-open-jobs.test.ts:7"
long="$long test/tell-agent-upgrade-bounded.test.ts:7 test/lock.test.ts:7 test/multi-account.test.ts:7"
long="$long test/presets.test.ts:7 test/state-about-bounded.test.ts:7"
long="$long test/messages-page-unprepared-said.test.ts:7 test/storage-classes.test.ts:7"
long="$long test/fb66-tools-unreachable.test.ts:7 test/progress-prefs.test.ts:6"
long="$long test/hub-codex-bad-request.test.ts:6 test/slack-stop.test.ts:6"
long="$long test/services-io-main-thread.test.ts:6 test/session-directory-arguments.test.ts:6"
long="$long test/model-catalog.test.ts:6 test/card-outbox-store.test.ts:6"
long="$long test/handover-recovery.test.ts:6 test/messages-page-legacy-said.test.ts:6"
long="$long test/session-bindings-index.test.ts:6 test/hub-takeup-bounded.test.ts:6"
long="$long test/sidebar-legacy-edits-bounded.test.ts:6 test/handover-undeclared-end.test.ts:6"
long="$long test/search-job-workspace.test.ts:6 test/kiro.test.ts:6"
long="$long test/session-bindings-use-bounded.test.ts:6 test/card-outbox-legacy-bounded.test.ts:6"
long="$long test/pending-handed-bounded.test.ts:6 test/post-after-batch.test.ts:6"
long="$long test/profile-quota-hours.test.ts:6 test/mb-reader-changed.test.ts:6"
long="$long test/many-threads-bounded.test.ts:6 test/updates-routes.test.ts:6"
long="$long test/reader-program.test.ts:6 test/lock-root-out.test.ts:6 test/accounts-login.test.ts:6"
long="$long test/messages-page-legacy-edits.test.ts:6 test/pion-station-hygiene.test.ts:6"
long="$long test/local-status.test.ts:6 test/job-name-first-bounded.test.ts:6"
long="$long test/starts-afresh-source.test.ts:6 test/cc-threads-bounded.test.ts:6"
long="$long test/legacy-edits-store.test.ts:6 test/lock-moved.test.ts:6 test/mb-card-posts.test.ts:6"
long="$long test/vault-pending-duplicate.test.ts:5 test/self-memory.test.ts:5"
long="$long test/feishu-quoted.test.ts:5 test/hub-parts.test.ts:5 test/memory-edit.test.ts:5"
long="$long test/rig-bootstrap-admission.test.ts:5 test/mb-said.test.ts:5 test/stats-reads.test.ts:5"
long="$long test/lock-heads.test.ts:5 test/mb-archive-marks.test.ts:5"
long="$long test/chat-history-pending-card.test.ts:5 test/vault-box-version-race.test.ts:5"
long="$long test/latest-thread-members-bounded.test.ts:5 test/search.test.ts:5 test/browser.test.ts:5"
long="$long test/cold-archive-batches.test.ts:5 test/sidebar-search-legacy-edits.test.ts:5"
long="$long test/vault-member-duplicate.test.ts:5 test/fb68-account-restricted.test.ts:5"
long="$long test/legacy-decision-time-query.test.ts:5 test/orphan-runners.test.ts:5"
long="$long test/replica-export-bounded.test.ts:5 test/mb-reader-session-place.test.ts:5"
long="$long test/job-chat-latest-origin.test.ts:5 test/remote-budget.test.ts:5 test/heap.test.ts:5"
long="$long test/upload-waits.test.ts:5 test/peer-forward.test.ts:5 test/chat-list-scope-build.test.ts:5"
long="$long test/autoarchive-jobs-bounded.test.ts:5 test/mb-search-scope.test.ts:5"
long="$long test/vault-version-race.test.ts:5 test/chat-share-index.test.ts:5"
long="$long test/move-reads-bounded.test.ts:5 test/feishu-api-files.test.ts:5 test/keep-relays.test.ts:5"
long="$long test/mb-archive-last.test.ts:5 test/inbound-existing-lookup.test.ts:5"
long="$long test/card-outbox-worker.test.ts:5 test/live-locator.test.ts:5"
long="$long test/legacy-edits-query-scope.test.ts:5 test/legacy-edits-live-repair.test.ts:5"
long="$long test/workspaces-routes.test.ts:5 test/fb39-warm-auth-concurrency.test.ts:5"
long="$long test/mb-cc-index.test.ts:5 test/legacy-edits-upgrade.test.ts:5"
long="$long test/drive-transfers.test.ts:5 test/mb-session-lookups.test.ts:5"
long="$long test/rescue-client.test.ts:5 test/mb-reader-jobs-ends.test.ts:5"
long="$long test/reader-telemetry.test.ts:5 test/signin-outcome-outbox.test.ts:5"
long="$long test/chat-history-reader.test.ts:5 test/job-name-first-index.test.ts:5"
long="$long test/sidebar-said-reader.test.ts:5 test/mb-usage-check.test.ts:5"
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
