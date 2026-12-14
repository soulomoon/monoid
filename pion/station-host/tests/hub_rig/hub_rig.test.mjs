// Node test wrapper for `pion/station-host/tests/hub_rig` (real `actor.pion::run` + virtual clock + scripted turns).
// Compiles the `hub_rig` Pion binary once and runs each suite individually against the real `host_sessions::run` loop.
import { execFileSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../../..");
const pkgDir = here;
const binPath = join(tmpdir(), `hub-rig-test-${process.pid}`);

function resolvePionc() {
  if (process.env.PIONC && existsSync(process.env.PIONC)) return process.env.PIONC;
  return "pionc";
}

before(() => {
  execFileSync(resolvePionc(), ["build", pkgDir, "-o", binPath], {
    cwd: repoRoot,
    stdio: "inherit",
  });
});

after(() => {
  rmSync(binPath, { force: true });
});

function runSuite(name) {
  execFileSync(binPath, ["--filter", name], { cwd: repoRoot, stdio: "inherit" });
}

test("hub-rig(smoke): real actor.pion::run loop, MCP chat_post + chat_state, virtual clock 60s waitOver", () => runSuite("smoke"));
test("hub-rig(notice-code-e2e): live failed model turn persists station.notice.modelWhy in entries.notice", () => runSuite("notice-code-e2e"));
test("hub-rig(long-chat): mid-turn compaction steer, unsteerable one-shot prompt, short chat skip, cleared long chat", () => runSuite("long-chat"));
test("hub-rig(steer-ack): a steer posted mid-turn is given once after Written and Read in either order, never on a stale ack", () => runSuite("steer-ack"));
test("hub-rig(actor-afresh-source): live account-switch failover across 513 runtime_sessions rows clears resume and switches profile", () => runSuite("actor-afresh-source"));
test("hub-rig(background-work-read): restart recovery dispatches rate_limit refill and restores 600s waiting timer", () => runSuite("background-work-read"));
test("hub-rig(many-threads-bounded): 10x extra joined threads keeps cleared prompt and tool execution bounded", () => runSuite("many-threads-bounded"));
test("hub-rig(pending-existence): failed_input suppresses tight retry loop while sibling sessions and WorkspaceBack proceed", () => runSuite("pending-existence"));
test("hub-rig(lifecycle-waits): DeleteSession removes session row and workspace dir while preserving external transcripts", () => runSuite("lifecycle-waits"));
test("hub-rig(review-pending-card-reader): options card posted, edited in place, reflected in Entries, closed via CloseCard", () => runSuite("review-pending-card-reader"));
test("hub-rig(actor-card-state-reader): options card need_human closed by person reply and completed all_done", () => runSuite("actor-card-state-reader"));
test("hub-rig(waiting-progress): virtual clock 30s waitOver, mid-wait message cancellation, watch=true job re-arming", () => runSuite("waiting-progress"));
test("hub-rig(open-stuck): start failure does not wedge running state; Evict cancels stop token; Archive persists archived_at", () => runSuite("open-stuck"));
test("hub-rig(handover-recovery): two-generation handover.json write and crash recovery without handover.json", () => runSuite("handover-recovery"));
test("hub-rig(handover-kept-sends): sequential restarts claim handover.json cleanly and resume chat delivery", () => runSuite("handover-kept-sends"));
test("hub-rig(orphan-runners): session deleted between handover and restart is ignored while kept session resumes", () => runSuite("orphan-runners"));
test("hub-rig(agent-start-errors): launch failure posts station notice and Command::Retry recovers cleanly", () => runSuite("agent-start-errors"));
test("hub-rig(regenerate-title): mid-turn SetTitle updates title with zero steers injected into active turn", () => runSuite("regenerate-title"));
test("hub-rig(cold-shutdown): Request::Hold pauses delivery until Request::Release and shuts down cleanly", () => runSuite("cold-shutdown"));
test("hub-rig(state-question-reader): need_human question recorded on turn 1, person reply answered in turn 2 all_done", () => runSuite("state-question-reader"));
test("hub-rig(conversation-extra): multi-agent shared thread posts visible in Entries across conversation members", () => runSuite("conversation-extra"));
test("hub-rig(conversation-review-fixes): conversation anchor preserves title across SetTitle and single-member Archive", () => runSuite("conversation-review-fixes"));
test("hub-rig(default-visibility): default_hidden session still delivers inbound turns through live actor", () => runSuite("default-visibility"));
test("hub-rig(manual-archive-mention): manual Archive sets archived_auto=0 and new message reopens and delivers", () => runSuite("manual-archive-mention"));
test("hub-rig(wave3-legacy-decision-session-dropped): live ReadIndexBuilder Scope worker drains complete=2 stale decision_session after handover", () => runSuite("wave3-legacy-decision-session-dropped"));
test("hub-rig(wave3-legacy-decision-session-store): live ReadIndexBuilder Scope worker completes 80-row decision_session backfill after handover", () => runSuite("wave3-legacy-decision-session-store"));
test("hub-rig(wave3-chat-share-index): live ReadIndexBuilder Scope worker handover gating, close settle, concurrent writer capture, and retry", () => runSuite("wave3-chat-share-index"));
test("hub-rig(wave3-actor-card-state-reader): concurrent deliveryCardState readers share handover preparation when one cancels", () => runSuite("wave3-actor-card-state-reader"));
test("hub-rig(wave3-many-threads-bounded): 10x extra threads invariance across cleared prompt, need_human, refused, archiveFacts, and kept auto-archive", () => runSuite("wave3-many-threads-bounded"));
test("hub-rig(wave3-pending-existence): deliveries_pending/letter_deliveries_pending index plans, keyset skip over 2000 rows, and 200-idle restart takeUp", () => runSuite("wave3-pending-existence"));
test("hub-rig(wave3-state-question-reader): concurrent stateQuestion handover cancellation, external answer rejection, and stale turn-end race", () => runSuite("wave3-state-question-reader"));
test("hub-rig(wave3-review-pending-card-reader): reviewPendingCard reader reflects edited pending card without stale text", () => runSuite("wave3-review-pending-card-reader"));
test("hub-rig(wave3-cold-hub): ArchiveCadence single pack, busy skip, restore_workspace, transcript pack/restore, and tmp cleanup", () => runSuite("wave3-cold-hub"));
test("hub-rig(wave3-cold-archive): cancelled pack_workspace preserves files and concurrent pack_workspace fibers succeed", () => runSuite("wave3-cold-archive"));
test("hub-rig(wave3-conversation-archive): background Scope partial cold-restore settles valid and corrupt members independently", () => runSuite("wave3-conversation-archive"));
test("hub-rig(wave3-manual-archive-mention): quoted edit preservation and cold workspace restore barrier before fetch", () => runSuite("wave3-manual-archive-mention"));
test("hub-rig(wave3-upkeep-state-and-foreign-worktrees): 40 idle sessions 16/round cadence, 60s startup grace, and persisted upkeep-state.json", () => runSuite("wave3-upkeep-state-and-foreign-worktrees"));
test("hub-rig(wave3-reclaim-rebuildable-orphans): 25h vs 23h node_modules cutoff, archive cursor advancement, and orphan room reclaim", () => runSuite("wave3-reclaim-rebuildable-orphans"));
test("hub-rig(wave3-reclaim-storage): DeleteSession workspace removal, stale worktree pruning, SESSION_PATHS_PAGE plan, and upkeep pass", () => runSuite("wave3-reclaim-storage"));
test("hub-rig(wave3-repo-branch-cleanup): shared-clone stale branch pruning, active worktree protection, bundle cleanup, and relieve_repos_now", () => runSuite("wave3-repo-branch-cleanup"));
test("hub-rig(wave3-storage-classes): UpkeepHooks round preserves authoritative files and runs storage class bounds", () => runSuite("wave3-storage-classes"));
test("hub-rig(wave3-projects-classification): <workspace-projects> header injection, chat_configure project/tags, and chat_list project/offset/compact", () => runSuite("wave3-projects-classification"));
test("hub-rig(wave3-autoarchive-jobs-bounded): manual Archive with 60 exited jobs stays non-blocking and archives cleanly", () => runSuite("wave3-autoarchive-jobs-bounded"));
test("hub-rig(wave3-worktree-cow): live git repo Full vs Sparse checkout byte-for-byte parity and parse_worktree_args CoW fast-path", () => runSuite("wave3-worktree-cow"));
test("hub-rig(wave3-handover-recovery): crash restart without handover.json clears running without auto-spawning and resumes on new message", () => runSuite("wave3-handover-recovery"));
test("hub-rig(wave3-handover-kept-sends): target-is-directory atomic write refusal leaves zero .tmp leftovers and sequential restarts claim handover.json", () => runSuite("wave3-handover-kept-sends"));
test("hub-rig(fb39-warm-auth-concurrency): auth_retry short-circuits dead/pinned, switches unpinned, skips passive nudge", () => runSuite("fb39-warm-auth-concurrency"));
test("hub-rig(fb44-auth-failover): multi-hop revoked failover, all-dead stops once, force recheck on 2nd refusal, login skip", () => runSuite("fb44-auth-failover"));
test("hub-rig(fb68-account-restricted): Verification Portal restriction fails over immediately and persists across restart", () => runSuite("fb68-account-restricted"));
test("hub-rig(api-key-priority): 402 15s->30s->failover + 15m cooldown recovery and overage notice ordering/dedup across restart", () => runSuite("api-key-priority"));
test("hub-rig(multi-account): subset rotation/non-leakage, Settings pin/unpin, cross-runtime pre-turn failover", () => runSuite("multi-account"));
test("hub-rig(circuit-breaker): 5xx turns open an account's circuit, one probe tries it, a policy spills over on circuit_open", () => runSuite("circuit-breaker"));
test("hub-rig(pool-repick): auth failover from quota-unavailable to healthy, pinned stays on failed", () => runSuite("pool-repick"));
test("hub-rig(new-account-cap): maxConcurrentSessions cap spills 2nd session to backup and reuses freed slot", () => runSuite("new-account-cap"));
test("hub-rig(fb44-accounts-revoked): transient 429 keeps ok for retry, force=true revokes, recovery restores", () => runSuite("fb44-accounts-revoked"));
test("hub-rig(multi-workspace-agents): W1/W2 chat_list/chat_read isolation and withheld profile enforcement", () => runSuite("multi-workspace-agents"));
test("hub-rig(context): context cap bounds validation and live Command::Compact turn execution", () => runSuite("context"));
test("hub-rig(runner-takeup-responsive): unreadable run/runners file fails closed without wedging delivery", () => runSuite("runner-takeup-responsive"));
test("hub-rig(agent-start-errors-restart): cut-off undeclared vs declared turns settle cleanly on restart without auto-spawn", () => runSuite("agent-start-errors-restart"));
test("hub-rig(waiting-handover): waiting timer survives restart and fires at exact virtual deadline", () => runSuite("waiting-handover"));
test("hub-rig(agents-door): MCP Bearer auth 401/200, JobNotify token rejection, tools/list declaration", () => runSuite("agents-door"));
test("hub-rig(upload-waits): message with attachment persists and delivers cleanly through live actor", () => runSuite("upload-waits"));
test("hub-rig(store-wave2): forward schema columns, automated turn attribution, card projection via thread_entries", () => runSuite("store-wave2"));
test("hub-rig(fb98-borrowed-recovery): unavailable borrowed profile skipped until host recovery restores selection", () => runSuite("fb98-borrowed-recovery"));
test("hub-rig(replica-handoff-e2e): live HandoffOpen creates SQLite chat, wakes agent turn, reuses idempotent key, and refuses unavailable runtime", () => runSuite("replica-handoff-e2e"));
test("hub-rig(peer-handover-nonblocking): slow stale-link session.message forward does not block move.open or concurrent text+attachment forwarding", () => runSuite("peer-handover-nonblocking"));
test("hub-rig(slack-stop-wave4): startup queued stop, steered turn stop, clock-ahead Slack ts, and slack_stops dedup", () => runSuite("slack-stop-wave4"));
test("hub-rig(slack-routes-wave4): PUT/DELETE /connects validation and live app_mention -> hub turn delivery", () => runSuite("slack-routes-wave4"));
test("hub-rig(replica-handoff-wave4): live HandoffOpen creates SQLite chat, enforces idempotency key, continues turns, refuses unknown runtime", () => runSuite("replica-handoff-wave4"));
test("hub-rig(xshare-live-actor-wave4): real XshareHandle -> run_xwork -> letter_from_peer wakes live actor.pion::run and revokes cleanly", () => runSuite("xshare-live-actor-wave4"));
test("hub-rig(relay-conversation-wave4): multi-agent Slack thread chat_leave excludes departed agent on follow-up mention", () => runSuite("relay-conversation-wave4"));
test("hub-rig(hub-tools-live-wave4): live MCP chat_post text card + withdraw, session_send waking receiver actor, chat_list & chat_history", () => runSuite("hub-tools-live-wave4"));
test("hub-rig(hub-routes-live-wave4): live Settings, GetSessionDetail, GetOverview, SessionFile read/traversal guard, Entries", () => runSuite("hub-routes-live-wave4"));
test("hub-rig(wave5-chat-history-pending-card): component ReadIndexBuilder concurrent historyPendingCard handover prep sharing when one cancels", () => runSuite("wave5-chat-history-pending-card"));
test("hub-rig(wave5-chat-history-reader): component ReadIndexBuilder concurrent chatHistoryMessages handover prep sharing when one cancels", () => runSuite("wave5-chat-history-reader"));
test("hub-rig(wave5-chat-list-reader-worker): component ReadIndexBuilder recentChatList handover wait, abandoned cancel, shared prep, and retry", () => runSuite("wave5-chat-list-reader-worker"));
test("hub-rig(wave5-conversation-extra-cc): two-agent conversation cc posts once to picked Slack thread only", () => runSuite("wave5-conversation-extra-cc"));
test("hub-rig(wave5-handover-recovery-launcher): launcher handover / handover.json auto-resume + pending merge vs crash manual resume and plan-error fallback", () => runSuite("wave5-handover-recovery-launcher"));
test("hub-rig(updates-routes-live-wave5): full member HTTP router dispatch through member_routes -> updates_answer -> UpdatesDoor", () => runSuite("updates-routes-live-wave5"));
test("hub-rig(accounts-console-live-wave5): live HTTP OpenCode Console renewal, config-failure recovery, and write-race guard", () => runSuite("accounts-console-live-wave5"));
test("hub-rig(accounts-kimi-live-wave5): live HTTP Kimi OAuth token refresh, check_quota_full /usages, and revoked invalid_grant", () => runSuite("accounts-kimi-live-wave5"));
test("hub-rig(slack-subscription-live-wave5): live slack_call_working not_authorized -> upgrade_slack_connect_manifest -> retry ok", () => runSuite("slack-subscription-live-wave5"));
test("hub-rig(context-compaction): idle/busy/waiting cap lowering, failed compact frame, live codex compaction, and chat_post login card guard", () => runSuite("context-compaction"));
test("hub-rig(legacy-store-live-retry): live ReadIndexBuilder concurrent cancel, SQLITE_BUSY retry, and startup decision_time auto-registration", () => runSuite("legacy-store-live-retry"));
test("hub-rig(messages-page-legacy-live): live concurrent latestMessages handover/cancel across legacy edits, letters, and said", () => runSuite("messages-page-legacy-live"));
test("hub-rig(notice-bounded-live): live concurrent turnNotices multi-chat batch and legacy-edits handover/cancel isolation", () => runSuite("notice-bounded-live"));
test("hub-rig(wave6-memory-builder): live MemoryProgram missing-binary retry, subprocess spawn, IDLE_MS eviction, and restart", () => runSuite("wave6-memory-builder"));
test("hub-rig(wave7-cold-hub-policy): ArchiveCadence oversize skip, rebuildable cleanup below threshold, and onlyIfUnarchived race", () => runSuite("wave7-cold-hub-policy"));
test("hub-rig(wave7-cold-archive-cancel): mid-flight pack_workspace cancel cleans staging temp, unlocks worktrees, and preserves originals", () => runSuite("wave7-cold-archive-cancel"));
test("hub-rig(wave6-card-posts-live): live multi-threaded ReadIndexBuilder batches chats and chatMarks without manual stepping", () => runSuite("wave6-card-posts-live"));
test("hub-rig(wave6-reclaim-rebuildable-orphans): archive pack retry/cursor advance, orphan room + worktree prune, and >64 full orphan transcript reclaim", () => runSuite("wave6-reclaim-rebuildable-orphans"));
test("hub-rig(wave6-reclaim-storage): exact worktree removal preserving sibling, locked worktree preservation, outside-data preservation, and OS flock contention", () => runSuite("wave6-reclaim-storage"));
test("hub-rig(wave6-repo-branch-cleanup): stale >14d unpushed branch bundling, process-only cleanup, and relieve_repos_now eviction vs counterexamples", () => runSuite("wave6-repo-branch-cleanup"));
test("hub-rig(wave6-resources-watch-follower): live ProcessWatchHandle::follow receives samples and stops on unfollow", () => runSuite("wave6-resources-watch-follower"));
test("hub-rig(wave6-review-pending-card-reader): live WaitPool ReviewDecisionsGather attaches separate reader and sends edited pendingCard to Jev", () => runSuite("wave6-review-pending-card-reader"));
test("hub-rig(wave6-clone-excl-race): 8-way concurrent OS-thread clone_file excl=true race yields 1 winner, 7 EEXIST, 0 .clone-* leftovers", () => runSuite("wave6-clone-excl-race"));
test("hub-rig(wave6-context-lower-cap): lowering context cap on idle and running over-cap sessions triggers compaction and preserves context_before", () => runSuite("wave6-context-lower-cap"));
test("hub-rig(wave6-agent-start-errors-steer): launch failure persists failed turn & notice and follow-up steers into active turn", () => runSuite("wave6-agent-start-errors-steer"));
test("hub-rig(wave7-stats-reads-live): live run_comma_indexes serves CommaIndexAsk::Read for outflowChats & outflowUsage with workspace isolation", () => runSuite("wave7-stats-reads-live"));
test("hub-rig(wave7-waiting-progress-midturn): live actor.pion::run mid-turn waiting steer, re-declare, and all_done cancel", () => runSuite("wave7-waiting-progress-midturn"));
test("hub-rig(wave7-wal-upkeep-patrol): live UpkeepHandle::start + start_forewarn_patrol truncates stillfail.db-wal via wal_checkpoint_hard", () => runSuite("wave7-wal-upkeep-patrol"));
test("hub-rig(wave7-archive-marks-async): live ReadIndexBuilder worker auto-retries SQLITE_BUSY and completes KEY_ARCHIVE_MARKS", () => runSuite("wave7-archive-marks-async"));
test("hub-rig(wave7-recent-chat-worker): live ReadIndexBuilder worker defers RecentChat under handover & write lock then completes", () => runSuite("wave7-recent-chat-worker"));
test("hub-rig(wave7-turn-counts-worker): live ReadIndexBuilder worker defers TurnCounts under handover & write lock then counts", () => runSuite("wave7-turn-counts-worker"));
test("hub-rig(wave7-default-visibility-live): live actor + mock Jev HTTP server unholds auto+tiers and async-hides/surfaces auto-without-tiers", () => runSuite("wave7-default-visibility-live"));
test("hub-rig(wave7-adb-ask-latest-bounded): live MCP device_use handover LatestThread prep, concurrent dedupe, archived guard, single-chat fast path, and failed prep", () => runSuite("wave7-adb-ask-latest-bounded"));
test("hub-rig(wave8-agent-env-tls-tunnel): end-to-end config.json -> profile_http_request TLS tunnel POST 201 + header/body and GET 204", () => runSuite("wave8-agent-env-tls-tunnel"));
test("hub-rig(wave8-context-parity): distinct compact runner spawn, compactions==2 & clear reset, running clear 409, mid-compaction queuing, afresh=false/null/0-threshold, and watch-wait auto-afresh", () => runSuite("wave8-context-parity"));
test("hub-rig(wave8-colab-actor-waitpool): live host_sessions actor loop wakes WaitPool to exchange OAuth code and persist Colab profile", () => runSuite("wave8-colab-actor-waitpool"));
test("hub-rig(wave8-codex-model-failover): live actor loop model_unsupported failover, per-model isolation, stale check preservation, and converged check negative-cache clearing", () => runSuite("wave8-codex-model-failover"));
test("hub-rig(wave8-system-cards-live): live 5-kind system cards expiry through DevicesService/PasswordsService/VaultDoor + LOST_SAVE startup expiry", () => runSuite("wave8-system-cards-live"));
test("hub-rig(wave8-handover-late-carried): live Request::Serving preserves <24h saves while expecting carried then late carried + RecheckSystemCards settles LOST_SAVE", () => runSuite("wave8-handover-late-carried"));
test("hub-rig(wave8-chat-handover-cards): live Request::Moved settles stranded cards before waking chat while preserving kept cards and other chats", () => runSuite("wave8-chat-handover-cards"));
test("hub-rig(wave8-vault-finish-handover): live VaultDoor::carry_handover + finish_handover seals carried saves in bounded order", () => runSuite("wave8-vault-finish-handover"));
test("hub-rig(wave8-reclaim-rebuildable-orphans): clean_idle cap/memo/cancel, sessions_live index, 24h orphan cadence, and relieve_low_disk_full 30m cooldown/isolation", () => runSuite("wave8-reclaim-rebuildable-orphans"));
test("hub-rig(wave8-repo-branch-cleanup): bundle failure rollback, 31d/29d expiry, D120 partial clone gc, relieve_repos pre-reclaim bundling & nested namespace cleanup", () => runSuite("wave8-repo-branch-cleanup"));
test("hub-rig(name-untitled-live): a chat nobody named asks its agent once to name it by a title turn; one its agent named is not asked; titles kept and read", () => runSuite("name-untitled-live"));
test("hub-rig(card-chosen-live): a card chosen in the app ends the turn that asked on it final, its need the choice in words, and reads the chat as far as the card", () => runSuite("card-chosen-live"));
test("hub-rig(name-untitled-off): askToName false asks nothing", () => runSuite("name-untitled-off"));
test("hub-rig(name-untitled-waiting): a turn ending waiting keeps its wait and is not asked to name its chat; the turn after it ends done is", () => runSuite("name-untitled-waiting"));
test("hub-rig(hub-e2e-live): Claude MCP chat_post all_done no-nudge and 4 concurrent Codex sessions turn+nudge zero loss", () => runSuite("hub-e2e-live"));
test("hub-rig(hub-tools-cards-live): pending-card auto need_help, bare need_human refusal, held-back unread post, close card_choice, live HTTP/Command::Message 409 card-post, reads+read event, and relay routes", () => runSuite("hub-tools-cards-live"));
test("hub-rig(hub-routes-gitpeek-live): POST /sessions/:key/evict, WorkspaceBack delivery, and stale/bare git repo session peek & open", () => runSuite("hub-routes-gitpeek-live"));
test("hub-rig(hub-routes-infer-exdev-timeline-live): live HTTP POST /threads/:id/regenerate-title, real EXDEV take_upload fallback, GET /sessions/:key transcriptLength & usage, and /timeline after/before/from/to/brief", () => runSuite("hub-routes-infer-exdev-timeline-live"));
test("hub-rig(hub-tools-cards-notice-auth-live): close-action card_choice with station notice & unsteerable wait, and vault/adb/signin authorization cards surviving person messages", () => runSuite("hub-tools-cards-notice-auth-live"));
test("hub-rig(hub-tools-unheard-live): toolsUnheard 0ms -> 5s backoff -> give_up, cancel on new msg / stop, and handover toolsRestarts+toolsRetryMs", () => runSuite("hub-tools-unheard-live"));
test("hub-rig(hub-single-session-connects-live): single-session Slack & Feishu routing, requireMention=false, and bind_single to fresh & cross-connect sessions", () => runSuite("hub-single-session-connects-live"));
test("hub-rig(hub-workspace-leave-rejoin-live): mid-turn WorkspaceLeft suspend (aborted/cut_off, running=1, 0 notices) and WorkspaceBack auto-resume", () => runSuite("hub-workspace-leave-rejoin-live"));
test("hub-rig(hub-warm-evict-real-proc-live): real stillfail-runner OS child process termination on LRU cap, grace expiry, and running-turn protection", () => runSuite("hub-warm-evict-real-proc-live"));
test("hub-rig(hub-e2e-dsh-handover-crash-live): real host_sessions::run + stillfail-runner DSH handover & crash (no handover.json) adoption + steer-to-end", () => runSuite("hub-e2e-dsh-handover-crash-live"));
test("hub-rig(model-server-live-e2e): real host_sessions::run + stillfail-runner + fake llama-server start, /health 200, /v1/models, handover detach & take_up re-attach", () => runSuite("model-server-live-e2e"));
test("hub-rig(updates-cancel-and-registry-live): live http_request_cancel loopback probe, mid-flight cancel, blocked UpdatesDoor waiter wakeup, and unsubscribe", () => runSuite("updates-cancel-and-registry-live"));
test("hub-rig(worktree-cow-reclaim): relieve_repos_now reclaims idle shared clone containing .git/cow with zero worktrees", () => runSuite("worktree-cow-reclaim"));
test("hub-rig(dst-chain): long random chains over the real actor (turns, steers, held posts, cards, led chats, letters, failover, archive, restarts) hold delivery, state and read invariants; shrunk regressions replay", () => runSuite("dst-chain"));
