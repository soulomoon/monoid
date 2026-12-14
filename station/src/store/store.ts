import { modelSpeed, type ModelSpeed } from "../../../shared/model-speed.ts";
import { PROGRESS_DEFAULT, type ProgressChoice, progressOf } from "../../../shared/progress-prefs.ts";
import { latest as latestNote } from "../agents/migrations.ts";
// All durable station state, in one SQLite file (the Rust station's store.rs ported: the same file, schema, SQL and rules, so
// the Rust station and this one open each other's data). One read-write connection, used synchronously; every method is
// the Rust `Store` method of the same name in camelCase, with its parameters in the same order.
//
// A thread is a log of entries that are appended and never changed: an edit is an entry of its own, which readers merge
// into the message it changes.
//
// What changed is told to subscribers once the method's writes are done (Store::with): the same StoreChange values at
// the same points as the Rust, in the same order.
import type { Clock } from "effect";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import { liveClock, wall } from "../ops/fibers.ts";
import { log } from "../ops/log.ts";
import { type Lang, stationLang, tr } from "../ops/i18n.ts";
import { asNotice, CodedRefusal, code, type NoticeCode, validCode } from "../ops/notice-code.ts";
import { readArchive, threadFile } from "./archive.ts";
import { matchCloseCardOption } from "./card-choice.ts";
import {
  type Attachment, type AutoTitle, type ChatShare, type EntryRow, type JobNotice, type JobRow, type Json, type Membership,
  type MessageRow, type NewMessage, type NewSession, type Opened, type PendingMessage, type Handed, type HandedChat, type Letter, type AuthorKind, type ProcessRow, type ProfileStatus,
  type SessionBusy, type SessionRow, type SessionStats, type SessionThread, type StoreChange, type ThreadRow, type ThreadSummary,
  type CardChoice, type TurnFor, AUTOMATED_PERSON, AUTOMATED_TURN_KINDS, type TurnRow, type TurnSummary, type WidgetModel, type InWorkspace, type ProjectProposal, AUTO, XSHARE_IDLE_MS, I64_MAX, MANUAL, STATION_AUTHOR, STILLFAIL_SURFACE, ownName, attachment, handedWs,
  byBytes, cardOf, entryColumns, jsonList, letterEntry, letterMessage, mergeEntries, mergeProposalOutcome, normalizeProject, normalizeTags, optionsCard, parseThreadTags, parsed, proposalOf, stored, takeChars, toEntry, toJob, toMembership,
  LAST_MESSAGE, LEGACY_LAST_MESSAGE, LEGACY_MESSAGES_BEFORE, MESSAGES_BEFORE, MESSAGE_PAGE_ENTRIES, isLetter, liveShare, shareLive, toChatShare, toMessage, toOpened, toSession, toSessionThread, toThread, toTurnSummary, JOBS_RUNNING, JOBS_UP, JOB_AT_PORT, LAST_JOBS_OF, LIVE_ON_PROFILE, LIVE_PROFILE_OF_SESSION, LIVE_WITNESSES_ON_PROFILES, SESSION_JOBS, SESSION_JOBS_DEFAULT_LIMIT, SESSION_JOBS_MAX_LIMIT, SESSION_JOBS_PAGE, ALL_JOBS_PAGE, CARD_BEFORE, OPTIONS_BEFORE, SESSION_OF_RUNTIME, PEOPLE_AT, LED_CHILDREN,
} from "./rows.ts";
import { SCHEMA, SCHEMA_VERSION, safeUploadName, addArchiveColumns, addConvColumn, addProjectColumns, addDeferredFileColumns, addEditIndex, repairMergedEditLookup, addRuntimeSessionRuntime, hasRuntimeOrderIndex, addCardOutcomes, addListState, addLetters, addPendingCards, addPendingSystemCards, addSessionTurns, addSessionWork, addTellIndexes, addThreadIndexes, addUsageCompactions, addAutoTitleColumns, addThreadLinksColumn, addDefaultHidden, addProgressLastPost, addClientColumn, addLetterColumn, addQueueColumns, addSizeColumn, addSmallJobColumn, addJobRanAtColumn, addUsageColumns, addUsageTotals, addWaitWatchColumn, addWatchColumn, addWorkspaceColumns, addOpenerTitle, addLedColumn, addLeftColumn, addShareThreadColumn, renameOwnChats } from "./schema.ts";
import { collectAttachmentPaths, type UploadTransfer } from "./attachment-paths.ts";
import { type CloudReplay, type DeleteRoutes, type CloudConversation, type CloudDeleteItem, type CloudEvictPlan, type CloudReceipt, type CloudRow, addCloudArchive, clearRetireOldGens, cloudArchivesForTarget, cloudConversation, cloudDeletePending, cloudDeleteUnverified, cloudDeleteQueueDone, cloudDeleteQueueEnqueueOne, cloudDeleteQueueFail, cloudDeleteQueueList, cloudDeleteQueueSetCandidates, cloudEvictInTx, cloudEvictedSession, cloudEvictedThreads, cloudObjectHeld, cloudObjectPut, cloudReceipts, cloudRestoreInTx, enqueueCloudDeletesOnDeleteInTx, markRetireOldGensInTx, putCloudReceipt, retireOldGensNeeded, transcriptReferencedOutside } from "./cloud-archive.ts";
import { OWNED_WS_SQL, activeConversationMembers, birthExternalThreadOf, birthThreadsOf, conversationOf, membersOf, reanchorOnDeleteInTx, repairConversations, settleConversationInTx } from "./conversations.ts";
import { installUsageCompactions, usageCompactionsReady } from "./usage-compactions.ts";
import { recordSessionCompaction } from "./usage-compact.ts";
import { installPeopleSinceIndex } from "./legacy-people-since.ts";
import { ARCHIVE_POLICY, LEGACY_ARCHIVE_POLICY, hasLegacyArchivePolicy, installArchivePolicyIndex } from "./archive-policy-index.ts";
import { hasLegacyDecisionTime, installDecisionTimeIndex } from "./legacy-decision-time.ts";
import { hasDecisionSessionRepair, hasLegacyDecisionSession, hasSharedDecisionSession, installDecisionSessionIndex,
  DecisionSessionsUnavailable, LEGACY_LAST_DECISION_SHARED, LEGACY_LAST_DECISION_SEPARATE, LEGACY_LAST_DECISION_REPAIR } from "./legacy-decision-session.ts";
import { findRuntimeSource, type RuntimeSource } from "./runtime-source.ts";
import * as usage from "./usage.ts";
import { timed } from "./timed.ts";
import { ChatWrites } from "./chat-writes.ts";
import * as handover from "./handover.ts";
import { installIncrementalUsageTotals, usageTotalsComplete } from "./usage-totals-source.ts";
import { type CacheBucket, inSnapshot, readCacheBuckets, HOUR_MS, hourWindows, installProfileHours, PACE_HOURS, QUOTA_HOURS_FOR_PROFILE_READ, QUOTA_HOURS_READ, quotaHourOf, sortQuotaHoursIfNeeded, SPEED_QUARTER_HOURS, SPEED_QUARTERS_READ, speedQuarterOf, SPEND_HOURS_READ, spendHourOf, type QuotaHour, type SpeedQuarter, type SpendHour } from "./profile-hours.ts";
import { installUsageSpan } from "./usage-span.ts";
import { installUsageChatStats } from "./usage-chat-stats.ts";
import { installUsage15m, installUsage15mGen, moveUsage15m } from "./usage-15m.ts";
import { installUsageCache, moveUsageCache } from "./usage-cache.ts";
import { compactRecentlyCompacted, hasCompactUsage, savedCompactContext } from "./usage-compact.ts";
import { DELETE_EXPIRED_REMOTE_RUNS, installRemoteRuns } from "./remote-runs.ts";
import { HAS_ACTIVE_WATCH, HAS_SESSION_ACTIVE_WATCH, HAS_ACTIVE_WATCH_BEFORE_UPGRADE, HAS_SESSION_ACTIVE_WATCH_BEFORE_UPGRADE, installActiveWatches } from "./watch-jobs.ts";
import { AWAKE_JOBS, REMOTE_QUEUE_JOBS, RUNNING_LIMIT, RUNNING_JOB_SESSIONS, RUNNING_WAIT_JOBS, UP_JOBS_OF_SESSION, AWAKE_JOBS_BEFORE_UPGRADE, REMOTE_QUEUE_BEFORE_UPGRADE, RUNNING_LIMIT_BEFORE_UPGRADE, RUNNING_JOB_SESSIONS_BEFORE_UPGRADE, RUNNING_WAIT_JOBS_BEFORE_UPGRADE, UP_JOBS_BEFORE_UPGRADE, installOtherActiveJobs, installRemoteQueueIndex } from "./active-jobs.ts";
import { activeRemoteJobsAvailable, REMOTE_QUEUE_PREPARED } from "./active-jobs-upgrade.ts";
import { installJobEnds, type JobEnd, jobEndsReady, JOBS_ENDS, JOBS_ENDS_BEFORE_BACKFILL, readJobsEnds } from "./job-ends.ts";
import { installJobEndedTime, retireJobEndedTime } from "./job-ended-time.ts";
import { installJobWorkloadEnded, jobWorkloadEndedReady } from "./job-workload-ended.ts";
import { pruneExpiredJobs } from "./job-ttl-prune.ts";
import { installTurnWorkloadEnded } from "./turn-workload-ended.ts";
import { installUsageFilesSession } from "./usage-files-session.ts";
import { agentWriters, installAgentWriters } from "./agent-writers.ts";
import { installAttachmentChanges } from "./attachment-changes.ts";
import { installWorkspaceActivity, workspaceActivityReady, WORKSPACE_ACTIVITY } from "./workspace-activity.ts";
import { installRecoverWaits, recoverWaitsReady, RECOVER_AWAKE_WAITS, RECOVER_WAITS } from "./recover-waits.ts";
import { AWAKE_WAIT_STATUS, awakeWaitsReady, exactAwakeTime } from "./awake-waits.ts";
import { installSessionListIndex } from "./session-list-index.ts";
import { installSessionBindingsIndex, SESSION_BINDINGS_DELETE, SESSION_BINDINGS_EXISTS, sessionBindingsReady } from "./session-bindings-index.ts";
import { ARCHIVE_KEEP_EXISTS, ARCHIVE_PIN_EXISTS, archiveMarksReady, installArchiveMarkIndex } from "./archive-mark-index.ts";
import { installSessionUpJobs, SESSION_UP_JOB, SESSION_UP_JOBS, sessionUpJobsReady } from "./session-up-jobs.ts";
import { installWorkspaceUpJobs } from "./workspace-up-jobs.ts";
import { installJobNameFirst } from "./job-name-first.ts";
import { installSessionCounts, sessionCountsReady, SESSION_COUNT_TOTAL, SESSION_COUNT_CONNECT,
  SESSION_COUNTS, SESSION_COUNTS_VISIBLE, SESSION_COUNTS_HOME } from "./session-counts.ts";
import { installPostBlocks, PostBlocksUnavailable, POST_BLOCK_SIZE, type PostPosition } from "./post-blocks.ts";
import { checkWidgetSources, installWidgetSources, widgetSourceBeforeAddNeedsRepair, WIDGET_SOURCE, WIDGET_SOURCE_MISSING, WIDGET_SOURCE_ORIGINAL,
  WIDGET_SOURCE_UNUSUAL, WidgetSourcesUnavailable } from "./widget-sources.ts";
import { indexedCcThreads } from "./cc-thread-index.ts";
import { indexedSessionChat, installCcAndSessionChatIndexes, SESSION_CHAT_SMALL, SESSION_CHAT_VERSION, SessionChatUnavailable } from "./session-chat-index.ts";
import { installLatestThreadIndex, LATEST_THREAD_ATTEMPT, LATEST_THREADS_INDEXED, LATEST_THREAD_VERSION } from "./latest-thread-index.ts";
import { cardPostsReady, installCardPosts } from "./card-post-index.ts";
import { ANSWER_AFTER, ANSWER_AT, ANSWER_BETWEEN, ASKED_DURING_NO_PROPOSAL, ASKED_LATEST, ASKED_LATEST_NO_PROPOSAL, CARDED_OR_PROPOSAL_AT, CONVERSATION_CARD_BEFORE, CONVERSATION_CARD_LATEST, SYSTEM_CARD_AT, SYSTEM_CARD_KEPT, SYSTEM_CARD_WAITING, systemCardSql } from "./card-kinds.ts";
import { installClosedCardsIndex } from "./legacy-closed-cards.ts";
import { installSaidState, SAID_BATCH_SIZE, SAID_LATEST, SAID_SCAN, SAID_STATE, saidBoundary } from "./said-state.ts";
import { archiveLastRead, installArchiveLast } from "./archive-last.ts";
import { hasLegacySaid, legacySaidReadBoundary, legacySaidReadHead, legacySaidThreadNeedsDrain, LEGACY_SAID_SCAN, LEGACY_UNREAD } from "./legacy-said-build.ts";
import { hasLegacyAgent, LEGACY_ASKED_DURING } from "./legacy-agent-build.ts";
import { hasLegacyLoginCards, LEGACY_LOGIN_CARDS, LEGACY_LOGIN_CARDS_FALLBACK, LEGACY_LOGIN_CARDS_NATIVE } from "./legacy-login-cards.ts";
import { legacyEditLatest, legacyMergedEditMode, legacyMergedNeedsRepair, legacyMergedReadReady } from "./legacy-edits-build.ts";
import { boundedCardEdit, boundedEditKey, LAST_MESSAGE_WITH_EDIT } from "./legacy-edits-read.ts";
import { ensureRestateGuard, restateGuardSchema } from "./restate-guard.ts";
import { ensureCardScanGuard } from "./card-scan-guard.ts";
import { completeCardOutcome, saveWithCardOutcome, type CardEditScan, type CardOutcome } from "./card-outbox.ts";
import { type ChatListFilter, type RecentChatList, recentChatIds, searchChats } from "./chat-list.ts";
import { dueChatShareRows, lapsedChatShareWorkspaces, liveChatShareRows } from "./chat-share-index.ts";

export { safeUploadName };

/// Stored metadata for an unfetched platform file in `deferred_files`.
export type DeferredFileRow = {
  id: string;
  name: string;
  size: number;
  url: string | null;
  thumbUrl?: string | null;
  width?: number | null;
  height?: number | null;
  uploadName?: string;
};

/// Stable identifier for a deferred platform file: its platform id when non-empty, else a deterministic SHA-256 prefix
/// derived from `(url, name, size)` so empty-id attachments are never silently dropped.
export function deferredFileId(file: { id: string; name: string; size: number; url: string | null }): string {
  if (file.id !== "") return file.id;
  return createHash("sha256").update(`${file.url ?? ""}\0${file.name}\0${file.size}`).digest("hex").slice(0, 16);
}

function toDeferredFileRow(r: Record<string, unknown>, prefix = ""): DeferredFileRow {
  const k = (name: string) => `${prefix}${name}`;
  const id = String(r[k("file_id")]);
  const name = String(r[k("name")]);
  const thumbUrl = r[k("thumb_url")];
  const width = r[k("width")];
  const height = r[k("height")];
  const uploadName = r[k("upload_name")];
  return {
    id,
    name,
    size: Number(r[k("size")]),
    url: r[k("url")] === null || r[k("url")] === undefined ? null : String(r[k("url")]),
    ...(typeof thumbUrl === "string" && thumbUrl !== "" ? { thumbUrl } : {}),
    ...(typeof width === "number" && width > 0 ? { width } : {}),
    ...(typeof height === "number" && height > 0 ? { height } : {}),
    uploadName: typeof uploadName === "string" && uploadName !== "" ? uploadName : safeUploadName(id, name),
  };
}

/// One transcript's part for `recordUsageAll`: as `recordUsage` takes it.
export type UsageWrite = { path: string; file: usage.UsageFile; runtime: string; calls: [usage.UsageCall, usage.UsageFor][]; options?: usage.UsageWriteOptions };

// What the station's own periodic work asks, each by an index (schema.ts): their plans are tested to scan no table
// (and rows.ts JOBS_RUNNING and SESSION_JOBS, the readers' too).
export { JOBS_RUNNING, SESSION_JOBS };
export { JOBS_ENDS, JOBS_ENDS_BEFORE_BACKFILL };
export const LIVE_SESSIONS = "SELECT * FROM sessions WHERE archived_at IS NULL ORDER BY last_active_at DESC";
export { SESSION_COUNTS, SESSION_COUNTS_VISIBLE, SESSION_COUNTS_HOME };
export const ANY_RUNNING = "SELECT 1 AS r FROM sessions WHERE running = 1 LIMIT 1";
export const RUNNING_SESSIONS = "SELECT * FROM sessions WHERE running = 1";
export type InUseSessionPath = { key: string; workspace: string; cwd: string | null };
/// Lightweight projection of in-use sessions (unarchived or running) for cold-room conflict checks.
export const IN_USE_SESSION_PATHS =
  "SELECT key, workspace, cwd FROM sessions INDEXED BY sessions_live WHERE archived_at IS NULL " +
  "UNION SELECT key, workspace, cwd FROM sessions INDEXED BY sessions_running WHERE running = 1";
/// The sessions whose latest turn ended asking for a person (Store.waitingForPeople): each session not archived
/// (sessions_live), its latest turn (turns_by_session, by rowid so the index covers it), kept when that turn ended since
/// ?1 asking for one, and only then asked whether anything is undelivered (deliveries_pending). It costs as many sessions
/// as are open, not every turn that asked: a session that asked again and again left many such turns, and reading them
/// by turns_waiting took 1,894 rows for 50 sessions on a station (16 times slower). deliveries_pending and not
/// deliveries_session: that read every row the session was ever delivered, up to 6 s on the main thread of a busy station.
export const WAITING_FOR_PEOPLE = `SELECT s.key AS key, s.title, t.need, t.ended_at FROM sessions s INDEXED BY sessions_live
  JOIN turns t ON t.rowid = (SELECT u.rowid FROM turns u INDEXED BY turns_by_session WHERE u.session_key = s.key ORDER BY u.started_at DESC, u.rowid DESC LIMIT 1)
  WHERE s.archived_at IS NULL AND t.ended_at >= ?1 AND t.declared IN ('block', 'need_help', 'need_human', 'need_decision')
    AND NOT EXISTS (SELECT 1 FROM deliveries d INDEXED BY deliveries_pending WHERE d.session = s.key AND d.delivered_at IS NULL)
  ORDER BY t.ended_at DESC LIMIT ?2`;
/// Single-session O(1) primary-key check matching `WAITING_FOR_PEOPLE` (api/status.ts `WaitingTracker`): avoids
/// rescanning every unarchived session on the main thread after each debounced session event.
export const WAITING_FOR_PERSON_OF = `SELECT s.key AS key, s.title, t.need, t.ended_at FROM sessions s
  JOIN turns t ON t.rowid = (SELECT u.rowid FROM turns u INDEXED BY turns_by_session WHERE u.session_key = s.key ORDER BY u.started_at DESC, u.rowid DESC LIMIT 1)
  WHERE s.key = ?1 AND s.archived_at IS NULL AND t.ended_at >= ?2 AND t.declared IN ('block', 'need_help', 'need_human', 'need_decision')
    AND NOT EXISTS (SELECT 1 FROM deliveries d INDEXED BY deliveries_pending WHERE d.session = s.key AND d.delivered_at IS NULL)
  LIMIT 1`;
/// An import can have just its id. An interrupted first open records that id without a profile.
/// Local prewarms record a profile, and a later unknown id cannot inherit an earlier transcript.
export const HAS_RUN_IN_CONTEXT = `SELECT 1 FROM sessions s
  LEFT JOIN runtime_sessions r ON r.session_key = s.key AND r.id = ?2
  WHERE s.key = ?1 AND s.runtime_session_id = ?2 AND s.runtime = ?3 AND s.profile = ?4
    AND (r.runtime IS NULL OR r.runtime = ?3) AND (r.profile IS NULL OR r.profile = ?4)
    AND (COALESCE(s.cwd, '') <> '' OR r.id IS NULL
      OR (r.profile IS NULL AND NOT EXISTS (
        SELECT 1 FROM runtime_sessions prior WHERE prior.session_key = s.key AND prior.id <> r.id
      ))
      OR EXISTS (
        SELECT 1 FROM turns t INDEXED BY turns_by_end
        WHERE t.session_key = s.key AND t.ended_at >= COALESCE(r.at, 0) AND t.detail IS NOT 'other: session_cap'
          AND (t.profile = ?4 OR (t.profile IS NULL AND r.profile = ?4 AND t.outcome = 'completed'))
      )) LIMIT 1`;
/// The closest failure in a notice's time window, breaking ties in listTurns' order.
export const FAILED_TURN_NEAR = `SELECT * FROM turns INDEXED BY turns_by_end
  WHERE session_key = ?1 AND ended_at >= ?2 AND ended_at <= ?3 AND outcome = 'failed'
  ORDER BY ABS(ended_at - ?4), started_at, rowid LIMIT 1`;
export const PROCESS_BY_GROUP = "SELECT * FROM processes WHERE pgid = ?";
export const SESSION_THREAD_BY_ID = `SELECT t.*, ts.connect FROM thread_sessions ts JOIN threads t ON t.id = ts.thread
  WHERE ts.thread = ?1 AND ts.session = ?2`;
export const THREAD_INSERT_IF_ABSENT = `INSERT OR IGNORE INTO threads (surface, channel, thread_ts, title, created_by, created_at, home)
  SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 WHERE NOT EXISTS
    (SELECT 1 FROM threads WHERE surface = ?1 AND channel = ?2 AND thread_ts = ?3)`;
export const MEMBER_JOIN_IF_NEEDED = `INSERT INTO thread_sessions (thread, session, connect, joined_at)
  SELECT ?1, ?2, ?3, ?4 WHERE NOT EXISTS
    (SELECT 1 FROM thread_sessions WHERE thread = ?1 AND session = ?2 AND left_at IS NULL)
  ON CONFLICT (thread, session) DO UPDATE SET left_at = NULL WHERE thread_sessions.left_at IS NOT NULL`;
const ARCHIVE_RETURNING = "RETURNING key, conv, (SELECT json_group_array(parent) FROM opened_chats WHERE child_station = '' AND child = sessions.key AND parent_station = '' AND led = 1) AS leaders";
export const ARCHIVE_SESSION_SQL = `UPDATE sessions SET archived_at = ?1, archived_by = ?2
  WHERE key IN (
    SELECT ?3
    UNION
    SELECT key FROM sessions WHERE key = COALESCE((SELECT NULLIF(conv, '') FROM sessions WHERE key = ?3), ?3) AND ${OWNED_WS_SQL}
    UNION
    SELECT key FROM sessions INDEXED BY sessions_conv WHERE conv = COALESCE((SELECT NULLIF(conv, '') FROM sessions WHERE key = ?3), ?3) AND ${OWNED_WS_SQL}
  ) ${ARCHIVE_RETURNING}`;
export const UNARCHIVE_SESSION_SQL = `UPDATE sessions SET archived_at = NULL, archived_by = NULL, shown_at = COALESCE(?1, shown_at)
  WHERE key IN (
    SELECT ?2
    UNION
    SELECT key FROM sessions WHERE key = COALESCE((SELECT NULLIF(conv, '') FROM sessions WHERE key = ?2), ?2) AND ${OWNED_WS_SQL}
    UNION
    SELECT key FROM sessions INDEXED BY sessions_conv WHERE conv = COALESCE((SELECT NULLIF(conv, '') FROM sessions WHERE key = ?2), ?2) AND ${OWNED_WS_SQL}
  ) ${ARCHIVE_RETURNING}`;
// Each gives, of a delivery made, the conversational card the thread waited on as it was made: RETURNING is worked out
// before the AFTER triggers run (schema.ts pending_cards_delivered, which settles it), so a delivery tells what it
// settled with no statement more on the main thread (test/main-thread-waits.test.ts).
const WAITED_RETURNING = "RETURNING (SELECT n FROM pending_cards WHERE thread = ?1) AS waited";
export const DELIVERY_INSERT_IF_ABSENT = `INSERT OR IGNORE INTO deliveries (thread, n, session)
  SELECT ?1, ?2, ?3 WHERE NOT EXISTS
    (SELECT 1 FROM deliveries WHERE thread = ?1 AND n = ?2 AND session = ?3) ${WAITED_RETURNING}`;
// A Router write keeps its original targets across a retry. Check they still exist, belong to the chat and can hear it
// in the same statement as the insertion, so a concurrent deletion cannot recreate a delivery for a removed session.
export const DELIVERY_INSERT_IF_MEMBER = `INSERT OR IGNORE INTO deliveries (thread, n, session)
  SELECT ?1, ?2, ?3 WHERE EXISTS
    (SELECT 1 FROM thread_sessions ts JOIN sessions s ON s.key = ts.session
     WHERE ts.thread = ?1 AND ts.session = ?3 AND ts.left_at IS NULL AND (s.archived_by IS NULL OR s.archived_by <> ?4))
  AND EXISTS (SELECT 1 FROM entries WHERE thread = ?1 AND n = ?2 AND kind = 'message')
  AND NOT EXISTS (SELECT 1 FROM deliveries WHERE thread = ?1 AND n = ?2 AND session = ?3) ${WAITED_RETURNING}`;
// A Router may only deliver while the whole chat still belongs to the requesting workspace.
export const ROUTER_WORKSPACE_MISMATCH = `SELECT 1 FROM thread_sessions ts LEFT JOIN sessions s ON s.key = ts.session
  WHERE ts.thread = ?1 AND (s.key IS NULL OR COALESCE(s.ws, ?2) IS NOT ?3) LIMIT 1`;
/// How many of a session's threads `recentSessionThreads` gives.
export const RECENT_THREADS = 20;
/// A session's threads it joined last (the membership's own order, by its index).
export const RECENT_JOINED_THREADS = `SELECT t.*, ts.connect FROM thread_sessions ts INDEXED BY thread_sessions_session
  CROSS JOIN threads t ON t.id = ts.thread WHERE ts.session = ?1 ORDER BY ts.rowid DESC LIMIT ?2`;
/// A session's threads in sessionThreads' order, the first ?2 (where it has no more than that).
export const FEW_SESSION_THREADS = `SELECT t.*, ts.connect FROM thread_sessions ts JOIN threads t ON t.id = ts.thread
  WHERE ts.session = ?1 ORDER BY ts.joined_at DESC, ts.rowid DESC LIMIT ?2`;
export const SESSION_HOME_THREAD = `SELECT t.*, ts.connect FROM threads t INDEXED BY threads_home
  CROSS JOIN thread_sessions ts
  WHERE t.home = COALESCE((SELECT NULLIF(conv, '') FROM sessions WHERE key = ?1), ?1)
    AND ts.thread = t.id AND ts.session = ?1
  ORDER BY ts.joined_at DESC, ts.rowid DESC LIMIT 1`;
// Ordering still considers every thread, but it reads only its latest message's time; people and full summaries are
// needed only after the limit. Applying the connect filter outside the limit preserves the prior cross-connect order.
const RECENT_ORDER_READY = `SELECT (SELECT version FROM recent_chat_versions WHERE part = 'global') = 1
  AND (SELECT complete FROM recent_chat_meta WHERE id = 1) = 1 AND NOT EXISTS (SELECT 1 FROM recent_chat_dirty) AS ready`;
const RECENT_SAID_ORDER = `SELECT thread FROM recent_chat_rows INDEXED BY recent_chat_order
  WHERE at > 0 AND said_at > 0 ORDER BY at DESC, said_at DESC, created_at DESC, thread DESC LIMIT ?1`;
const RECENT_CONNECT_OF = `SELECT t.id, t.surface FROM json_each(?1) j CROSS JOIN threads t ON t.id = j.value
  WHERE EXISTS (SELECT 1 FROM thread_sessions m WHERE m.thread = t.id AND m.connect = ?2) ORDER BY j.key`;
const RECENT_CONNECT_FIRSTS = `SELECT j.value AS thread, (SELECT MIN(connect) FROM thread_sessions WHERE thread = j.value) AS c FROM json_each(?1) j`;
const RECENT_CONNECT_AUTHORS = `SELECT p.thread, p.author FROM json_each(?1) j CROSS JOIN thread_people p ON p.thread = j.value ORDER BY j.key, p.first_n`;

/// The people of a connect's recent threads (`RECENT_CONNECT_THREADS`) as its platform names them: a reader's
/// (connects/part.ts asks it as a connect connects), as it goes through the station's threads by when they were said.
export function recentConnectPeople(db: DatabaseSync, connect: string, limit: number): { thread: number; people: string[] }[] {
  if (limit === 0) return [];
  // Short-circuit before scanning `threads` if this connect has no associated threads at all.
  if (db.prepare("SELECT 1 FROM thread_sessions WHERE connect = ? LIMIT 1").get(connect) === undefined) return [];
  let rows: Json[] | null = null;
  if (Number.isInteger(limit) && limit >= 1 && limit <= 1_000_000) {
    try {
      const ready = (db.prepare(RECENT_ORDER_READY).get() as { ready?: number } | undefined)?.ready === 1;
      if (ready) {
        const said = db.prepare(RECENT_SAID_ORDER).all(limit) as { thread: number }[];
        if (said.length === limit) {
          rows = db.prepare(RECENT_CONNECT_OF).all(JSON.stringify(said.map((r) => r.thread)), connect) as Json[];
        }
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : "";
      if (!msg.includes("no such table")) throw error;
    }
  }
  rows ??= db.prepare(RECENT_CONNECT_THREADS).all(limit, connect) as Json[];
  if (rows.length === 0) return [];
  const idsJson = JSON.stringify(rows.map((r) => r.id));
  const firsts = new Map<number, string | null>();
  for (const r of db.prepare(RECENT_CONNECT_FIRSTS).all(idsJson) as { thread: number; c: string | null }[]) {
    firsts.set(r.thread, r.c);
  }
  const authorsByThread = new Map<number, string[]>();
  for (const r of db.prepare(RECENT_CONNECT_AUTHORS).all(idsJson) as { thread: number; author: string }[]) {
    let list = authorsByThread.get(r.thread);
    if (!list) { list = []; authorsByThread.set(r.thread, list); }
    list.push(r.author);
  }
  const prefix = `slack:${connect}:`;
  return rows.map((r) => {
    const authors = authorsByThread.get(r.id) ?? [];
    let people: string[];
    if (r.surface === STILLFAIL_SURFACE) {
      people = authors.flatMap((person) => person.startsWith(prefix) ? [person.slice(prefix.length)] : []);
    } else {
      const first = firsts.get(r.id) ?? null;
      people = first === connect ? authors : [];
    }
    return { thread: r.id, people };
  });
}

export const RECENT_CONNECT_THREADS = `WITH recent AS MATERIALIZED (
  SELECT t.id, t.surface, t.created_at, COALESCE(e.at, 0) AS said_at
  FROM threads t LEFT JOIN thread_state s ON s.thread = t.id
  LEFT JOIN entries e ON e.thread = t.id AND e.n = s.said_n AND e.kind = 'message'
  ORDER BY said_at DESC, t.created_at DESC, t.id DESC LIMIT ?1
) SELECT r.id, r.surface FROM recent r
  WHERE EXISTS (SELECT 1 FROM thread_sessions m WHERE m.thread = r.id AND m.connect = ?2)
  ORDER BY r.said_at DESC, r.created_at DESC, r.id DESC`;
/// Whether another shown or running session can use a runtime transcript. Look up the id in the history and current
/// id indexes, rather than checking every active session's transcripts while an archive is packed.
export const TRANSCRIPT_IN_USE = `SELECT 1 FROM runtime_sessions r INDEXED BY runtime_sessions_by_id
    CROSS JOIN sessions s ON s.key = r.session_key
    WHERE r.id = ?1 AND COALESCE(r.runtime, s.original_runtime, s.runtime) = ?2 AND s.key <> ?3
      AND (s.archived_at IS NULL OR s.running = 1)
  UNION ALL SELECT 1 FROM sessions s INDEXED BY sessions_by_runtime_id
    WHERE s.runtime_session_id = ?1 AND s.runtime = ?2 AND s.key <> ?3 AND (s.archived_at IS NULL OR s.running = 1)
      AND NOT EXISTS (SELECT 1 FROM runtime_sessions r WHERE r.session_key = s.key AND r.id = ?1)
  LIMIT 1`;
/// Whether any other session row (including archived ones) references a runtime transcript.
export const TRANSCRIPT_REFERENCED = `SELECT 1 FROM runtime_sessions r INDEXED BY runtime_sessions_by_id
    CROSS JOIN sessions s ON s.key = r.session_key
    WHERE r.id = ?1 AND COALESCE(r.runtime, s.original_runtime, s.runtime) = ?2 AND s.key <> ?3
  UNION ALL SELECT 1 FROM sessions s INDEXED BY sessions_by_runtime_id
    WHERE s.runtime_session_id = ?1 AND s.runtime = ?2 AND s.key <> ?3
      AND NOT EXISTS (SELECT 1 FROM runtime_sessions r WHERE r.session_key = s.key AND r.id = ?1)
  LIMIT 1`;
export const SESSION_PATHS_BATCH = 200;
/// Bounded primary-key page of session workspace/cwd paths for low-disk clone reclamation.
export const SESSION_PATHS_PAGE = `SELECT key, workspace, cwd, archived_at FROM sessions WHERE key > ?1 ORDER BY key LIMIT ?2`;
/// Bounded primary-key page of the runtime sessions every session ran in, each with its session's current one and whether
/// it is archived (lifecycle.ts `packLeftSegments`: those left are packed while their session goes on).
export const RUNTIME_SESSIONS_PAGE = `SELECT r.session_key AS key, r.id, COALESCE(r.runtime, s.original_runtime, s.runtime) AS runtime, r.profile,
    s.runtime_session_id AS current, s.archived_at AS archived_at
  FROM runtime_sessions r CROSS JOIN sessions s ON s.key = r.session_key
  WHERE (r.session_key, r.id) > (?1, ?2) ORDER BY r.session_key, r.id LIMIT ?3`;
export const RUNTIME_SESSIONS_BATCH = 256;
export type RuntimeSessionRow = { key: string; id: string; runtime: string; profile: string | null; current: string | null; archivedAt: number | null };
export const IDLE_UNARCHIVED_BATCH = 64;
export type IdleUnarchivedSession = { key: string; workspace: string; lastActiveAt: number };
/// A session's messages not delivered yet and its latest turn (`statsOf`): what is not delivered by the index of those
/// alone. By (session, thread), SQLite went over every message the session was ever given, and every turn was counted
/// besides, for no one: auto-archiving looked at each session shown so, on the main thread, 13 s and 22 s on a station short
/// of memory (2026-11-02).
export const STATS_OF = `SELECT
    ((SELECT COUNT(*) FROM deliveries d INDEXED BY deliveries_pending WHERE d.session = s.key AND d.delivered_at IS NULL) +
         (SELECT COUNT(*) FROM letter_deliveries d WHERE d.session = s.key AND d.delivered_at IS NULL)) AS pending,
    l.kind, l.outcome, l.declared, l.wait_seconds, l.wait_for, l.wait_watch, l.need, l.about_thread, l.about_n, l.about_ts, l.detail, l.started_at, l.ended_at
  FROM sessions s
  LEFT JOIN turns l ON l.id = (SELECT id FROM turns t2 WHERE t2.session_key = s.key ORDER BY t2.started_at DESC, t2.rowid DESC LIMIT 1)
  WHERE s.key = ?`;

// Periodic work needs the latest turn, and archiving only needs to know whether anything is undelivered. Neither needs
// to count the whole pending queue. Keep the sessions join: a removed session's remaining turns do not belong to it.
const SESSION_TURN_COLUMNS = `l.kind, l.outcome, l.declared, l.wait_seconds, l.wait_for, l.wait_watch, l.need,
  l.about_thread, l.about_n, l.about_ts, l.detail, l.started_at, l.ended_at`;
const SESSION_TURN_JOIN = `FROM sessions s
  LEFT JOIN turns l ON l.id = (SELECT id FROM turns t2 WHERE t2.session_key = s.key ORDER BY t2.started_at DESC, t2.rowid DESC LIMIT 1)
  WHERE s.key = ?`;
export const LAST_TURN_OF_SESSION = `SELECT ${SESSION_TURN_COLUMNS} ${SESSION_TURN_JOIN}`;
export const WORK_OF_SESSION = `SELECT
  CASE WHEN EXISTS (SELECT 1 FROM deliveries d INDEXED BY deliveries_pending WHERE d.session = s.key AND d.delivered_at IS NULL)
    THEN 1 ELSE EXISTS (SELECT 1 FROM letter_deliveries d INDEXED BY letter_deliveries_pending WHERE d.session = s.key AND d.delivered_at IS NULL) END AS pending,
  ${SESSION_TURN_COLUMNS} ${SESSION_TURN_JOIN}`;

/// Messages in a thread after `?2`, less letters and the viewer's own (`?3`, JSON list), capped at 100 and read from
/// the covering `entries_said` partial index (`letter IS NULL` matches its predicate; `NOT (letter IS NOT NULL)` misses
/// it and reads every entry row on the main thread).
export const UNREAD_COUNT = `SELECT COUNT(*) AS c FROM (SELECT 1 FROM entries WHERE thread = ? AND n > ? AND kind = 'message' AND letter IS NULL
  AND NOT (author_kind = 'person' AND author IN (SELECT value FROM json_each(?))) LIMIT 100)`;
/// Every non-letter message in a thread, read from the covering `entries_said` partial index alone.
export const MESSAGE_COUNT = "SELECT COUNT(*) AS c FROM entries WHERE thread = ? AND kind = 'message' AND letter IS NULL";

/// A session's undelivered messages and its last turn (WORK_OF_SESSION), as the auto-archive asks them.
export type WorkOf = { pending: boolean; lastTurn: TurnSummary | null };
export const workOfRow = (r: Json | undefined): WorkOf | undefined =>
  r === undefined ? undefined : { pending: r.pending !== 0, lastTurn: r.started_at === null ? null : toTurnSummary(r) };

/// What the auto-archive needs to know of a session idle long enough (sessions/lifecycle.ts), as a reader says it
/// (test/reference/ops-sessions.ts `archiveFacts`): bound to a connect, pinned, its chats and which of them are kept, its work and
/// whether a job of its is up. Null where the index that says it is not built yet. Its chats are the recent ones
/// (`recentThreadRows`), as everything the station decides of a session's threads looks at.
export type ArchiveFacts = { bound: boolean | null; pinned: boolean | null; threads: SessionThread[]; kept: number[] | null; work: WorkOf | null; upJob: boolean | null; convMembers?: string[] };

/// What one look of the auto-archive reads (sessions/lifecycle.ts), a reader's: the sessions shown that are idle long
/// enough by their times and not of the recent conversations (`recentConversations`), each with its `ArchiveFacts`; the
/// chats of their own idle long enough and not kept; when the next one comes due. `after` and `slackAfter` as hub.config() says them (`autoArchiveMs`, `slackArchiveMs`).
export type ArchiveLook = {
  next: number | null;
  sessions: { row: SessionRow; quiet: boolean; quietLong: boolean; facts: ArchiveFacts }[];
  own: ThreadRow[];
  /// Chats of their own whose last message is not known yet (archive-last.ts): to be prepared.
  ownUnknown: number[];
  marksReady: boolean;
};

/// The conversations (`conv`, else the session's key) among the sessions shown that are the `keep` most lately active of
/// their workspace (`ws`, else `home`, the station's home one): what the auto-archive leaves alone (hub.config()
/// `autoArchiveKeep`). A conversation is as active as its latest member (last activity, or shown again by hand); ties go
/// by its name.
export function recentConversations(db: DatabaseSync, home: string | null, keep: number): Set<string> {
  const recent = new Set<string>();
  if (keep <= 0) return recent;
  const latest = new Map<string, { ws: string; at: number }>();
  for (const r of db.prepare("SELECT key, conv, ws, last_active_at, shown_at FROM sessions WHERE archived_at IS NULL ORDER BY key").all() as Json[]) {
    const anchor = typeof r.conv === "string" && r.conv !== "" ? r.conv : (r.key as string);
    const at = Math.max(0, ...[r.last_active_at, r.shown_at].filter((x): x is number => typeof x === "number"));
    const was = latest.get(anchor);
    if (was === undefined) latest.set(anchor, { ws: typeof r.ws === "string" ? r.ws : (home ?? ""), at });
    else if (at > was.at) was.at = at;
  }
  const byWs = new Map<string, [string, number][]>();
  for (const [anchor, { ws, at }] of latest) {
    const list = byWs.get(ws) ?? [];
    list.push([anchor, at]);
    byWs.set(ws, list);
  }
  for (const list of byWs.values()) {
    list.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    for (const [anchor] of list.slice(0, keep)) recent.add(anchor);
  }
  return recent;
}

/// `home` and `keepRecent` (`keep`) as `recentConversations` takes them: the sessions shown of those conversations are left out.
export function archiveLookOf(db: DatabaseSync, now: number, after: number, slackAfter: number, home: string | null = null, keepRecent = 0): ArchiveLook {
  let next: number | null = null;
  const idle = (at: (number | null | undefined)[], wait: number) => {
    if (wait <= 0) return false;
    const due = Math.max(0, ...at.filter((x): x is number => typeof x === "number")) + wait;
    if (due > now && (next === null || due < next)) next = due;
    return due <= now;
  };
  const marksReady = archiveMarksReady(db);
  const idleSessions: { row: SessionRow; quiet: boolean; quietLong: boolean }[] = [];
  const recent = recentConversations(db, home, keepRecent);
  for (const full of (db.prepare(LIVE_SESSIONS).all() as Json[]).map(toSession)) {
    const { profiles: _, ...row } = full;
    if (recent.has(row.conv ?? row.key)) continue;
    const quiet = idle([row.lastActiveAt, row.shownAt], after);
    const quietLong = idle([row.lastActiveAt, row.shownAt], slackAfter);
    if (quiet || quietLong) idleSessions.push({ row, quiet, quietLong });
  }
  const facts = archiveFactsOf(db, idleSessions.map((s) => s.row.key));
  const keep = db.prepare(ARCHIVE_KEEP_EXISTS);
  const own: ThreadRow[] = [];
  const ownUnknown: number[] = [];
  for (const t of (db.prepare("SELECT * FROM threads WHERE surface = ? AND home IS NULL AND hidden_at IS NULL").all(STILLFAIL_SURFACE) as Json[]).map(toThread)) {
    if (marksReady && keep.get(t.id) !== undefined) continue;
    const said = archiveLastRead(db, t.id);
    if (!said.known) { ownUnknown.push(t.id); continue; }
    if (idle([t.createdAt, said.at, t.shownAt], after)) own.push(t);
  }
  return { next, sessions: idleSessions.flatMap((s) => { const f = facts[s.row.key]; return f ? [{ ...s, facts: f }] : []; }), own, ownUnknown, marksReady };
}

/// store `recentSessionThreads` on `db` (readers' too: stillfail-pion `recent_threads`), as rows: its own
/// chat, then half of those it heard from last (the latest thread's order, once prepared: `unprepared` while not) and
/// half of those it joined last, then the rest of each, at most `limit`; all of them, in sessionThreads' order, where
/// it has no more. Those it heard from rank every thread that ever had a delivery above one that never did, as a new
/// thread it started (a release posted) has not: hence both.
export function recentThreadRows(db: DatabaseSync, session: string, limit: number): { rows: Json[]; more: boolean; unprepared: boolean } {
  const joined = db.prepare(RECENT_JOINED_THREADS).all(session, limit + 1) as Json[];
  // All of them, few: in sessionThreads' order.
  if (joined.length <= limit) return { rows: db.prepare(FEW_SESSION_THREADS).all(session, limit) as Json[], more: false, unprepared: false };
  const attempt = db.prepare(LATEST_THREAD_ATTEMPT).get(session) as Json;
  const ready = attempt._latest_version === LATEST_THREAD_VERSION && attempt._latest_ready === 1;
  const heard = ready ? (db.prepare(LATEST_THREADS_INDEXED).all(session, limit) as Json[]) : [];
  const home = db.prepare(SESSION_HOME_THREAD).get(session) as Json | undefined;
  const half = Math.ceil(limit / 2);
  const seen = new Set<number>();
  const rows: Json[] = [];
  for (const r of [...(home ? [home] : []), ...heard.slice(0, half), ...joined.slice(0, half), ...heard.slice(half), ...joined.slice(half)]) {
    if (rows.length === limit) break;
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    rows.push(r);
  }
  return { rows, more: true, unprepared: !ready };
}

/// `ArchiveFacts` of each of `keys` there is (null for one that is not), read on `db` in one snapshot.
export function archiveFactsOf(db: DatabaseSync, keys: readonly string[]): Record<string, ArchiveFacts | null> {
  const bindings = sessionBindingsReady(db);
  const marks = archiveMarksReady(db);
  const bound = db.prepare(SESSION_BINDINGS_EXISTS);
  const pin = db.prepare(ARCHIVE_PIN_EXISTS);
  const keep = db.prepare(ARCHIVE_KEEP_EXISTS);
  const work = db.prepare(WORK_OF_SESSION);
  const upJob = db.prepare(SESSION_UP_JOB);
  const out: Record<string, ArchiveFacts | null> = {};
  for (const key of keys) {
    const of = workOfRow(work.get(key) as Json | undefined);
    if (of === undefined) { out[key] = null; continue; }
    const chats = recentThreadRows(db, key, RECENT_THREADS).rows.map(toSessionThread);
    const anchor = conversationOf(db, key);
    const convMembers = membersOf(db, anchor);
    const pinTargets = convMembers.length > 0 ? convMembers : [key];
    out[key] = {
      bound: bindings ? bound.get(key) !== undefined : null,
      pinned: marks ? pinTargets.some((m) => pin.get(m) !== undefined) : null,
      threads: chats,
      kept: marks ? chats.filter((t) => keep.get(t.thread.id) !== undefined).map((t) => t.thread.id) : null,
      work: of,
      upJob: sessionUpJobsReady(db, key) ? upJob.get(key) !== undefined : null,
      convMembers: pinTargets,
    };
  }
  return out;
}

// `reads` is keyed by viewer, then chat. A small table is cheap to scan; a large one is sought once per viewer.
// Its rowid range gives an upper bound on its size with two B-tree seeks, even after deletions or explicit rowids.
function lastRead(column: "at" | "n"): string { return `WITH RECURSIVE few(viewer, count) AS (
  SELECT (SELECT viewer FROM reads ORDER BY viewer LIMIT 1), 1
  UNION ALL SELECT (SELECT viewer FROM reads WHERE viewer > v.viewer ORDER BY viewer LIMIT 1), v.count + 1
    FROM few v WHERE v.viewer IS NOT NULL AND v.count < 33
), more(viewer, count) AS (
  SELECT (SELECT viewer FROM reads ORDER BY viewer LIMIT 1), 1
  UNION ALL SELECT (SELECT viewer FROM reads WHERE viewer > v.viewer ORDER BY viewer LIMIT 1), v.count + 1
    FROM more v WHERE v.viewer IS NOT NULL AND v.count < 257
), all_viewers(viewer) AS (
  SELECT (SELECT viewer FROM reads ORDER BY viewer LIMIT 1)
  UNION ALL SELECT (SELECT viewer FROM reads WHERE viewer > v.viewer ORDER BY viewer LIMIT 1)
    FROM all_viewers v WHERE v.viewer IS NOT NULL
), bounds(span) AS (
  SELECT (SELECT MAX(rowid) FROM reads) - (SELECT MIN(rowid) FROM reads)
)
SELECT CASE WHEN (SELECT COUNT(*) FROM few WHERE viewer IS NOT NULL) <= 32
  THEN (SELECT MAX((SELECT ${column} FROM reads WHERE viewer = v.viewer AND thread = ?1)) FROM few v WHERE v.viewer IS NOT NULL)
  WHEN (SELECT span FROM bounds) < 512
  THEN (SELECT MAX(${column}) FROM reads WHERE thread = ?1)
  WHEN (SELECT COUNT(*) FROM more WHERE viewer IS NOT NULL) <= 256
  THEN (SELECT MAX((SELECT ${column} FROM reads WHERE viewer = v.viewer AND thread = ?1)) FROM more v WHERE v.viewer IS NOT NULL)
  WHEN (SELECT span FROM bounds) < 16384
  THEN (SELECT MAX(${column}) FROM reads WHERE thread = ?1)
  ELSE (SELECT MAX((SELECT ${column} FROM reads WHERE viewer = v.viewer AND thread = ?1)) FROM all_viewers v WHERE v.viewer IS NOT NULL) END AS ${column}`; }
export const LAST_READ_AT = lastRead("at");
export const LAST_KNOWN = `SELECT MAX(n) AS n FROM (${lastRead("n")} UNION ALL SELECT MAX(n) FROM deliveries WHERE thread = ?1)`;

// These marks are keyed by viewer first. For a large table seek once per viewer instead of scanning everybody's other
// chats. On a small table a scan can be cheaper, especially when most viewers have one mark. A rowid span bounds the
// number of rows without counting them; the viewer probes are capped so choosing a plan does not scan a long history.
function deleteViewerMarks(table: "reads" | "dismissed" | "kept_chats" | "hidden_chats" | "shown_chats" | "muted_chats" | "pins", key: "thread" | "session") {
  const choice = `WITH RECURSIVE few(viewer, count) AS (
    SELECT (SELECT viewer FROM ${table} ORDER BY viewer LIMIT 1), 1
    UNION ALL SELECT (SELECT viewer FROM ${table} WHERE viewer > v.viewer ORDER BY viewer LIMIT 1), v.count + 1
      FROM few v WHERE v.viewer IS NOT NULL AND v.count < 33
  ), more(viewer, count) AS (
    SELECT (SELECT viewer FROM ${table} ORDER BY viewer LIMIT 1), 1
    UNION ALL SELECT (SELECT viewer FROM ${table} WHERE viewer > v.viewer ORDER BY viewer LIMIT 1), v.count + 1
      FROM more v WHERE v.viewer IS NOT NULL AND v.count < 257
  ), bounds(span) AS (SELECT (SELECT MAX(rowid) FROM ${table}) - (SELECT MIN(rowid) FROM ${table}))
  SELECT CASE WHEN COALESCE((SELECT span FROM bounds), 0) < 512 THEN 0
    WHEN (SELECT span FROM bounds) >= 32768 THEN 1
    WHEN (SELECT COUNT(*) FROM few WHERE viewer IS NOT NULL) <= 32 THEN 1
    WHEN (SELECT span FROM bounds) < 16384 THEN 0
    WHEN (SELECT COUNT(*) FROM more WHERE viewer IS NOT NULL) <= 256 THEN 1 ELSE 0 END AS seek`;
  // Materialize the viewers before deleting: a deletion can remove a viewer's last mark in the table.
  const indexed = `WITH RECURSIVE viewers(viewer) AS MATERIALIZED (
    SELECT (SELECT viewer FROM ${table} ORDER BY viewer LIMIT 1)
    UNION ALL SELECT (SELECT viewer FROM ${table} WHERE viewer > v.viewer ORDER BY viewer LIMIT 1)
      FROM viewers v WHERE v.viewer IS NOT NULL
  ) DELETE FROM ${table} WHERE viewer IN (SELECT viewer FROM viewers WHERE viewer IS NOT NULL) AND ${key} = ?`;
  return { choice, indexed, small: `DELETE FROM ${table} WHERE ${key} = ?` };
}
export const READ_MARKS = deleteViewerMarks("reads", "thread");
const DISMISSED_MARKS = deleteViewerMarks("dismissed", "thread");
const KEPT_MARKS = deleteViewerMarks("kept_chats", "thread");
const HIDDEN_MARKS = deleteViewerMarks("hidden_chats", "thread");
const SHOWN_MARKS = deleteViewerMarks("shown_chats", "thread");
const MUTED_MARKS = deleteViewerMarks("muted_chats", "thread");
const PIN_MARKS = deleteViewerMarks("pins", "session");
export const DELETE_READS_OF_THREAD = READ_MARKS.indexed;
export const DELETE_DISMISSED_OF_THREAD = DISMISSED_MARKS.indexed;
export const DELETE_KEPT_CHAT = KEPT_MARKS.indexed;
export const DELETE_PINS_OF_SESSION = PIN_MARKS.indexed;

// Each session's latest check of the last days (the archive policy's view) and a login's end (closeLoginCards), each by
// an index of its own (and rows.ts CARD_BEFORE and OPTIONS_BEFORE: each list of chats', the readers' too).
// The checks are grouped by `+session`: by `session`, the station's SQLite went over every check in order of session.
// The login cards are read by their own index, named: with no statistics to go by, SQLite took the index of every
// agent's message by time (schema.ts entries_agent_at) for them once there was one.
export { CARD_BEFORE, OPTIONS_BEFORE };
export const LATEST_DECISIONS =
  "SELECT id, session, created_at, result FROM decision_checks WHERE id IN (SELECT MAX(id) FROM decision_checks WHERE created_at >= ? GROUP BY +session) ORDER BY created_at, id";
export const LATEST_DECISIONS_SCOPED_FALLBACK = `WITH latest AS MATERIALIZED (
  SELECT MAX(id) AS id, session FROM decision_checks WHERE created_at >= ?1 GROUP BY +session
)
SELECT d.id, d.session, d.created_at, d.result FROM latest l
LEFT JOIN sessions s ON s.key = l.session
CROSS JOIN decision_checks d ON d.id = l.id
WHERE s.ws = ?2 OR (?3 AND s.ws IS NULL)
ORDER BY d.created_at, d.id`;
// Both arms are guarded outside their index loops. The old source stays exact during preparation; after publication
// only the covering lookup is grouped. The readiness check and both reads share the same SQLite snapshot.
const LEGACY_DECISION_LATEST = `index_state AS MATERIALIZED (SELECT complete FROM legacy_decision_time_meta WHERE id=1),
latest AS MATERIALIZED (
  SELECT MAX(d.id) AS id, d.session FROM index_state i CROSS JOIN decision_checks d
    WHERE i.complete=0 AND d.created_at>=?1 GROUP BY +d.session
  UNION ALL
  SELECT MAX(d.id) AS id, d.session FROM index_state i CROSS JOIN legacy_decision_time d INDEXED BY legacy_decision_time_at
    WHERE i.complete=1 AND d.created_at>=?1 GROUP BY +d.session
)`;
export const LEGACY_LATEST_DECISIONS = `WITH ${LEGACY_DECISION_LATEST}
SELECT d.id,d.session,d.created_at,d.result FROM latest l CROSS JOIN decision_checks d ON d.id=l.id
ORDER BY d.created_at,d.id`;
export const LEGACY_LATEST_DECISIONS_SCOPED_FALLBACK = `WITH ${LEGACY_DECISION_LATEST}
SELECT d.id,d.session,d.created_at,d.result FROM latest l
LEFT JOIN sessions s ON s.key=l.session CROSS JOIN decision_checks d ON d.id=l.id
WHERE s.ws=?2 OR (?3 AND s.ws IS NULL) ORDER BY d.created_at,d.id`;
// With a small non-home workspace, seek its sessions by connect and inspect only the last few checks of each. If a
// check has an out-of-order time beyond that bound, or the workspace is large, retain the exact recent-index grouping.
// Home also uses the grouping because it includes checks for sessions no longer in the sessions table.
// The fallback's CROSS JOIN puts mode outside the index loop, so a disabled fallback does not traverse recent checks.
// While preparing without the older time index, treat the recent window as large without scanning it: try the bounded
// session lookups first, and group the source only if those lookups cannot answer exactly.
const DECISION_SCOPE_BATCH = 64;
/// Before the old session index is complete, the last 64 checks can prove a session's most recent check, or that the
/// whole table has no check for it. A missing session in a full tail stays unknown until preparation finishes.
export const RECENT_LAST_DECISION = `WITH
recent AS MATERIALIZED (SELECT id,session FROM decision_checks NOT INDEXED ORDER BY id DESC LIMIT ${DECISION_SCOPE_BATCH}),
chosen AS MATERIALIZED (SELECT id FROM recent WHERE session=?1 ORDER BY id DESC LIMIT 1)
SELECT (SELECT COUNT(*) FROM recent) AS n, EXISTS(SELECT 1 FROM chosen) AS found,
  (SELECT d.result FROM chosen c CROSS JOIN decision_checks d ON d.id=c.id) AS result`;
// If an old store's session lookup is not ready, a small recent time range can still answer exactly. Select at most
// 65 keys, then group only when that proves the complete range has at most 64; the count and answers share a snapshot.
const smallDecisionScope = (table: "decision_checks" | "legacy_decision_time", index: string) => `WITH
recent AS MATERIALIZED (SELECT id,session FROM ${table} INDEXED BY ${index} WHERE created_at>=?1 LIMIT ${DECISION_SCOPE_BATCH + 1}),
size AS MATERIALIZED (SELECT COUNT(*) AS n FROM recent),
latest AS MATERIALIZED (SELECT MAX(id) AS id,session FROM recent WHERE (SELECT n FROM size)<=${DECISION_SCOPE_BATCH} GROUP BY +session),
selected AS MATERIALIZED (
  SELECT d.id,d.session,d.created_at,d.result FROM latest l
  CROSS JOIN sessions s ON s.key=l.session AND s.ws=?2
  CROSS JOIN decision_checks d ON d.id=l.id
)
SELECT size.n,selected.id,selected.session,selected.created_at,selected.result FROM size
LEFT JOIN selected ON 1 ORDER BY selected.created_at,selected.id`;
export const SMALL_DECISION_SCOPE = {
  native: smallDecisionScope("decision_checks", "decision_checks_lately"),
  old: smallDecisionScope("decision_checks", "decision_checks_at"),
  prepared: smallDecisionScope("legacy_decision_time", "legacy_decision_time_at"),
};
const decisionScoped = (legacy: boolean, withoutTime = false, sessionIndex: "shared" | "separate" | "repair" | null = null) => {
const sessionTable = sessionIndex === "shared" ? "legacy_decision_time"
  : sessionIndex === "repair" ? "legacy_decision_session_repair" : "legacy_decision_session";
const sessionMeta = `${sessionTable}_meta`;
const sessionKey = `${sessionTable}_by_session`;
const source = sessionIndex ? `SELECT d.id,d.created_at FROM session_state i CROSS JOIN ${sessionTable} p INDEXED BY ${sessionKey}
  CROSS JOIN decision_checks d ON d.id=p.id WHERE i.complete=1 AND p.session=c.key ORDER BY p.id DESC`
  : "SELECT id, created_at FROM decision_checks INDEXED BY decision_checks_session WHERE session = c.key ORDER BY id DESC";
const remaining = sessionIndex ? `SELECT 1 FROM session_state i CROSS JOIN ${sessionTable} p INDEXED BY ${sessionKey}
  WHERE i.complete=1 AND p.session=l.key ORDER BY p.id DESC LIMIT 1 OFFSET ${DECISION_SCOPE_BATCH}`
  : `SELECT 1 FROM decision_checks INDEXED BY decision_checks_session WHERE session = l.key ORDER BY id DESC LIMIT 1 OFFSET ${DECISION_SCOPE_BATCH}`;
return `WITH RECURSIVE
${sessionIndex ? `session_state AS MATERIALIZED (SELECT complete FROM ${sessionMeta} WHERE id=1),` : ""}
${legacy ? `index_state AS MATERIALIZED (
  SELECT complete, EXISTS (SELECT 1 FROM sqlite_master WHERE type='index' AND name='decision_checks_at') AS has_old
  FROM legacy_decision_time_meta WHERE id=1
),` : ""}
recent AS MATERIALIZED (
  ${withoutTime ? "SELECT NULL AS id WHERE 0" : legacy ? `SELECT id FROM (SELECT d.id FROM index_state i CROSS JOIN decision_checks d
    WHERE i.complete=0 AND i.has_old AND ?3=0 AND d.created_at>=?1 LIMIT ${DECISION_SCOPE_BATCH + 1})
  UNION ALL SELECT id FROM (SELECT d.id FROM index_state i CROSS JOIN legacy_decision_time d INDEXED BY legacy_decision_time_at
    WHERE i.complete=1 AND ?3=0 AND d.created_at>=?1 LIMIT ${DECISION_SCOPE_BATCH + 1})`
    : `SELECT id FROM decision_checks INDEXED BY decision_checks_lately WHERE ?3 = 0 AND created_at >= ?1 LIMIT ${DECISION_SCOPE_BATCH + 1}`}
),
${legacy ? `recent_count AS MATERIALIZED (
  SELECT CASE WHEN i.complete=0 AND NOT i.has_old AND ?3=0 THEN ${DECISION_SCOPE_BATCH + 1}
    ELSE (SELECT COUNT(*) FROM recent) END AS n FROM index_state i
),` : ""}
connects(connect, n) AS (
  SELECT (SELECT connect FROM sessions INDEXED BY sessions_by_connect ORDER BY connect LIMIT 1), 1
  WHERE ${withoutTime ? DECISION_SCOPE_BATCH + 1 : legacy ? "(SELECT n FROM recent_count)" : "(SELECT COUNT(*) FROM recent)"} = ${DECISION_SCOPE_BATCH + 1}
  UNION ALL
  SELECT (SELECT connect FROM sessions INDEXED BY sessions_by_connect WHERE connect > c.connect ORDER BY connect LIMIT 1), n + 1
  FROM connects c WHERE c.connect IS NOT NULL AND n < ${DECISION_SCOPE_BATCH + 1}
),
chosen AS MATERIALIZED (
  SELECT s.key FROM connects c CROSS JOIN sessions s INDEXED BY sessions_by_connect
  WHERE c.connect IS NOT NULL AND s.connect = c.connect AND s.ws = ?2 LIMIT ${DECISION_SCOPE_BATCH + 1}
),
lookups AS MATERIALIZED (
  SELECT c.key, (SELECT id FROM (
    ${source} LIMIT ${DECISION_SCOPE_BATCH + 1}
  ) WHERE created_at >= ?1 ORDER BY id DESC LIMIT 1) AS id
  FROM chosen c WHERE (SELECT COUNT(connect) FROM connects) <= ${DECISION_SCOPE_BATCH} AND (SELECT COUNT(*) FROM chosen) <= ${DECISION_SCOPE_BATCH}
),
mode AS MATERIALIZED (
  SELECT ${sessionIndex ? "(SELECT complete FROM session_state)=0 OR " : ""}${withoutTime ? DECISION_SCOPE_BATCH + 1 : legacy ? "(SELECT n FROM recent_count)" : "(SELECT COUNT(*) FROM recent)"} < ${DECISION_SCOPE_BATCH + 1} OR (SELECT COUNT(connect) FROM connects) > ${DECISION_SCOPE_BATCH}
    OR (SELECT COUNT(*) FROM chosen) > ${DECISION_SCOPE_BATCH} OR EXISTS (
      SELECT 1 FROM lookups l WHERE l.id IS NULL AND EXISTS (
        ${remaining}
      )
    ) AS use_global
),
latest AS MATERIALIZED (
  ${legacy ? `SELECT MAX(d.id) AS id,d.session FROM mode CROSS JOIN index_state i CROSS JOIN decision_checks d
    WHERE use_global AND i.complete=0 AND d.created_at>=?1 GROUP BY +d.session
  UNION ALL SELECT MAX(d.id) AS id,d.session FROM mode CROSS JOIN index_state i
    CROSS JOIN legacy_decision_time d INDEXED BY legacy_decision_time_at
    WHERE use_global AND i.complete=1 AND d.created_at>=?1 GROUP BY +d.session`
    : "SELECT MAX(id) AS id, session FROM mode CROSS JOIN decision_checks WHERE use_global AND created_at >= ?1 GROUP BY +session"}
  UNION ALL
  SELECT id, key AS session FROM lookups WHERE id IS NOT NULL AND NOT (SELECT use_global FROM mode)
)
SELECT d.id, d.session, d.created_at, d.result FROM latest l
LEFT JOIN sessions s ON s.key = l.session
CROSS JOIN decision_checks d ON d.id = l.id
WHERE s.ws = ?2 OR (?3 AND s.ws IS NULL)
ORDER BY d.created_at, d.id`;
};
export const LATEST_DECISIONS_SCOPED = decisionScoped(false);
export const LEGACY_LATEST_DECISIONS_SCOPED = decisionScoped(true);
export const LATEST_DECISIONS_SCOPED_NO_TIME = decisionScoped(false, true);
const sessionDecisionQueries = {
  shared: { native: decisionScoped(false, false, "shared"), legacy: decisionScoped(true, false, "shared"),
    noTime: decisionScoped(false, true, "shared") },
  separate: { native: decisionScoped(false, false, "separate"), legacy: decisionScoped(true, false, "separate"),
    noTime: decisionScoped(false, true, "separate") },
  repair: { native: decisionScoped(false, false, "repair"), legacy: decisionScoped(true, false, "repair"),
    noTime: decisionScoped(false, true, "repair") },
};
export const decisionScopedWithSession = (legacy: boolean, withoutTime: boolean, session: "shared" | "separate" | "repair") =>
  sessionDecisionQueries[session][withoutTime ? "noTime" : legacy ? "legacy" : "native"];
/// Whether a session has read something from a thread (`heardThreads`): by its deliveries there, named (SQLite took the
/// index of all it was given by when, from the first).
export const HEARD_IN = "SELECT 1 FROM deliveries INDEXED BY deliveries_session WHERE session = ? AND thread = ? AND delivered_at IS NOT NULL LIMIT 1";
// The three ways a closed card's wait can have ended after it: each found in its own existing index, without reading
// ordinary agent messages between the card and the close (closedCard).
export const CLOSED_CARD_AFTER = `SELECT
  EXISTS (SELECT 1 FROM entries INDEXED BY entries_people_by_n WHERE thread = ?1 AND n > ?2 AND kind = 'message' AND author_kind = 'person')
  OR EXISTS (SELECT 1 FROM entries INDEXED BY entries_cards WHERE thread = ?1 AND n > ?2 AND kind = 'message' AND card IS NOT NULL)
  OR EXISTS (SELECT 1 FROM entries INDEXED BY entries_options WHERE thread = ?1 AND n > ?2 AND kind = 'message' AND options IS NOT NULL) AS ended`;
export const CLOSED_CARD_AFTER_POSTS = `SELECT
  EXISTS (SELECT 1 FROM entries INDEXED BY entries_people_by_n WHERE thread = ?1 AND n > ?2 AND kind = 'message' AND author_kind = 'person')
  OR EXISTS (SELECT 1 FROM card_posts WHERE thread = ?1 AND n > ?2) AS ended`;
// An older card before the latest person has already ended. Keep that person's own card at the boundary: the person
// who posted it does not answer it. Both card formats and the boundary are read in the same SQLite snapshot.
export const CARD_BEFORE_LATEST_PERSON = `WITH person(n) AS MATERIALIZED (
  SELECT COALESCE((SELECT n FROM entries WHERE thread = ?1 AND n < ?2 AND kind = 'message' AND author_kind = 'person'
    ORDER BY n DESC LIMIT 1), -9223372036854775808)
)
SELECT MAX(n) AS n FROM (
  SELECT (SELECT MAX(n) FROM entries WHERE thread = ?1 AND n < ?2 AND n >= (SELECT n FROM person)
    AND kind = 'message' AND card IS NOT NULL) AS n
  UNION ALL
  SELECT (SELECT MAX(n) FROM entries WHERE thread = ?1 AND n < ?2 AND n >= (SELECT n FROM person)
    AND kind = 'message' AND options IS NOT NULL)
)`;
/// Whether a pending delivery can actually be read by the session, without loading the message's text or edits.
export const HAS_PENDING_MESSAGE = `SELECT 1 FROM deliveries d INDEXED BY deliveries_pending
  JOIN entries m ON m.thread = d.thread AND m.n = d.n AND m.kind = 'message'
  JOIN threads t ON t.id = d.thread
  JOIN thread_sessions ts ON ts.thread = t.id AND ts.session = d.session
  WHERE d.session = ? AND d.delivered_at IS NULL LIMIT 1`;
export const HAS_PENDING_LETTER = `SELECT 1 FROM letter_deliveries d INDEXED BY letter_deliveries_pending
  JOIN letters l ON l.thread = d.thread AND l.n = d.n
  JOIN threads t ON t.id = d.thread
  JOIN thread_sessions ts ON ts.thread = t.id AND ts.session = d.session
  WHERE d.session = ? AND d.delivered_at IS NULL LIMIT 1`;
export const PENDING_HANDED_MESSAGES = `SELECT d.thread, d.n, m.at FROM deliveries d INDEXED BY deliveries_pending
  JOIN entries m ON m.thread = d.thread AND m.n = d.n AND m.kind = 'message'
  JOIN threads t ON t.id = d.thread
  JOIN thread_sessions ts ON ts.thread = t.id AND ts.session = d.session
  WHERE d.session = ? AND d.delivered_at IS NULL ORDER BY d.rowid LIMIT ?`;
export const PENDING_HANDED_LETTERS = `SELECT d.thread, d.n, l.at FROM letter_deliveries d INDEXED BY letter_deliveries_pending
  JOIN letters l ON l.thread = d.thread AND l.n = d.n
  JOIN threads t ON t.id = d.thread
  JOIN thread_sessions ts ON ts.thread = t.id AND ts.session = d.session
  WHERE d.session = ? AND d.delivered_at IS NULL ORDER BY d.rowid LIMIT ?`;
/// Count what pendingMessages can read, with both kinds in one snapshot and without loading messages or edits.
export const PENDING_COUNT = `SELECT
  (SELECT COUNT(*) FROM deliveries d INDEXED BY deliveries_pending
    JOIN entries m ON m.thread = d.thread AND m.n = d.n AND m.kind = 'message'
    JOIN threads t ON t.id = d.thread
    JOIN thread_sessions ts ON ts.thread = t.id AND ts.session = d.session
    WHERE d.session = ?1 AND d.delivered_at IS NULL)
  + (SELECT COUNT(*) FROM letter_deliveries d INDEXED BY letter_deliveries_pending
    JOIN letters l ON l.thread = d.thread AND l.n = d.n
    JOIN threads t ON t.id = d.thread
    JOIN thread_sessions ts ON ts.thread = t.id AND ts.session = d.session
    WHERE d.session = ?1 AND d.delivered_at IS NULL) AS n`;
/// Seek to each next session in the partial indexes, rather than visiting all of a session's pending deliveries.
export const PENDING_SESSIONS = `WITH RECURSIVE
  said(session) AS (
    VALUES ((SELECT session FROM deliveries INDEXED BY deliveries_pending WHERE delivered_at IS NULL ORDER BY session LIMIT 1))
    UNION ALL
    SELECT (SELECT session FROM deliveries INDEXED BY deliveries_pending WHERE delivered_at IS NULL AND session > said.session ORDER BY session LIMIT 1)
      FROM said WHERE said.session IS NOT NULL
  ),
  letters_pending(session) AS (
    VALUES ((SELECT session FROM letter_deliveries INDEXED BY letter_deliveries_pending WHERE delivered_at IS NULL ORDER BY session LIMIT 1))
    UNION ALL
    SELECT (SELECT session FROM letter_deliveries INDEXED BY letter_deliveries_pending WHERE delivered_at IS NULL AND session > letters_pending.session ORDER BY session LIMIT 1)
      FROM letters_pending WHERE letters_pending.session IS NOT NULL
  )
  SELECT session FROM said WHERE session IS NOT NULL
  UNION SELECT session FROM letters_pending WHERE session IS NOT NULL`;
/// How many chats someone started since a time, by runtime and model (`modelsUsedBy`): from the index of them alone
/// (schema.ts sessions_models), not each session's row (1.2 s on a station, as an agent opened a chat).
export const MODELS_USED_BY = "SELECT runtime, model, COUNT(*) AS n FROM sessions INDEXED BY sessions_models WHERE created_by = ? AND created_at >= ? GROUP BY runtime, model";
/// How many of someone's chats on a runtime and model (`IS`: null for its default) since a time ran at each effort they
/// named, the most used first, then the latest (`effortsUsedBy`).
export const EFFORTS_USED_BY =
  "SELECT effort, COUNT(*) AS n, MAX(created_at) AS last FROM sessions INDEXED BY sessions_efforts WHERE created_by = ? AND runtime = ? AND model IS ? AND created_at >= ? AND effort IS NOT NULL AND effort != '' GROUP BY effort ORDER BY n DESC, last DESC";
/// Large old stores without that index seek the same person's recent sessions using their existing model lookup.
export const EFFORTS_USED_BY_BEFORE_INDEX = EFFORTS_USED_BY.replace("INDEXED BY sessions_efforts", "INDEXED BY sessions_models");
export const LOGIN_CARDS =
  "SELECT thread, n, author FROM entries INDEXED BY entries_login_cards WHERE kind = 'message' AND author_kind = 'agent' AND card LIKE '%\"login\"%' AND card LIKE ? AND NOT EXISTS (SELECT 1 FROM closed_cards c WHERE c.thread = entries.thread AND c.n = entries.n)";
export const PEOPLE_SAID_AFTER =
  "SELECT COUNT(*) AS c FROM (SELECT n FROM entries INDEXED BY entries_people_by_n WHERE thread = ? AND n > ? AND kind = 'message' AND author_kind = 'person' ORDER BY n LIMIT ?)";
export const POST_BLOCKS_READY = `SELECT fresh OR EXISTS (SELECT 1 FROM post_blocks_coverage
  WHERE thread = ?1 AND (complete = 1 OR cursor <= ?2 + 1)) AS ready FROM post_blocks_meta WHERE id = 1`;
export const POST_AFTER_FIRST = "SELECT n, ts, kind, author_kind, author FROM entries WHERE thread = ? AND n > ? ORDER BY n LIMIT 1";
// +e.n keeps the after-position as a filter: otherwise SQLite picks it as the lower index bound and reads the entire
// gap before the candidate block, even though both block boundaries are also present.
export const POST_AFTER_INDEXED = `WITH first(bucket) AS MATERIALIZED (
  SELECT bucket FROM post_blocks WHERE thread = ?1 AND author = ?2 AND bucket >= ?3 ORDER BY bucket LIMIT 1
), second(bucket) AS MATERIALIZED (
  SELECT bucket FROM post_blocks WHERE thread = ?1 AND author = ?2 AND bucket > (SELECT bucket FROM first) ORDER BY bucket LIMIT 1
)
SELECT n, ts FROM (
  SELECT e.n, e.ts FROM entries e
  WHERE e.thread = ?1 AND +e.n > ?4 AND e.n >= (SELECT bucket FROM first) * ${POST_BLOCK_SIZE}
    AND e.n <= (SELECT bucket FROM first) * ${POST_BLOCK_SIZE} + ${POST_BLOCK_SIZE - 1}
    AND e.kind = 'message' AND e.author_kind = 'agent' AND e.author = ?2 ORDER BY e.n LIMIT 1
)
UNION ALL SELECT n, ts FROM (
  SELECT e.n, e.ts FROM entries e
  WHERE e.thread = ?1 AND +e.n > ?4 AND e.n >= (SELECT bucket FROM second) * ${POST_BLOCK_SIZE}
    AND e.n <= (SELECT bucket FROM second) * ${POST_BLOCK_SIZE} + ${POST_BLOCK_SIZE - 1}
    AND e.kind = 'message' AND e.author_kind = 'agent' AND e.author = ?2 ORDER BY e.n LIMIT 1
) LIMIT 1`;

export * from "./rows.ts";
export { SCHEMA_VERSION } from "./schema.ts";

// The chats a restart cut off, kept across restarts (cutOffKept, cutOffDetail, letCutOffBe): one text each with
// host_sessions `cut_off_sql.pion`. Each read by an index (turns_ended, turns_by_session, entries' key, opened_chats').
export const CUT_OFF_KEPT =
  "SELECT t.session_key FROM turns t WHERE t.ended_at >= ?1 AND t.detail = 'other: cut off by restart' AND NOT EXISTS (SELECT 1 FROM turns u WHERE u.session_key = t.session_key AND u.started_at > t.started_at) AND NOT EXISTS (SELECT 1 FROM cut_off_let_be l WHERE l.session = t.session_key AND l.turn = t.id) ORDER BY t.ended_at DESC LIMIT ?2";
export const CUT_OFF_AT =
  "SELECT ended_at FROM turns WHERE session_key = ?1 AND detail = 'other: cut off by restart' ORDER BY started_at DESC LIMIT 1";
export const CUT_OFF_LAST =
  "SELECT trim(replace(replace(substr(text, 1, 140), char(13), ' '), char(10), ' ')) AS text FROM entries WHERE thread = ?1 AND kind = 'message' AND author_kind = 'agent' AND author = ?2 AND at <= ?3 AND text IS NOT NULL ORDER BY n DESC LIMIT 1";
/// A session's latest turn and the one before (`crashResumable`).
export const CRASH_RESUMABLE = "SELECT kind, detail, declared, about_n, ended_at FROM turns WHERE session_key = ?1 ORDER BY started_at DESC LIMIT 2";
export const CUT_OFF_LED = "SELECT 1 AS led FROM opened_chats WHERE child_station = '' AND child = ?1 AND led = 1";
export const CUT_OFF_LET_BE =
  "INSERT OR REPLACE INTO cut_off_let_be (session, turn, at) SELECT session_key, id, ?2 FROM turns WHERE session_key = ?1 ORDER BY started_at DESC LIMIT 1";
// The chats a person started past their account's concurrency cap (capAdmitted, admitOverCap): one text each with
// host_sessions `cap_queue.pion`. Read by its key.
export const CAP_ADMITTED = "SELECT profile FROM cap_admitted WHERE session = ?1";
export const CAP_ADMIT = "INSERT OR REPLACE INTO cap_admitted (session, profile, at) VALUES (?1, ?2, ?3)";
// Accounts whose allowance a turn ran into (profile_spent): one text each with host_sessions failover_state.pion.
// (its rows past strike decay are deleted first, then the latest by their end read, by `profile_spent_until`)
export const PROFILE_SPENT_PURGE = "DELETE FROM profile_spent WHERE until_at < ?1";
export const PROFILE_SPENT_LIST = "SELECT account, scope, spent_at, until_at, strikes, is_api FROM profile_spent ORDER BY until_at DESC LIMIT 1000";
export const PROFILE_SPENT_SET =
  "INSERT OR REPLACE INTO profile_spent (account, scope, spent_at, until_at, strikes, is_api) VALUES (?1, ?2, ?3, ?4, ?5, ?6)";
export const PROFILE_SPENT_DELETE = "DELETE FROM profile_spent WHERE account = ?1 AND scope = ?2";
export const PROFILE_SPENT_DELETE_ALL = "DELETE FROM profile_spent WHERE account = ?1";
export const PROFILE_SPENT_DELETE_API = "DELETE FROM profile_spent WHERE account = ?1 AND scope = '' AND is_api = 1";
export type ProfileSpentRow = { account: string; scope: string; spentAt: number; untilAt: number; strikes: number; isApi: boolean };
export { writeCompressed } from "./archive.ts";
export type { UsageCall, UsageFile, UsageFor, UsageGroup, UsageTurn } from "./usage.ts";

/// How much of the database the main connection keeps in memory, in KiB.
const CACHE_KIB = 32 * 1024;
/// How long the log may grow, in pages, before the main connection writes it into the database itself: well past what
/// the readers' checkpoints let it come to.
const WAL_PAGES = 10_000;
/// How much of the log's file is kept once written into the database (`journal_size_limit`).
const WAL_KEEP_BYTES = 64 << 20;
/// How many of a job's notices are kept.
const JOB_NOTICES = 50;
/// How long a task another station's chat ran here is remembered (remote_runs): past the card's week and the usage
/// page's month.
const REMOTE_RUNS_MS = 90 * 24 * 3600 * 1000;
/// A chat shared with another workspace being used there is noted at most this often (chat_shares `used`).
const USED_NOTE_MS = 60_000;
/// The most archived workspaces the cleanup reads in one main-thread query.
export const ARCHIVED_WORKSPACE_BATCH = 64;
export type ArchivedWorkspace = { key: string; archivedAt: number };

type Changes = StoreChange[];
type Arg = SQLInputValue;
const flag = (b: boolean): number => (b ? 1 : 0);
const optFlag = (b: boolean | null | undefined): number | null => (b === null || b === undefined ? null : flag(b));

/// A guarded message could not start its transaction because another connection is writing. Nothing was written.
export class MessageWriteBusy extends Error {}

/// The system cards waiting (pending_system_cards, by its key), with their post (store `waitingSystemCards`).
export const WAITING_SYSTEM_CARDS = `SELECT s.thread, s.n, e.ts, e.author, e.at, e.card FROM pending_system_cards s
  JOIN entries e ON e.thread = s.thread AND e.n = s.n AND e.kind = 'message' AND e.author_kind = 'agent'`;

/// A kept message as Node's file carries it (api/admin.ts \`KeptSend\`).
export type KeptSendRow = { viewer: string; thread: number; key: string; at: number; status: number; headers: Record<string, string>; body: string; workspace?: string };
/// How long a keyed message's answer is kept (api/admin.ts \`ONCE_KEEP_MS\`, host_mesh \`ONCE_KEEP_MS\`).
export const KEPT_SEND_MS = 10 * 60_000;
export const KEPT_SENDS_PAGE = "SELECT rowid AS r, viewer, workspace, thread, key, at, status, headers, body FROM kept_sends INDEXED BY kept_sends_at WHERE at >= ? AND (at > ? OR rowid > ?) ORDER BY at, rowid LIMIT ?";
export const KEPT_SENDS_PAGE_MOST = 512;
export const KEPT_SENDS_DROP = "DELETE FROM kept_sends WHERE rowid IN (SELECT rowid FROM kept_sends INDEXED BY kept_sends_at WHERE at <= ? ORDER BY at LIMIT ?)";
export const KEPT_SENDS_DROP_MOST = 4096;

export class Store {
  readonly chatWrites = new ChatWrites();
  readonly db: DatabaseSync;
  readonly backfillPriority: SharedArrayBuffer;
  readonly #effortsIndex: boolean;
  readonly #legacySaid: boolean;
  readonly #legacyAgent: boolean;
  readonly #legacyLoginCards: boolean;
  readonly #legacyArchivePolicy: boolean;
  readonly #legacyDecisionTime: boolean;
  #legacyDecisionSession: "shared" | "separate" | "repair" | null;
  #decisionSessionIndexWasMissing = false;
  // Whether job_ends holds every job (job-ends.ts): once it does, it always will.
  #jobEndsReady: boolean;
  /// Where archived threads (and sessions' transcript copies) are written.
  readonly #archiveDir: string;
  /// Removed on close: an in-memory store's archive.
  readonly #temp: string | null;
  #listeners: ((change: StoreChange) => void)[] = [];
  #workspaceListeners = new Set<() => void>();
  #statements = new Map<string, StatementSync>();
  #inUsePathsCache: { dataVersion: number; totalChanges: number; rows: readonly InUseSessionPath[] } | null = null;
  /// Ask for the old members of a session to be prepared without delaying a synchronous notification.
  requestSessionChat: ((session: string) => void) | null = null;
  /// Request bounded preparation while a synchronous caller keeps its immediate answer for an old session.
  requestLatestThread: ((session: string) => void) | null = null;
  /// Wait for a missing older decision-session lookup without scanning the source on the calling thread.
  waitForDecisionSessions: (() => Promise<boolean>) | null = null;
  /// How many times the decision checks or the archive policy were written in this process (decisionsVersion).
  #decisions = 0;
  /// Hand-written title changes in this process, for requests that must not overwrite a later rename.
  #titleRevisions = new Map<number, number>();
  /// The running turns that said they wait (`declareTurn`): one leaving its wait is told as its session's change too.
  #waited = new Set<string>();
  #hasPasswordRequests: boolean;
  #profileStatusFlushers = new Set<() => void>();

  /// Its time: what the rows say things happened at (a TestClock in tests).
  readonly clock: Clock.Clock;

  private constructor(db: DatabaseSync, archiveDir: string, temp: string | null, clock: Clock.Clock, backfillPriority: SharedArrayBuffer) {
    this.db = db;
    this.#effortsIndex = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'sessions_efforts'").get() !== undefined;
    this.#hasPasswordRequests = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'password_requests'").get() !== undefined;
    this.#legacySaid = hasLegacySaid(db);
    this.#legacyAgent = hasLegacyAgent(db);
    this.#legacyLoginCards = hasLegacyLoginCards(db);
    this.#legacyArchivePolicy = hasLegacyArchivePolicy(db);
    this.#jobEndsReady = jobEndsReady(db);
    this.#legacyDecisionTime = hasLegacyDecisionTime(db);
    this.#legacyDecisionSession = db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='decision_checks_session'").get()
      ? null : hasSharedDecisionSession(db) ? "shared" : hasLegacyDecisionSession(db) ? "separate"
        : hasDecisionSessionRepair(db) ? "repair" : null;
    this.backfillPriority = backfillPriority;
    this.clock = clock;
    this.#archiveDir = archiveDir;
    this.#temp = temp;
    // Chats published as snapshots (gone with public sharing): what a station from before kept of them.
    if (temp === null) rmSync(join(dirname(archiveDir), "published"), { recursive: true, force: true }); // sync: once, as the store opens, before the station serves
  }

  /// Opens the store at `path` (":memory:" for one of its own); archived threads go to `archive`, else `archive/`
  /// beside the database. One of version 12 is brought up to this one (#upgradeFrom12); one of another is refused.
  static open(path: string, archive: string | null = null, clock: Clock.Clock = liveClock): Store {
    const memory = path === ":memory:";
    if (!memory) mkdirSync(dirname(path), { recursive: true }); // sync: once, as the store opens
    // Busy for a moment (another process reading, the WAL recovered after a crash): waited for, from the first statement.
    // On the main thread, what takes long is said (timed.ts).
    const priority = new Int32Array(new SharedArrayBuffer(8));
    const db = timed(new DatabaseSync(path, { timeout: 5000 }), undefined, undefined, priority);
    let from = SCHEMA_VERSION;
    let hasTables = false;
    try {
      // A commit waits for the log's write, not for the disk: what the last moments before a power cut wrote may be lost,
      // the database never damaged (WAL). Each live step of an agent commits a few times; with each its own flush to
      // disk, a machine short of memory and disk time held the main thread on them.
      db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
      // What this connection reads stays in its own memory (CACHE_KIB), not SQLite's 2 MB: on a machine short of memory
      // the system's file cache is the first to go, and each page read again from the disk there took some 50 ms (a station,
      // 2026-10-25: the main thread read 1,700 pages in six minutes, some of them six times over). This connection
      // writes alone, so what it keeps stays good across the readers' reads.
      // The log (the WAL) is written into the database off the main thread, by a reader (read/pool.ts `checkpoint`).
      // Left to SQLite, this connection did it itself at every thousandth page: one commit held every device for the
      // 6 s that took on a station (2026-10-25). Here only if the readers' fall behind, at WAL_PAGES.
      db.exec(`PRAGMA cache_size = -${CACHE_KIB}; PRAGMA wal_autocheckpoint = ${WAL_PAGES};`);
      // The log's file cut back to WAL_KEEP_BYTES each time it is written into the database from its start: SQLite keeps
      // it at the most it ever grew to otherwise, 520 MB on a station (2026-11-03) with 1 GB of its disk left.
      db.exec(`PRAGMA journal_size_limit = ${WAL_KEEP_BYTES};`);
      hasTables = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sessions'").get() !== undefined;
      if (hasTables) {
        from = (db.prepare("PRAGMA user_version").get() as Json).user_version;
        if (from !== SCHEMA_VERSION && from !== 12) {
          throw new Error(`${path} has schema version ${from}; this station uses ${SCHEMA_VERSION}. Move its data by hand, or move it aside.`);
        }
      }
      db.exec(SCHEMA);
      installDecisionTimeIndex(db, true);
      installDecisionSessionIndex(db);
      installPeopleSinceIndex(db);
      installClosedCardsIndex(db);
      addEditIndex(db);
      addArchiveColumns(db);
      addRuntimeSessionRuntime(db);
      addThreadIndexes(db);
      addLetterColumn(db);
      addClientColumn(db);
      addAutoTitleColumns(db);
      addThreadLinksColumn(db);
      addDefaultHidden(db);
      addProgressLastPost(db);
      addWatchColumn(db);
      installActiveWatches(db);
      installOtherActiveJobs(db);
      installJobEnds(db);
      installUsageFilesSession(db);
      installRemoteQueueIndex(db);
      addQueueColumns(db);
      addSizeColumn(db);
      addSmallJobColumn(db);
      addJobRanAtColumn(db);
      installJobWorkloadEnded(db);
      if (jobWorkloadEndedReady(db)) retireJobEndedTime(db);
      else installJobEndedTime(db);
      installTurnWorkloadEnded(db);
      addWaitWatchColumn(db);
      addWorkspaceColumns(db);
      addConvColumn(db);
      installArchivePolicyIndex(db);
      addOpenerTitle(db);
      addLedColumn(db);
      addLeftColumn(db);
      addShareThreadColumn(db);
      addProjectColumns(db);
      addDeferredFileColumns(db);
      addCloudArchive(db);
      addUsageColumns(db);
      installUsageSpan(db);
      addUsageTotals(db);
      if (!hasCompactUsage(db)) addUsageCompactions(db);
      installUsageCompactions(db);
      installUsage15m(db, clock.currentTimeMillisUnsafe());
      installUsage15mGen(db);
      installUsageCache(db, clock.currentTimeMillisUnsafe());
      installProfileHours(db);
      installIncrementalUsageTotals(db);
      usage.installUsageCounter(db, clock.currentTimeMillisUnsafe());
      installRemoteRuns(db);
      addListState(db);
      addLetters(db);
      installAttachmentChanges(db);
      installAgentWriters(db);
      installPostBlocks(db);
      installWorkspaceActivity(db);
      installRecoverWaits(db);
      installSessionCounts(db);
      installSessionListIndex(db);
      installSessionBindingsIndex(db);
      installArchiveMarkIndex(db);
      installSessionUpJobs(db);
      installWorkspaceUpJobs(db);
      installJobNameFirst(db);
      addCardOutcomes(db);
      installUsageChatStats(db);
      addSessionTurns(db);
      addSessionWork(db, clock.currentTimeMillisUnsafe());
      addPendingCards(db);
      addPendingSystemCards(db);
      addTellIndexes(db);
      installSaidState(db);
      installArchiveLast(db);
      installWidgetSources(db);
      installCcAndSessionChatIndexes(db);
      installLatestThreadIndex(db);
      installCardPosts(db);
      renameOwnChats(db, (t) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t) !== undefined);
      repairConversations(db);
    } catch (e) {
      db.close();
      throw e;
    }
    let store: Store;
    if (archive !== null) store = new Store(db, archive, null, clock, priority.buffer as SharedArrayBuffer);
    else if (memory) {
      const dir = join(tmpdir(), `stillfail-archive-${randomBytes(8).toString("hex")}`);
      mkdirSync(dir, { recursive: true }); // sync: a store in memory (the tests'), as it opens
      store = new Store(db, dir, dir, clock, priority.buffer as SharedArrayBuffer);
    } else store = new Store(db, join(dirname(path), "archive"), null, clock, priority.buffer as SharedArrayBuffer);
    try {
      if (from === 12) store.#upgradeFrom12();
      // Written only where it changes: a database already at this version is opened without taking the write lock, which
      // another process (the station before, its backfills) may hold past the busy timeout.
      if (!hasTables || from !== SCHEMA_VERSION) db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      // (read once here, so that a turn asks nothing of it unless its session has one)
      for (const r of db.prepare("SELECT session FROM moved_notes WHERE told_at IS NULL").all() as { session: string }[]) store.#movedUntold.add(r.session);
    } catch (e) {
      db.close();
      throw e;
    }
    return store;
  }

  /// Now, by its clock.
  now(): number {
    return this.clock.currentTimeMillisUnsafe();
  }

  /// Closes the database (and removes an in-memory store's archive): the Rust's drop.
  /// Flushes any coalesced profile status writes first; if flushing fails, throws and leaves the connection open so
  /// queued writes are not silently dropped and closing can be retried once the failure clears.
  close(): void {
    this.#flushProfileStatus();
    this.db.close();
    if (this.#temp !== null) rmSync(this.#temp, { recursive: true, force: true }); // sync: a test's store in memory only
  }

  /// Registers a flusher invoked before reading `profile_status` / `profile_quota_hours` or closing the store so
  /// coalesced writes stay linearizable for direct store readers. Returns an unregister function.
  onBeforeProfileStatusRead(flush: () => void): () => void {
    this.#profileStatusFlushers.add(flush);
    return () => {
      this.#profileStatusFlushers.delete(flush);
    };
  }

  #flushProfileStatus(): void {
    if (this.#profileStatusFlushers.size === 0 || this.db.isTransaction) return;
    for (const flush of [...this.#profileStatusFlushers]) flush();
  }

  /// Hears what changes from now on; the function returned stops it.
  subscribe(listener: (change: StoreChange) => void): () => void {
    this.#listeners.push(listener);
    return () => {
      this.#listeners = this.#listeners.filter((l) => l !== listener);
    };
  }

  /// Tells internal workers when session ownership changes, after the database write has committed.
  onSessionWorkspaceChange(listener: () => void): () => void {
    this.#workspaceListeners.add(listener);
    return () => { this.#workspaceListeners.delete(listener); };
  }

  #sessionWorkspaceChanged(): void {
    for (const listener of this.#workspaceListeners) {
      try { listener(); }
      catch (error) { console.error("session workspace listener:", error); }
    }
  }

  /// Where archived threads and transcript copies go (`threads/`, `transcripts/`).
  archiveDir(): string {
    return this.#archiveDir;
  }

  /// What another writer of the database wrote, told those who follow the store as its own writes are (mesh/served.ts:
  /// the marks the reader writes for a device).
  told(changes: Changes): void {
    this.#send(changes);
  }

  #send(changes: Changes): void {
    const listeners = this.#listeners;
    for (const change of changes) {
      for (const l of listeners) {
        try {
          l(change);
        } catch (e) {
          // A follower failing must not undo what was written, nor keep the others from hearing it.
          console.error("store listener:", e);
        }
      }
    }
  }

  /// Store::with: runs `run`, then tells what it says changed (also when it failed part way, as the Rust does).
  #with<T>(run: (changes: Changes) => T): T {
    const changes: Changes = [];
    try {
      return run(changes);
    } finally {
      this.#send(changes);
    }
  }

  /// A transaction that writes, committed when `run` returns, rolled back when it throws: it takes the database's writing
  /// from its start, waiting its turn as long as busy_timeout says, unless tryWrite asks to retry elsewhere. Begun
  /// deferred (rusqlite's transaction()), it read
  /// first and took the writing at its first write: where the station's other writers (the usage worker's backfills, a
  /// reader's checkpoint) had written meanwhile, SQLite refused it at once, no wait ("database is locked": a person's
  /// message not sent, on a station 2026-11-03, while the usage worker filled its statistics).
  #tx<T>(run: () => T, tryWrite = false): T {
    if (tryWrite) {
      const timeout = Number(this.db.prepare("PRAGMA busy_timeout").get()!.timeout);
      this.db.exec("PRAGMA busy_timeout=0");
      let begun = false;
      try {
        try { this.db.exec("BEGIN IMMEDIATE"); begun = true; }
        catch (error) {
          const code = (error as { errcode?: number }).errcode;
          if (code !== undefined && [5, 6].includes(code & 255)) throw new MessageWriteBusy();
          throw error;
        }
      } finally {
        try { this.db.exec(`PRAGMA busy_timeout=${timeout}`); }
        catch (error) { if (begun) { try { this.db.exec("ROLLBACK"); } catch {} } throw error; }
      }
    } else this.db.exec("BEGIN IMMEDIATE");
    let result: T;
    try {
      result = run();
    } catch (e) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Already rolled back by SQLite.
      }
      throw e;
    }
    this.db.exec("COMMIT");
    return result;
  }

  /// Background queue work yields when a different connection has the write lock, including while installing its guard.
  #tryNow<T>(run: () => T): T {
    const timeout = Number(this.db.prepare("PRAGMA busy_timeout").get()!.timeout);
    this.db.exec("PRAGMA busy_timeout=0");
    try { return run(); }
    catch (error) {
      const code = (error as { errcode?: number }).errcode;
      if (code !== undefined && [5, 6].includes(code & 255)) throw new MessageWriteBusy();
      throw error;
    } finally { this.db.exec(`PRAGMA busy_timeout=${timeout}`); }
  }

  static readonly STATEMENT_CACHE_LIMIT = 512;

  get statementCacheSize(): number {
    return this.#statements.size;
  }

  prepareCached(sql: string): StatementSync {
    return this.#stmt(sql);
  }

  #stmt(sql: string): StatementSync {
    let s = this.#statements.get(sql);
    if (s !== undefined) {
      // LRU refresh: move accessed statement to most-recently-used tail.
      this.#statements.delete(sql);
      this.#statements.set(sql, s);
      return s;
    }
    s = this.db.prepare(sql);
    if (this.#statements.size >= Store.STATEMENT_CACHE_LIMIT) {
      const oldest = this.#statements.keys().next().value;
      if (oldest !== undefined) this.#statements.delete(oldest);
    }
    this.#statements.set(sql, s);
    return s;
  }
  #one(sql: string, ...args: Arg[]): Json | undefined {
    return this.#stmt(sql).get(...args);
  }
  #all(sql: string, ...args: Arg[]): Json[] {
    return this.#stmt(sql).all(...args);
  }
  #active(sql: string, before: string, ...args: Arg[]): Json[] {
    try { return this.#all(sql, ...args); }
    catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (!message.includes("no such table: active_watch_jobs") && !message.includes("no such table: active_other_jobs")
        && !message.includes("no such index: active_other_remote_jobs")) throw error;
      if (sql === REMOTE_QUEUE_JOBS && message.includes("no such index: active_other_remote_jobs")
        && activeRemoteJobsAvailable(this.db)) return this.#all(REMOTE_QUEUE_PREPARED, ...args);
      return this.#all(before, ...args);
    }
  }
  /// How many rows it changed.
  #run(sql: string, ...args: Arg[]): number {
    return Number(this.#stmt(sql).run(...args).changes);
  }

  /// Announces a change the station keeps outside the database (e.g. a runtime process ending).
  notify(session: string): void {
    this.#send([{ type: "session", key: session }]);
  }

  // ── sessions ──

  getSession(key: string): SessionRow | null {
    const r = this.#one("SELECT s.*, CASE WHEN s.compactions > 0 THEN (SELECT times FROM session_compactions WHERE session = s.key) END AS compaction_times FROM sessions s WHERE s.key = ?", key);
    return r ? toSession(r) : null;
  }

  /// The sessions of `keys` that there are, read in one statement.
  sessionsOf(keys: readonly string[]): SessionRow[] {
    if (keys.length === 0) return [];
    return this.#all("SELECT s.*, CASE WHEN s.compactions > 0 THEN (SELECT times FROM session_compactions WHERE session = s.key) END AS compaction_times FROM sessions s WHERE s.key IN (SELECT value FROM json_each(?))", JSON.stringify(keys)).map(toSession);
  }

  /// A session's workspace (null: the home one's), undefined where there is no such session: asked for each change
  /// told to each viewer (api/seen.ts), so kept in memory once read. It changes only as the session is made, moved with
  /// its workspace (`setSessionsWs`) or deleted, each of which forgets it here; read inside a transaction, it is not
  /// kept (the transaction may still be undone).
  sessionWs(key: string): string | null | undefined {
    if (this.#wsOf.has(key)) return this.#wsOf.get(key)!;
    const r = this.#one("SELECT ws FROM sessions WHERE key = ?", key);
    if (r === undefined) return undefined;
    const ws = (r.ws as string | null) ?? null;
    if (!this.db.isTransaction) this.#wsOf.set(key, ws);
    return ws;
  }
  readonly #wsOf = new Map<string, string | null>();

  /// The session a tool call's bearer token names (each MCP call asks): kept in memory once read, as a session's token
  /// is given as it is made and never changed; forgotten as the session is deleted.
  sessionKeyByToken(token: string): string | null {
    const kept = this.#tokenKey.get(token);
    if (kept !== undefined) return kept;
    const r = this.#one("SELECT key FROM sessions WHERE token = ?", token);
    if (r === undefined) return null;
    if (!this.db.isTransaction) this.#tokenKey.set(token, r.key as string);
    return r.key as string;
  }
  readonly #tokenKey = new Map<string, string>();

  sessionByToken(token: string): SessionRow | null {
    const r = this.#one("SELECT s.*, CASE WHEN s.compactions > 0 THEN (SELECT times FROM session_compactions WHERE session = s.key) END AS compaction_times FROM sessions s WHERE s.token = ?", token);
    return r ? toSession(r) : null;
  }

  /// A page of archived workspaces, longest archived first. `through` is a time inclusive, or the last row included in
  /// a snapshot; `after` resumes past the previous page, even when several workspaces were archived at the same time.
  archivedSessions(after: ArchivedWorkspace | null = null, through: number | ArchivedWorkspace | null = null): ArchivedWorkspace[] {
    let sql = "SELECT key, archived_at FROM sessions INDEXED BY sessions_put_away WHERE archived_at IS NOT NULL";
    const args: Arg[] = [];
    if (typeof through === "number") { sql += " AND archived_at <= ?"; args.push(through); }
    else if (through !== null) { sql += " AND (archived_at, key) <= (?, ?)"; args.push(through.archivedAt, through.key); }
    if (after !== null) { sql += " AND (archived_at, key) > (?, ?)"; args.push(after.archivedAt, after.key); }
    return this.#all(`${sql} ORDER BY archived_at, key LIMIT ${ARCHIVED_WORKSPACE_BATCH}`, ...args)
      .map((r) => ({ key: r.key, archivedAt: r.archived_at }));
  }

  /// The latest archived workspace when a low-disk cleanup began, so newly archived work does not extend that sweep.
  lastArchivedSession(): ArchivedWorkspace | null {
    const r = this.#one("SELECT key, archived_at FROM sessions INDEXED BY sessions_put_away WHERE archived_at IS NOT NULL ORDER BY archived_at DESC, key DESC LIMIT 1");
    return r ? { key: r.key, archivedAt: r.archived_at } : null;
  }

  /// The first archive after a time, when a timed cleanup should next wake.
  nextArchivedAt(after: number): number | null {
    return this.#one("SELECT archived_at FROM sessions INDEXED BY sessions_put_away WHERE archived_at > ? ORDER BY archived_at, key LIMIT 1", after)?.archived_at ?? null;
  }

  /// A bounded page of idle unarchived, non-running sessions with `last_active_at <= through`, oldest activity first,
  /// using the `sessions_live` partial index (avoids scanning `LIVE_SESSIONS`).
  idleUnarchivedSessions(
    after: { lastActiveAt: number; key: string } | null = null,
    through: number,
    limit = IDLE_UNARCHIVED_BATCH,
  ): IdleUnarchivedSession[] {
    let sql = "SELECT key, workspace, last_active_at FROM sessions INDEXED BY sessions_live WHERE archived_at IS NULL AND running = 0 AND last_active_at <= ?";
    const args: Arg[] = [through];
    if (after !== null) {
      sql += " AND last_active_at >= ? AND (last_active_at > ? OR key > ?)";
      args.push(after.lastActiveAt, after.lastActiveAt, after.key);
    }
    args.push(limit);
    return this.#all(`${sql} ORDER BY last_active_at ASC, key ASC LIMIT ?`, ...args)
      .map((r) => ({ key: r.key, workspace: r.workspace, lastActiveAt: r.last_active_at }));
  }

  /// Every session, most recently active first.
  listSessions(): SessionRow[] {
    return this.#all("SELECT * FROM sessions ORDER BY last_active_at DESC").map(toSession);
  }

  /// The sessions shown (not archived), the latest active first: what the station's own periodic work goes over. The
  /// archived only grow with time; each is looked at again as it is shown.
  liveSessions(): SessionRow[] {
    return this.#all(LIVE_SESSIONS).map(toSession);
  }

  /// Waits needing recovery, or null while an older store is still being prepared in the background.
  recoveryWaits(): { row: SessionRow; refill: boolean }[] | null {
    if (!recoverWaitsReady(this.db)) return null;
    return this.#all(RECOVER_WAITS).map((r) => ({
      row: toSession(r), refill: r.recovery_outcome === "failed" && typeof r.recovery_detail === "string" && r.recovery_detail.startsWith("rate_limit:"),
    }));
  }

  /// Whether a live recorded wait is still within its awake interval; null while an older lookup is being prepared.
  awakeWait(now: number, lingerMs: number): boolean | null {
    if (!recoverWaitsReady(this.db)) return null;
    if (awakeWaitsReady(this.db) && exactAwakeTime(now, lingerMs)) {
      const state = this.#one(AWAKE_WAIT_STATUS, now - lingerMs)!;
      if (state.uncertain === 0) return state.awake === 1;
    }
    return this.#all(RECOVER_AWAKE_WAITS).some((r) => now < r.ended_at + (r.wait_seconds ?? 0) * 1000 + lingerMs);
  }

  /// The sessions running a turn now (archived ones too).
  runningSessions(): SessionRow[] {
    return this.#all(RUNNING_SESSIONS).map(toSession);
  }

  /// The sessions in use: shown, or running a turn (one archived while at work too).
  sessionsInUse(): SessionRow[] {
    const live = this.liveSessions();
    const keys = new Set(live.map((s) => s.key));
    return [...live, ...this.runningSessions().filter((s) => !keys.has(s.key))];
  }

  /// Lightweight `(key, workspace, cwd)` projection of in-use sessions (live or running), cached across repeated
  /// cold-room checks while neither this connection nor another writer mutates the database, and preserving array
  /// identity when unrelated tables change so callers can retain derived path indexes.
  inUseSessionPaths(): readonly InUseSessionPath[] {
    const dv = (this.#stmt("PRAGMA data_version").get() as { data_version: number }).data_version;
    const tc = (this.#stmt("SELECT total_changes() AS n").get() as { n: number }).n;
    const cached = this.#inUsePathsCache;
    if (cached !== null && cached.dataVersion === dv && cached.totalChanges === tc) return cached.rows;
    const raw = this.#all(IN_USE_SESSION_PATHS);
    if (cached !== null && cached.rows.length === raw.length) {
      let same = true;
      for (let i = 0; i < raw.length; i++) {
        const prev = cached.rows[i]!;
        const r = raw[i]!;
        if (prev.key !== r.key || prev.workspace !== r.workspace || prev.cwd !== (r.cwd ?? null)) {
          same = false;
          break;
        }
      }
      if (same) {
        cached.dataVersion = dv;
        cached.totalChanges = tc;
        return cached.rows;
      }
    }
    const rows: InUseSessionPath[] = raw.map((r) => ({
      key: r.key as string,
      workspace: r.workspace as string,
      cwd: (r.cwd as string | null) ?? null,
    }));
    this.#inUsePathsCache = { dataVersion: dv, totalChanges: tc, rows };
    return rows;
  }

  /// How many sessions each connect has, including archived ones. A viewer's count seeks only their workspace; null
  /// asks for the whole station (including the pre-workspace rows).
  sessionCounts(viewer: InWorkspace | null = null): { connect: string; ws: string | null; n: number }[] {
    this.db.exec("SAVEPOINT session_counts");
    try {
      if (!sessionCountsReady(this.db)) throw new Error("session counts are not ready");
      const rows = viewer === null ? this.#all(SESSION_COUNTS)
        : this.#all(viewer.home === false ? SESSION_COUNTS_VISIBLE : SESSION_COUNTS_HOME, viewer.workspace);
      return rows.map((r) => ({ connect: r.connect, ws: r.ws ?? null, n: r.n }));
    } finally { this.db.exec("RELEASE session_counts"); }
  }

  /// Only the totals an overview will show: one per visible workspace and one per displayed connection. The scope and
  /// connection counts share one snapshot, even while another connection changes sessions.
  overviewSessionCounts(viewer: InWorkspace, connects: readonly unknown[]): { total: number; byConnect: Map<string, number> } | null {
    this.db.exec("SAVEPOINT overview_session_counts");
    try {
      if (!sessionCountsReady(this.db)) return null;
      const scopes: [number, string][] = [[1, viewer.workspace]];
      if (viewer.home !== false) scopes.push([0, ""]);
      const total = scopes.reduce((n, [kind, ws]) => n + (this.#one(SESSION_COUNT_TOTAL, kind, ws)?.n ?? 0), 0);
      const byConnect = new Map<string, number>();
      for (const connect of connects) {
        if (typeof connect !== "string" || byConnect.has(connect)) continue;
        byConnect.set(connect, scopes.reduce((n, [kind, ws]) => n + (this.#one(SESSION_COUNT_CONNECT, kind, ws, connect)?.n ?? 0), 0));
      }
      return { total, byConnect };
    } finally { this.db.exec("RELEASE overview_session_counts"); }
  }

  /// Whether any session runs a turn now.
  anyRunning(): boolean {
    return this.#one(ANY_RUNNING) !== undefined;
  }

  /// Says the sessions of workspace `from` (null: those that say none, the home one's) are `to`'s (null: the home
  /// one's): when the station's home workspace changes.
  setSessionsWs(from: string | null, to: string | null): void {
    this.#with((changes) => {
      const keys = (from === null ? this.#all("SELECT key FROM sessions WHERE ws IS NULL") : this.#all("SELECT key FROM sessions WHERE ws = ?", from)).map((r) => r.key as string);
      if (from === null) this.#run("UPDATE sessions SET ws = ? WHERE ws IS NULL", to);
      else this.#run("UPDATE sessions SET ws = ? WHERE ws = ?", to, from);
      this.#wsOf.clear();
      // The calls of the sessions gone before them were `from`'s as well: the whole workspace's go.
      moveUsage15m(this.db, from ?? "", to ?? "");
      moveUsageCache(this.db, from ?? "", to ?? "");
      for (const key of keys) changes.push({ type: "session", key });
      if (keys.length > 0 && from !== to) this.#sessionWorkspaceChanged();
    });
  }

  insertSession(s: NewSession, onCreated?: () => void): void {
    s = { ...s, connect: ownName(s.connect), ...(s.runtime === "acp" ? { profilePinned: true, profiles: [s.profile] } : {}) };
    const list = s.profiles !== undefined ? (s.profiles && s.profiles.length > 0 ? s.profiles : null) : (s.profilePinned ? [s.profile] : null);
    // Pinned to a pool of one unless told it is not (a session on another account, borrowed while that one was off).
    const pinned = list !== null ? list.length === 1 && s.profilePinned !== false : (s.profilePinned ?? false);
    const sub = typeof s.createdBySub === "string" && s.createdBySub.trim() !== "" ? s.createdBySub.trim() : null;
    const emailLower = typeof s.createdBy === "string" && s.createdBy.trim() !== "" ? s.createdBy.trim().toLowerCase() : null;
    this.#with((changes) => {
      const insert = () => {
        this.#run(
          `INSERT INTO sessions (key, connect, scope, title, created_by, runtime, profile, profile_pinned, profiles, model, effort, workspace, cwd, runtime_session_id, token, created_at, last_active_at, told_notes, fast, ws, context, speed, tui)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          s.key, s.connect, s.scope ?? "thread", s.title ?? null, s.createdBy ?? null, s.runtime, s.profile, flag(pinned), list !== null ? JSON.stringify(list) : null,
          s.model ?? null, s.effort ?? null, s.workspace, s.cwd ?? null, s.runtimeSessionId ?? null, s.token, s.createdAt, s.lastActiveAt,
          // A new session begins with today's instructions: no note is news to it.
          s.toldNotes ?? latestNote(), optFlag(s.fast), s.ws ?? null, s.context ?? null, s.speed ?? null, flag(s.tui === true),
        );
        onCreated?.();
        if (sub !== null) {
          this.#run("INSERT OR REPLACE INTO session_creators (session_key, email_lower, sub) VALUES (?1, ?2, ?3)", s.key, emailLower, sub);
        }
      };
      if (onCreated) this.#tx(insert);
      else insert();
      changes.push({ type: "session", key: s.key });
      this.#sessionWorkspaceChanged();
    });
  }

  /// Moves a session to another profile (its transcripts are shared by its runtime's profiles); `pinned` keeps it to one,
  /// `profiles` to a chosen set (null: all of them).
  setSessionProfile(key: string, profile: string, pinned: boolean, profiles?: string[] | null): void {
    const list = profiles !== undefined ? (profiles && profiles.length > 0 ? profiles : null) : (pinned ? [profile] : null);
    this.#updateSession(key, "UPDATE sessions SET profile = ?1, profile_pinned = ?2, profiles = ?3 WHERE key = ?4", profile, flag(pinned), list !== null ? JSON.stringify(list) : null, key);
  }

  /// A runtime change is one setting: readers must never see a runtime paired with another's profile or model.
  setSessionRuntime(key: string, runtime: string, profile: string, pinned: boolean, model: string | null, effort: string | null, fast: boolean | null, context: number | null, profiles?: string[] | null, resetTranscript = false): void {
    const list = profiles !== undefined ? (profiles && profiles.length > 0 ? profiles : null) : (pinned ? [profile] : null);
    // Before this field existed a station with the ordered index could already have changed runtime. Its first
    // transcript recovers the original. Without the index no older station could have made such a change.
    const first = hasRuntimeOrderIndex(this.db)
      ? "(SELECT runtime FROM runtime_sessions INDEXED BY runtime_sessions_ordered WHERE session_key = ?9 ORDER BY at, rowid LIMIT 1), " : "";
    const reset = resetTranscript ? ", runtime_session_id = NULL, compactions = NULL, context_before = NULL" : "";
    this.#with((changes) => {
      this.#run(`UPDATE sessions SET original_runtime = COALESCE(original_runtime, ${first}runtime), runtime = ?1, profile = ?2, profile_pinned = ?3, profiles = ?4, model = ?5, effort = ?6, fast = ?7, speed = NULL, tui = NULL, context = ?8${reset} WHERE key = ?9`, runtime, profile, flag(pinned), list !== null ? JSON.stringify(list) : null, model, effort, optFlag(fast), context, key);
      if (resetTranscript) this.#run("DELETE FROM session_compactions WHERE session = ?", key);
      changes.push({ type: "session", key });
    });
  }

  /// A session's model and effort from its next start on (null: the runtime's default).
  setSessionModel(key: string, model: string | null, effort: string | null): void {
    this.#updateSession(key, "UPDATE sessions SET model = ?1, effort = ?2 WHERE key = ?3", model, effort, key);
  }

  setSessionFast(key: string, fast: boolean | null): void {
    this.#updateSession(key, "UPDATE sessions SET fast = ?1, speed = NULL WHERE key = ?2", optFlag(fast), key);
  }

  /// The most context it runs with from its next start on (null: the model's whole window).
  setSessionContext(key: string, context: number | null): void {
    this.#updateSession(key, "UPDATE sessions SET context = ?1 WHERE key = ?2", context, key);
  }

  /// The most context it ran with while what it holds is over its new most, until compacted (0: the model's whole
  /// window; null: none over).
  setSessionContextBefore(key: string, before: number | null): void {
    this.#updateSession(key, "UPDATE sessions SET context_before = ?1 WHERE key = ?2", before, key);
  }

  /// Its runtime session compacted its context once more (on its own or by hand).
  noteCompacted(key: string, at?: number): void {
    this.#with((changes) => {
      const ts = Math.round(at ?? wall.now());
      if (recordSessionCompaction(this.db, key, ts)) {
        changes.push({ type: "session", key });
      }
    });
  }

  /// Whether it goes on afresh once its prompt cache is over (null: as the station is set).
  setSessionAfresh(key: string, afresh: boolean | null): void {
    this.#updateSession(key, "UPDATE sessions SET afresh = ?1 WHERE key = ?2", optFlag(afresh), key);
  }

  setSessionTui(key: string, tui: boolean): void {
    this.#updateSession(key, "UPDATE sessions SET tui = ?1 WHERE key = ?2", flag(tui), key);
  }

  setSessionSpeed(key: string, speed: ModelSpeed | null): void {
    this.#updateSession(key, "UPDATE sessions SET speed = ?1, fast = CASE WHEN ?1 IS NULL THEN NULL WHEN ?1 = 'standard' THEN 0 ELSE 1 END WHERE key = ?2", speed, key);
  }

  codexSessionSpeed(thread: string): ModelSpeed | null {
    const r = this.#one("SELECT speed FROM sessions WHERE runtime = 'codex' AND runtime_session_id = ?", thread);
    return modelSpeed(r?.speed);
  }

  codexSessionFast(thread: string): boolean | null {
    const r = this.#one("SELECT fast FROM sessions WHERE runtime = 'codex' AND runtime_session_id = ?", thread);
    return r === undefined || r.fast === null ? null : r.fast !== 0;
  }

  setTitle(key: string, title: string | null): void {
    this.#updateSession(key, "UPDATE sessions SET title = ?1 WHERE key = ?2", title, key);
  }

  /// null: none now (its context cleared by hand); those it ran in stay in `runtime_sessions`. Where its context stands
  /// changes with it (read/usage.ts `usageNow`), and how often it compacted counts afresh with another.
  setRuntimeSessionId(key: string, id: string | null): void {
    this.#with((changes) => {
      this.#run("DELETE FROM session_compactions WHERE session = ?2 AND EXISTS (SELECT 1 FROM sessions WHERE key = ?2 AND runtime_session_id IS NOT ?1)", id, key);
      this.#run("UPDATE sessions SET compactions = CASE WHEN runtime_session_id IS ?1 THEN compactions ELSE NULL END, runtime_session_id = ?1 WHERE key = ?2", id, key);
      changes.push({ type: "session", key }, { type: "conversation", key });
    });
  }

  /// When the conversation session `key` goes on with began: its runtime session's first record (`ranIn`), 0 where it
  /// has none (one from before they were recorded); null: none now (its context cleared, or never started).
  conversationSince(key: string): number | null {
    const r = this.#one("SELECT s.runtime_session_id AS id, r.at AS at FROM sessions s LEFT JOIN runtime_sessions r ON r.session_key = s.key AND r.id = s.runtime_session_id WHERE s.key = ?", key);
    if (r === undefined || r.id === null) return null;
    return r.at ?? 0;
  }

  /// How many entries the session's transcript has, as just read (sessions/live.ts): its summary says it from then on.
  /// Not a change of the session (nothing is told for it): the summary told next carries it.
  setTranscriptLength(key: string, n: number): void {
    this.setTranscriptLengths(new Map([[key, n]]));
  }

  /// Several sessions' (`setTranscriptLength`), in one atomic statement. `tryWrite`: fail at once with
  /// `MessageWriteBusy` instead of waiting on SQLite's `busy_timeout`, so coalesced background flushes
  /// (`Hub.writeLengths`) never hold the main thread behind another process's write lock.
  setTranscriptLengths(lengths: ReadonlyMap<string, number>, tryWrite = false): void {
    if (lengths.size === 0) return;
    const entries = [...lengths.entries()];
    const write = () => {
      if (entries.length === 1) {
        const [key, n] = entries[0]!;
        this.#run("INSERT INTO transcript_lengths (session, n) VALUES (?1, ?2) ON CONFLICT (session) DO UPDATE SET n = excluded.n", key, n);
        return;
      }
      this.#run(
        "INSERT INTO transcript_lengths (session, n) SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?1) WHERE true ON CONFLICT (session) DO UPDATE SET n = excluded.n",
        JSON.stringify(entries),
      );
    };
    if (tryWrite) this.#tryNow(write);
    else write();
  }

  /// What a session's calls used, as just counted (usage/module.ts): its summary says it from then on. While it works
  /// its stream tells each change and the summary told next carries it; at rest (the count of its last turn comes in
  /// after it ended) the change is the session's, told as one unless `quiet`.
  setSessionUsage(key: string, usage: Json, quiet = false): void {
    const json = JSON.stringify(usage);
    if (this.#one("SELECT usage FROM session_usage WHERE session = ?", key)?.usage === json) return;
    const session = this.getSession(key);
    if (session === null) return;
    this.#with((changes) => {
      this.#run("INSERT INTO session_usage (session, usage) VALUES (?1, ?2) ON CONFLICT (session) DO UPDATE SET usage = excluded.usage", key, json);
      if (!quiet && !session.running) changes.push({ type: "session", key });
    });
  }

  /// The builds the devices a lock here names said, as kept (mesh/device-builds.ts): each device's id, highest build
  /// (-1: none said) and when it was last seen (unix seconds).
  deviceBuilds(): { id: string; build: number; at: number }[] {
    return this.#all("SELECT id, build, at FROM device_builds").map((r) => ({ id: String(r.id), build: Number(r.build), at: Number(r.at) }));
  }

  /// A device's build and when it was last seen, kept (mesh/device-builds.ts writes it only as one or the other moved on).
  putDeviceBuild(id: string, build: number, at: number): void {
    this.#run("INSERT INTO device_builds (id, build, at) VALUES (?1, ?2, ?3) ON CONFLICT (id) DO UPDATE SET build = excluded.build, at = excluded.at", id, build, at);
  }

  /// The models `sub` starred in workspace `ws` as kept (api/routes/stars.ts), as JSON; null before any.
  modelStars(ws: string, sub: string): string | null {
    const row = this.#one("SELECT stars FROM model_stars WHERE ws = ?1 AND sub = ?2", ws, sub);
    return row === undefined || row === null ? null : String(row.stars);
  }

  /// The models `sub` starred in workspace `ws`, kept as `stars` (JSON).
  putModelStars(ws: string, sub: string, stars: string): void {
    this.#run("INSERT INTO model_stars (ws, sub, stars) VALUES (?1, ?2, ?3) ON CONFLICT (ws, sub) DO UPDATE SET stars = excluded.stars", ws, sub, stars);
  }

  /// How `sub`'s agents in workspace `ws` are asked for progress as kept (api/routes/progress.ts), as JSON; null before any.
  progressPrefs(ws: string, sub: string): string | null {
    const row = this.#one("SELECT json FROM progress_prefs WHERE ws = ?1 AND sub = ?2", ws, sub);
    return row === undefined || row === null ? null : String(row.json);
  }

  putProgressPrefs(ws: string, sub: string, email: string, json: string): void {
    this.#run(
      "INSERT INTO progress_prefs (ws, sub, email, json) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (ws, sub) DO UPDATE SET email = excluded.email, json = excluded.json",
      ws, sub, email.trim().toLowerCase(), json,
    );
  }

  /// Per-person inbox triage state as kept (api/routes/inbox-state.ts), as JSON; null before any.
  inboxState(ws: string, sub: string): string | null {
    const row = this.#one("SELECT json FROM inbox_state WHERE ws = ?1 AND sub = ?2", ws, sub);
    return row === undefined || row === null ? null : String(row.json);
  }

  putInboxState(ws: string, sub: string, json: string): void {
    this.#run(
      "INSERT INTO inbox_state (ws, sub, json) VALUES (?1, ?2, ?3) ON CONFLICT (ws, sub) DO UPDATE SET json = excluded.json",
      ws, sub, json,
    );
  }

  /// Workspace-wide shared settings as kept (api/routes/workspace-settings.ts), as JSON; null before any.
  workspaceSettings(ws: string): string | null {
    const row = this.#one("SELECT json FROM workspace_settings WHERE ws = ?1", ws);
    return row === undefined || row === null ? null : String(row.json);
  }

  putWorkspaceSettings(ws: string, json: string): void {
    this.#run(
      "INSERT INTO workspace_settings (ws, json) VALUES (?1, ?2) ON CONFLICT (ws) DO UPDATE SET json = excluded.json",
      ws, json,
    );
  }

  /// How session `key` is asked for progress: as the person who started it set it (by their sub where it is recorded,
  /// else by the one person of that email in its workspace: `email`, as its platform says it, else as recorded), else the
  /// default.
  progressOf(key: string, home: string | null, email: string | null = null): ProgressChoice {
    const row = this.#one("SELECT ws, created_by FROM sessions WHERE key = ?1", key);
    if (row === undefined || row === null) return PROGRESS_DEFAULT;
    const ws = typeof row.ws === "string" ? row.ws : home ?? "";
    const sub = this.sessionCreatorSub(key);
    let json = sub === null ? null : this.progressPrefs(ws, sub);
    const of = (email ?? (typeof row.created_by === "string" ? row.created_by : "")).trim().toLowerCase();
    if (sub === null && of !== "") {
      const found = this.#all("SELECT json FROM progress_prefs WHERE ws = ?1 AND email = ?2 LIMIT 2", ws, of);
      if (found.length === 1) json = String(found[0]!.json);
    }
    if (json === null) return PROGRESS_DEFAULT;
    try {
      return progressOf(JSON.parse(json));
    } catch {
      return PROGRESS_DEFAULT;
    }
  }

  /// The default project preferences per preset for `sub` in workspace `ws` (api/routes/preset-projects.ts), as JSON; null before any.
  presetProjects(ws: string, sub: string): string | null {
    const row = this.#one("SELECT json FROM preset_projects WHERE workspace = ?1 AND sub = ?2", ws, sub);
    return row === undefined || row === null ? null : String(row.json);
  }

  /// The default project preferences per preset for `sub` in workspace `ws` along with internal server-only rename watermark `meta`.
  presetProjectsWithMeta(ws: string, sub: string): { json: string; meta: string | null } | null {
    const row = this.#one("SELECT json, meta FROM preset_projects WHERE workspace = ?1 AND sub = ?2", ws, sub);
    if (row === undefined || row === null) return null;
    return { json: String(row.json), meta: typeof row.meta === "string" ? row.meta : null };
  }

  /// The default project preferences per preset for `sub` in workspace `ws`, kept as `json` (and optional server-only `meta`).
  putPresetProjects(ws: string, sub: string, json: string, meta: string | null = null): void {
    this.#run(
      "INSERT INTO preset_projects (workspace, sub, json, meta) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (workspace, sub) DO UPDATE SET json = excluded.json, meta = excluded.meta",
      ws, sub, json, meta,
    );
  }

  /// All `(sub, json)` rows in `preset_projects` for workspace `ws` (used by rename/merge to rewrite stale defaults).
  listPresetProjectsForWorkspace(ws: string): [string, string][] {
    return this.#all("SELECT sub, json FROM preset_projects WHERE workspace = ?1", ws).map((r) => [String(r.sub), String(r.json)]);
  }

  /// Records a new project rename/merge event and returns its monotonic `seq`.
  insertProjectRenameEvent(
    ws: string,
    from: string,
    to: string,
    renamedAt: number,
    opKey: string | null,
    pendingPeers: readonly string[],
    opts?: { action?: "rename" | "merge"; opId?: string | null; originSeq?: number; wallAt?: number; pendingRoster?: boolean; pendingInfo?: boolean | 0 | 1 | 2 | 3 },
  ): number {
    const infoState = typeof opts?.pendingInfo === "number" ? opts.pendingInfo : opts?.pendingInfo ? 1 : 0;
    this.#run(
      `INSERT INTO project_rename_events (workspace, action, from_name, to_name, renamed_at, wall_at, origin_seq, op_key, op_id, pending_peers, pending_roster, pending_info)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)`,
      ws,
      opts?.action ?? "rename",
      from,
      to,
      renamedAt,
      opts?.wallAt ?? renamedAt,
      opts?.originSeq ?? 0,
      opKey,
      opts?.opId ?? null,
      JSON.stringify(pendingPeers),
      opts?.pendingRoster ? 1 : 0,
      infoState,
    );
    const seq = Number(this.#one("SELECT last_insert_rowid() AS seq")?.seq ?? 0);
    if (opts?.originSeq === undefined && seq > 0) {
      this.#run("UPDATE project_rename_events SET origin_seq = ?1 WHERE seq = ?1", seq);
    }
    if (opKey !== null && seq > 0) {
      this.#run("INSERT OR IGNORE INTO project_rename_op_keys (workspace, op_key, event_seq) VALUES (?1, ?2, ?3)", ws, opKey, seq);
    }
    return seq;
  }

  /// Persistently binds a scoped `opKey` (including a takeover retry key) to rename event `seq`.
  bindProjectRenameOpKey(ws: string, opKey: string, eventSeq: number): void {
    this.#run(
      "INSERT OR IGNORE INTO project_rename_op_keys (workspace, op_key, event_seq) VALUES (?1, ?2, ?3)",
      ws, opKey, eventSeq,
    );
  }

  /// Updates the remaining unfinished progress flags for rename event `seq`.
  updateProjectRenameProgress(
    seq: number,
    patch: { pendingPeers?: readonly string[]; pendingRoster?: boolean; pendingInfo?: boolean },
  ): void {
    const sets: string[] = [];
    const args: (string | number)[] = [];
    if (patch.pendingPeers !== undefined) {
      sets.push("pending_peers = ?");
      args.push(JSON.stringify(patch.pendingPeers));
    }
    if (patch.pendingRoster !== undefined) {
      sets.push("pending_roster = ?");
      args.push(patch.pendingRoster ? 1 : 0);
    }
    if (patch.pendingInfo !== undefined) {
      sets.push("pending_info = ?");
      args.push(patch.pendingInfo ? 1 : 0);
    }
    if (sets.length === 0) return;
    args.push(seq);
    this.#run(`UPDATE project_rename_events SET ${sets.join(", ")} WHERE seq = ?`, ...args);
  }

  /// Reads a single project rename event row by `seq`.
  getProjectRenameEvent(seq: number) {
    const r = this.#one(
      "SELECT seq, action, from_name, to_name, renamed_at, wall_at, origin_seq, op_key, op_id, pending_peers, pending_roster, pending_info, local_updated, remote_updated FROM project_rename_events WHERE seq = ?1",
      seq,
    );
    return r === undefined || r === null ? null : this.#parseRenameEventRow(r);
  }

  /// Monotonically transitions `pending_roster` from 1 -> 0 and seeds `pending_peers` once.
  /// Returns true if this caller claimed the roster transition, false if already claimed.
  claimRenameRosterResult(seq: number, initialPeers: readonly string[]): boolean {
    return this.#tx(() => {
      const r = this.#one("SELECT pending_roster FROM project_rename_events WHERE seq = ?1", seq);
      if (r === undefined || r === null || Number(r.pending_roster ?? 0) !== 1) return false;
      this.#run(
        "UPDATE project_rename_events SET pending_roster = 0, pending_peers = ?1 WHERE seq = ?2 AND pending_roster = 1",
        JSON.stringify(initialPeers), seq,
      );
      return true;
    });
  }

  /// Atomically removes `resolvedPeerIds` from `pending_peers` AND (when `anyRemoteUpdated` is true) records
  /// `remote_updated = 1` and upgrades `pending_info` from `0`/`2` -> `3` inside ONE SQLite transaction.
  /// Failed peers are NEVER re-added, so a late failing request cannot revert a takeover's completion.
  markRenamePeersResolved(seq: number, resolvedPeerIds: readonly string[], anyRemoteUpdated = false): void {
    if (resolvedPeerIds.length === 0 && !anyRemoteUpdated) return;
    const resolved = new Set(resolvedPeerIds);
    this.#tx(() => {
      const r = this.#one("SELECT pending_peers, pending_info, remote_updated FROM project_rename_events WHERE seq = ?1", seq);
      if (r === undefined || r === null) return;
      let current: string[] = [];
      try {
        const parsed = JSON.parse(String(r.pending_peers ?? "[]"));
        if (Array.isArray(parsed)) current = parsed.filter((x): x is string => typeof x === "string");
      } catch {}
      const nextPeers = resolved.size > 0 ? current.filter((id) => !resolved.has(id)) : current;
      const peersChanged = nextPeers.length !== current.length;
      const curInfo = Number(r.pending_info ?? 0);
      const nextInfo = anyRemoteUpdated && (curInfo === 0 || curInfo === 2) ? 3 : curInfo;
      const nextRemote = anyRemoteUpdated ? 1 : Number(r.remote_updated ?? 0);
      if (peersChanged || nextInfo !== curInfo || nextRemote !== Number(r.remote_updated ?? 0)) {
        this.#run(
          "UPDATE project_rename_events SET pending_peers = ?1, pending_info = ?2, remote_updated = ?3 WHERE seq = ?4",
          JSON.stringify(nextPeers),
          nextInfo,
          nextRemote,
          seq,
        );
      }
    });
  }

  /// Returns all `op_id` values in workspace `ws` that still have `pending_info = 1` so `PROJECTS.jsonl`
  /// pins them against eviction until SQLite confirms completion.
  listPendingRenameInfoOpIds(ws: string): Set<string> {
    const out = new Set<string>();
    for (const r of this.#all(
      "SELECT op_id FROM project_rename_events WHERE workspace = ?1 AND pending_info = 1 AND op_id IS NOT NULL",
      ws,
    )) {
      const id = String(r.op_id).trim();
      if (id !== "") out.add(id);
    }
    return out;
  }

  /// Updates `pending_info` to exact state `0 | 1 | 2 | 3` for `seq`.
  markRenameInfoState(seq: number, state: 0 | 1 | 2 | 3): void {
    this.#run("UPDATE project_rename_events SET pending_info = ?1 WHERE seq = ?2", state, seq);
  }

  /// Monotonically marks `pending_info = 0` for `seq`.
  markRenameInfoDone(seq: number): void {
    this.markRenameInfoState(seq, 0);
  }

  /// Atomically records `remote_updated = 1` and upgrades `pending_info` from `2` or `0` to `3` (must register target project)
  /// once at least one remote peer reports `updated > 0`. Even when `pending_info === 1`, `remote_updated = 1` is persisted!
  upgradeRenameInfoToRegister(seq: number): void {
    this.#tx(() => {
      const r = this.#one("SELECT pending_info FROM project_rename_events WHERE seq = ?1", seq);
      if (r === undefined || r === null) return;
      const cur = Number(r.pending_info ?? 0);
      if (cur === 2 || cur === 0) {
        this.#run("UPDATE project_rename_events SET remote_updated = 1, pending_info = 3 WHERE seq = ?1", seq);
      } else {
        this.#run("UPDATE project_rename_events SET remote_updated = 1 WHERE seq = ?1", seq);
      }
    });
  }

  /// Indexed O(log N) check whether workspace `ws` currently has at least one local thread with `project = name`.
  hasLocalProject(ws: string, name: string, home: string | null = null): boolean {
    const norm = normalizeProject(name);
    if (norm === "") return false;
    const isHome = ws === "" || (home !== null && ws === home);
    const wsCond = ws === "" ? "s.ws IS NULL" : isHome ? "(s.ws IS NULL OR s.ws = ?)" : "s.ws = ?";
    const wsArgs: (string | number)[] = ws === "" ? [] : [ws];
    const r = this.#one(
      `SELECT 1 AS ok
       FROM threads t INDEXED BY threads_project
       WHERE t.project = ? AND t.project IS NOT NULL AND t.project != ''
         AND EXISTS (
           SELECT 1 FROM thread_sessions m JOIN sessions s ON s.key = m.session
           WHERE m.thread = t.id AND ${wsCond}
         )
       LIMIT 1`,
      norm, ...wsArgs,
    );
    return r !== undefined && r !== null;
  }

  /// True when an unfinished local rename/merge already targets `toName` in `ws`.
  hasPendingProjectTarget(ws: string, toName: string): boolean {
    const r = this.#one(
      "SELECT 1 AS ok FROM project_rename_events WHERE workspace = ?1 AND to_name = ?2 AND (pending_peers != '[]' OR pending_roster = 1 OR pending_info != 0) LIMIT 1",
      ws, toName,
    );
    return r !== undefined && r !== null;
  }

  /// True when an earlier rename/merge from `fromName` to a DIFFERENT target still has pending peers, roster, or local info move (`pending_info = 1`).
  hasUnfinishedRenameFrom(ws: string, fromName: string, excludeTo: string): boolean {
    const r = this.#one(
      "SELECT 1 AS ok FROM project_rename_events WHERE workspace = ?1 AND from_name = ?2 AND to_name != ?3 AND (pending_peers != '[]' OR pending_roster = 1 OR pending_info = 1) LIMIT 1",
      ws, fromName, excludeTo,
    );
    return r !== undefined && r !== null;
  }

  /// Highest `renamed_at` recorded in `project_rename_events` for workspace `ws` (0 if none).
  /// Used to guarantee strictly monotonic logical `renamedAt` timestamps across sequential renames in the same millisecond.
  maxProjectRenameAt(ws: string): number {
    const r = this.#one("SELECT max(renamed_at) AS m FROM project_rename_events WHERE workspace = ?1", ws);
    return r !== undefined && r !== null && typeof r.m === "number" && Number.isFinite(r.m) ? r.m : 0;
  }

  #parseRenameEventRow(r: Record<string, unknown>): {
    seq: number;
    action: "rename" | "merge";
    from: string;
    to: string;
    renamedAt: number;
    wallAt: number;
    originSeq: number;
    opKey: string | null;
    opId: string | null;
    pendingPeers: string[];
    pendingRoster: boolean;
    pendingInfo: boolean;
    pendingInfoState: 0 | 1 | 2 | 3;
    localUpdated: number;
    remoteUpdated: boolean;
  } {
    let pendingPeers: string[] = [];
    try {
      const parsed = JSON.parse(String(r.pending_peers ?? "[]"));
      if (Array.isArray(parsed)) pendingPeers = parsed.filter((x): x is string => typeof x === "string");
    } catch {}
    const renamedAt = Number(r.renamed_at);
    const rawWall = Number(r.wall_at ?? 0);
    const rawInfo = Number(r.pending_info ?? 0);
    const pendingInfoState = (rawInfo === 1 || rawInfo === 2 || rawInfo === 3 ? rawInfo : 0) as 0 | 1 | 2 | 3;
    return {
      seq: Number(r.seq),
      action: r.action === "merge" ? "merge" : "rename",
      from: String(r.from_name),
      to: String(r.to_name),
      renamedAt,
      wallAt: rawWall > 0 ? rawWall : renamedAt,
      originSeq: Number(r.origin_seq ?? r.seq),
      opKey: typeof r.op_key === "string" ? r.op_key : null,
      opId: typeof r.op_id === "string" ? r.op_id : null,
      pendingPeers,
      pendingRoster: Number(r.pending_roster ?? 0) === 1,
      pendingInfo: pendingInfoState !== 0,
      pendingInfoState,
      localUpdated: Number(r.local_updated ?? 0),
      remoteUpdated: Number(r.remote_updated ?? 0) === 1,
    };
  }

  /// Looks up a rename event by `(ws, opKey)` via `project_rename_op_keys` (or direct `op_key` column).
  findProjectRenameByOpKey(ws: string, opKey: string) {
    const mapped = this.#one(
      `SELECT e.seq, e.action, e.from_name, e.to_name, e.renamed_at, e.wall_at, e.origin_seq, e.op_key, e.op_id, e.pending_peers, e.pending_roster, e.pending_info, e.local_updated, e.remote_updated
       FROM project_rename_op_keys k
       JOIN project_rename_events e ON e.seq = k.event_seq
       WHERE k.workspace = ?1 AND k.op_key = ?2`,
      ws, opKey,
    );
    if (mapped !== undefined && mapped !== null) return this.#parseRenameEventRow(mapped);
    const r = this.#one(
      "SELECT seq, action, from_name, to_name, renamed_at, wall_at, origin_seq, op_key, op_id, pending_peers, pending_roster, pending_info, local_updated, remote_updated FROM project_rename_events WHERE workspace = ?1 AND op_key = ?2",
      ws, opKey,
    );
    return r === undefined || r === null ? null : this.#parseRenameEventRow(r);
  }

  /// Looks up the latest UNFINISHED (`pending_peers != '[]' OR pending_roster = 1 OR pending_info != 0`) rename event for `(ws, action, from, to)`.
  findUnfinishedProjectRename(ws: string, action: "rename" | "merge", from: string, to: string) {
    const r = this.#one(
      `SELECT seq, action, from_name, to_name, renamed_at, wall_at, origin_seq, op_key, op_id, pending_peers, pending_roster, pending_info, local_updated, remote_updated
       FROM project_rename_events
       WHERE workspace = ?1 AND action = ?2 AND from_name = ?3 AND to_name = ?4
         AND (pending_peers != '[]' OR pending_roster = 1 OR pending_info != 0)
       ORDER BY seq DESC LIMIT 1`,
      ws, action, from, to,
    );
    return r === undefined || r === null ? null : this.#parseRenameEventRow(r);
  }

  /// Returns all recorded project rename events for workspace `ws` ordered by causal `(renamed_at ASC, origin_seq ASC, seq ASC)`.
  listProjectRenameEvents(ws: string): { seq: number; from: string; to: string; renamedAt: number; wallAt: number; originSeq: number; opId: string | null }[] {
    return this.#all(
      "SELECT seq, from_name, to_name, renamed_at, wall_at, origin_seq, op_id FROM project_rename_events WHERE workspace = ?1 ORDER BY renamed_at ASC, origin_seq ASC, seq ASC",
      ws,
    ).map((r) => {
      const renamedAt = Number(r.renamed_at);
      const rawWall = Number(r.wall_at ?? 0);
      return {
        seq: Number(r.seq),
        from: String(r.from_name),
        to: String(r.to_name),
        renamedAt,
        wallAt: rawWall > 0 ? rawWall : renamedAt,
        originSeq: Number(r.origin_seq ?? r.seq),
        opId: typeof r.op_id === "string" ? r.op_id : null,
      };
    });
  }

  /// Atomically records the `project_rename_events` row (with `op_id` dedup & `origin_seq`), rewrites local `threads` (`from -> effectiveTo`),
  /// and rewrites older local `preset_projects` (`entry.at < renamedAt`) inside ONE SQLite `#tx` transaction.
  /// Any SQLite write error aborts and rolls back the entire transaction; notifications are emitted ONLY after commit.
  commitLocalProjectRenameAtomic(input: {
    ws: string | null;
    home: string | null;
    action: "rename" | "merge";
    from: string;
    to: string;
    effectiveTo?: string;
    effectiveWatermark?: { at: number; wallAt?: number; originSeq: number; seq: number };
    renamedAt: number;
    wallAt?: number;
    originSeq?: number;
    opKey: string | null;
    opId: string | null;
    pendingPeers: readonly string[];
    pendingRoster: boolean;
    pendingInfo: boolean;
  }): {
    seq: number;
    originSeq: number;
    alreadyApplied: boolean;
    local: { updated: number; skippedLocked: number };
    presetNotifies: [string, string][];
  } {
    const from = normalizeProject(input.from);
    const to = normalizeProject(input.to);
    const effectiveTo = normalizeProject(input.effectiveTo ?? input.to);
    const wsKey = input.ws ?? input.home ?? "";
    const isHome = input.ws === null || input.home === null || input.ws === input.home;
    const wsCond = isHome
      ? (input.home !== null ? "(s.ws IS NULL OR s.ws = ?)" : "s.ws IS NULL")
      : "s.ws = ?";
    const wsArgs: (string | number)[] = isHome ? (input.home !== null ? [input.home] : []) : [input.ws!];

    return this.#with((changes) => {
      const pending: StoreChange[] = [];
      const presetNotifies: [string, string][] = [];
      const res = this.#tx(() => {
        if (input.opId !== null) {
          const dup = this.#one(
            "SELECT seq, origin_seq, local_updated FROM project_rename_events WHERE workspace = ?1 AND op_id = ?2",
            wsKey, input.opId,
          );
          if (dup !== undefined && dup !== null) {
            return {
              seq: Number(dup.seq),
              originSeq: Number(dup.origin_seq ?? dup.seq),
              alreadyApplied: true,
              local: { updated: Number(dup.local_updated ?? 0), skippedLocked: 0 },
            };
          }
        }
        const wallAt = input.wallAt ?? input.renamedAt;
        this.#run(
          `INSERT INTO project_rename_events (workspace, action, from_name, to_name, renamed_at, wall_at, origin_seq, op_key, op_id, pending_peers, pending_roster, pending_info)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)`,
          wsKey,
          input.action,
          from,
          to,
          input.renamedAt,
          wallAt,
          input.originSeq ?? 0,
          input.opKey,
          input.opId,
          JSON.stringify(input.pendingPeers),
          input.pendingRoster ? 1 : 0,
          input.pendingInfo ? 1 : 0,
        );
        const seq = Number(this.#one("SELECT last_insert_rowid() AS seq")?.seq ?? 0);
        const originSeq = input.originSeq !== undefined ? input.originSeq : seq;
        if (input.originSeq === undefined && seq > 0) {
          this.#run("UPDATE project_rename_events SET origin_seq = ?1 WHERE seq = ?1", seq);
        }
        if (input.opKey !== null && seq > 0) {
          this.#run(
            "INSERT OR IGNORE INTO project_rename_op_keys (workspace, op_key, event_seq) VALUES (?1, ?2, ?3)",
            wsKey, input.opKey, seq,
          );
        }
        if ((input.ws === null || input.ws === input.home) && wsKey !== "") {
          this.#run(
            `INSERT INTO project_rename_events (workspace, action, from_name, to_name, renamed_at, wall_at, origin_seq, op_key, op_id, pending_peers, pending_roster, pending_info)
             VALUES ('', ?1, ?2, ?3, ?4, ?5, ?6, NULL, NULL, '[]', 0, 0)`,
            input.action, from, to, input.renamedAt, wallAt, originSeq,
          );
        }

        let updated = 0;
        if (from !== effectiveTo) {
          let lastId = 0;
          for (;;) {
            const rows = this.#all(
              `SELECT t.id
               FROM threads t INDEXED BY threads_project
               WHERE t.project = ? AND t.project IS NOT NULL AND t.project != '' AND t.id > ?
                 AND EXISTS (
                   SELECT 1 FROM thread_sessions m JOIN sessions s ON s.key = m.session
                   WHERE m.thread = t.id AND ${wsCond}
                 )
               ORDER BY t.id
               LIMIT 500`,
              from, lastId, ...wsArgs,
            );
            if (rows.length === 0) break;
            for (const r of rows) {
              const id = Number(r.id);
              lastId = id;
              this.#run("UPDATE threads SET project = ? WHERE id = ?", effectiveTo, id);
              updated++;
              pending.push({ type: "thread", id, entries: [] });
            }
          }
          const wsKeys = new Set<string>([wsKey]);
          if (input.ws === null || input.ws === input.home) wsKeys.add("");
          for (const wk of wsKeys) {
            for (const r of this.#all("SELECT sub, json, meta FROM preset_projects WHERE workspace = ?1", wk)) {
              const sub = String(r.sub);
              let parsed: unknown;
              try {
                parsed = JSON.parse(String(r.json));
              } catch {
                // Leave unparseable preset_projects row untouched; SQLite write errors below are NEVER caught!
                continue;
              }
              if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
              const obj = parsed as Record<string, { project?: unknown; rev?: unknown; at?: unknown; ren?: unknown }>;
              const meta: Record<string, { at: number; wallAt?: number; originSeq: number; seq: number }> = Object.create(null);
              if (typeof r.meta === "string" && r.meta !== "") {
                try {
                  const mp = JSON.parse(r.meta);
                  if (mp !== null && typeof mp === "object" && !Array.isArray(mp)) {
                    for (const pid of Object.keys(mp)) {
                      const v = (mp as Record<string, unknown>)[pid];
                      if (v !== null && typeof v === "object" && !Array.isArray(v)) {
                        const vr = v as Record<string, unknown>;
                        if (typeof vr.at === "number" && typeof vr.originSeq === "number" && typeof vr.seq === "number") {
                          meta[pid] = {
                            at: vr.at,
                            ...(typeof vr.wallAt === "number" && Number.isFinite(vr.wallAt) ? { wallAt: vr.wallAt } : {}),
                            originSeq: vr.originSeq,
                            seq: vr.seq,
                          };
                        }
                      }
                    }
                  }
                } catch {}
              }
              let changed = false;
              for (const pid of Object.keys(obj)) {
                const entry = obj[pid];
                if (!entry || typeof entry !== "object" || entry.project !== from) continue;
                const wm = Object.hasOwn(meta, pid) ? meta[pid] : undefined;
                const entryAt = Number(entry.at ?? 0);
                const entryRen = typeof entry.ren === "number" && Number.isFinite(entry.ren) ? entry.ren : undefined;
                const afterWm =
                  (wm !== undefined
                    ? input.renamedAt > wm.at ||
                      (input.renamedAt === wm.at && (originSeq > wm.originSeq || (originSeq === wm.originSeq && seq > wm.seq)))
                    : true) &&
                  (entryRen === undefined || input.renamedAt > entryRen);
                const eligible = afterWm && (entryAt < wallAt || (entryAt === wallAt && entryAt < input.renamedAt));
                if (eligible) {
                  // Auto-migration NEVER mutates `entry.at` or `entry.rev`; it only advances logical `entry.ren`
                  // and records the true causal watermark (`effectiveWatermark ?? current event`, with `wallAt`) in server-only `meta[pid]`.
                  const nextWm = input.effectiveWatermark
                    ? {
                        at: input.effectiveWatermark.at,
                        wallAt: input.effectiveWatermark.wallAt ?? input.effectiveWatermark.at,
                        originSeq: input.effectiveWatermark.originSeq,
                        seq: input.effectiveWatermark.seq,
                      }
                    : { at: input.renamedAt, wallAt, originSeq, seq };
                  obj[pid] = { project: effectiveTo, rev: Number(entry.rev ?? 0), at: entryAt, ren: nextWm.at };
                  meta[pid] = nextWm;
                  changed = true;
                }
              }
              if (changed) {
                const nextMeta = Object.keys(meta).length > 0 ? JSON.stringify(meta) : null;
                this.#run(
                  "INSERT INTO preset_projects (workspace, sub, json, meta) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (workspace, sub) DO UPDATE SET json = excluded.json, meta = excluded.meta",
                  wk, sub, JSON.stringify(obj), nextMeta,
                );
                presetNotifies.push([wk, sub]);
              }
            }
          }
        }
        if (updated > 0 && seq > 0) {
          this.#run("UPDATE project_rename_events SET local_updated = ?1 WHERE seq = ?2", updated, seq);
        }
        return { seq, originSeq, alreadyApplied: false, local: { updated, skippedLocked: 0 } };
      });
      changes.push(...pending);
      return { ...res, presetNotifies };
    });
  }

  /// Returns the persisted creator subject (`sub`) recorded for `key` in `session_creators`, or `null`.
  sessionCreatorSub(key: string): string | null {
    const row = this.#one("SELECT sub FROM session_creators WHERE session_key = ?1", key);
    if (row === undefined || typeof row.sub !== "string") return null;
    const sub = row.sub.trim();
    return sub !== "" ? sub : null;
  }

  /// Resolves `sub` previously recorded for `email` (case-insensitive) via `session_creators_by_email`.
  /// Distinguishes `"unique"`, `"none"`, and `"ambiguous"` (>= 2 distinct subs).
  lookupCreatorSubByEmail(email: string): { kind: "unique"; sub: string } | { kind: "none" } | { kind: "ambiguous" } {
    const norm = email.trim().toLowerCase();
    if (norm === "") return { kind: "none" };
    const rows = this.#all(
      "SELECT DISTINCT sub FROM session_creators WHERE email_lower = ?1 AND sub != '' LIMIT 2",
      norm,
    );
    if (rows.length === 0) return { kind: "none" };
    if (rows.length > 1) return { kind: "ambiguous" };
    const sub = String(rows[0]!.sub).trim();
    return sub !== "" ? { kind: "unique", sub } : { kind: "none" };
  }

  /// Atomically opens a still.fail chat thread, joins `session`, and applies optional `initialProject`
  /// inside ONE SQLite `#tx` transaction (emits notifications only after commit succeeds).
  openChatAtomic(
    surface: string,
    channel: string,
    threadTs: string,
    title: string | null,
    createdBy: string,
    home: string | null,
    session: string,
    connect: string,
    initialProject?: string | null,
  ): ThreadRow {
    const ownSurface = ownName(surface);
    const ownConnect = ownName(connect);
    const normProject = initialProject !== undefined && initialProject !== null ? normalizeProject(initialProject) : null;
    return this.#with((changes) => {
      const pending: StoreChange[] = [];
      const out = this.#tx(() => {
        const now = this.now();
        this.#run(THREAD_INSERT_IF_ABSENT, ownSurface, channel, threadTs, title, createdBy, now, home);
        const thread = this.threadAt(ownSurface, channel, threadTs);
        if (thread === null) throw new Error(`thread ${ownSurface} ${channel}/${threadTs} not made`);
        const joined = this.#run(MEMBER_JOIN_IF_NEEDED, thread.id, session, ownConnect, now) > 0;
        if (joined) {
          pending.push({ type: "session", key: session });
          pending.push({ type: "thread", id: thread.id, entries: [] });
        }
        if (normProject !== null) {
          this.#run("UPDATE threads SET project = ?, project_locked = 0 WHERE id = ?", normProject, thread.id);
          pending.push({ type: "thread", id: thread.id, entries: [] });
          const updated = this.#one("SELECT * FROM threads WHERE id = ?", thread.id);
          return updated ? toThread(updated) : thread;
        }
        return thread;
      });
      changes.push(...pending);
      return out;
    });
  }

  /// `sub`'s drafts of 待派发 in workspace `ws` as kept (sessions/board-drafts.ts), as JSON; null before any.
  boardDrafts(ws: string, sub: string): string | null {
    const row = this.#one("SELECT drafts FROM board_drafts WHERE ws = ?1 AND sub = ?2", ws, sub);
    return row === undefined || row === null ? null : String(row.drafts);
  }

  /// `sub`'s drafts of 待派发 in workspace `ws`, kept as `drafts` (JSON).
  putBoardDrafts(ws: string, sub: string, drafts: string): void {
    this.#run("INSERT INTO board_drafts (ws, sub, drafts) VALUES (?1, ?2, ?3) ON CONFLICT (ws, sub) DO UPDATE SET drafts = excluded.drafts", ws, sub, drafts);
  }

  /// Since when this station keeps the devices' builds: `now` the first time it is asked, the same ever after.
  deviceBuildsSince(now: number): number {
    const saved = this.#one("SELECT at FROM device_builds_since WHERE one = 1");
    if (saved !== undefined) return Number(saved.at);
    // The first start may be beside another writer. Do not hold the main thread for SQLite's busy timeout: the mesh
    // retries after a failed start. INSERT OR IGNORE also keeps the first value if two starts race to make it.
    try {
      return this.#tryNow(() => {
        this.#run("INSERT OR IGNORE INTO device_builds_since (one, at) VALUES (1, ?1)", now);
        return Number(this.#one("SELECT at FROM device_builds_since WHERE one = 1")?.at ?? now);
      });
    } catch (error) {
      if (error instanceof MessageWriteBusy) throw new MessageWriteBusy("device builds write is busy");
      throw error;
    }
  }

  /// What a session's calls used as last kept (`setSessionUsage`); null before any.
  sessionUsage(key: string): Json | null {
    if (!usageTotalsComplete(this.db, key)) return null;
    const r = this.#one("SELECT usage FROM session_usage WHERE session = ?", key);
    return r ? JSON.parse(r.usage) : null;
  }

  /// Keys of sessions whose kept usage summary still has calls of an unpriced model, so a catalog update can price them.
  unpricedUsageSessions(): string[] {
    return this.#all("SELECT session FROM session_usage WHERE json_extract(usage, '$.unpricedCalls') > 0").map((r) => r.session as string);
  }

  /// Every session's key.
  sessionKeys(): string[] {
    return this.#all("SELECT key FROM sessions").map((r) => r.key as string);
  }

  /// A runtime session the session runs in, on `profile` (null: not known, a profile it had is kept).
  ranIn(key: string, id: string, profile: string | null): void {
    this.#run(
      `INSERT INTO runtime_sessions (session_key, id, profile, at, runtime) VALUES (?1, ?2, ?3, ?4, (SELECT runtime FROM sessions WHERE key = ?1))
       ON CONFLICT (session_key, id) DO UPDATE SET profile = COALESCE(excluded.profile, profile)`,
      key, id, profile, this.now(),
    );
  }

  /// Session `key`'s accounts said anew by `map` (each by the id it had, to the id it has: a retired station's, as they
  /// came here after its chats, replica/retire.ts): its own, the ones it is kept to, and its runtime sessions'. Whether
  /// its own changed.
  followProfiles(key: string, map: Map<string, string>): boolean {
    const row = this.getSession(key);
    if (!row) return false;
    for (const r of this.#all("SELECT id, profile FROM runtime_sessions WHERE session_key = ?", key)) {
      const to = typeof r.profile === "string" ? map.get(r.profile) : undefined;
      if (to !== undefined) this.#run("UPDATE runtime_sessions SET profile = ? WHERE session_key = ? AND id = ?", to, key, r.id);
    }
    const to = map.get(row.profile);
    const kept = row.profiles ?? null;
    const list = kept === null ? null : kept.map((p) => map.get(p) ?? p);
    if (to === undefined && (kept === null || list!.every((p, i) => p === kept[i]))) return false;
    this.setSessionProfile(key, to ?? row.profile, row.profilePinned, list);
    return to !== undefined;
  }

  /// The profile a runtime session of the session last ran on, if known.
  ranOn(key: string, id: string): string | null {
    return this.#one("SELECT profile FROM runtime_sessions WHERE session_key = ? AND id = ?", key, id)?.profile ?? null;
  }

  /// All runtime sessions recorded for `key` (paginated internally, never truncated at 500).
  allRuntimeSessions(key: string): { id: string; runtime: string | null; profile: string | null }[] {
    return this.#all("SELECT id, runtime, profile FROM runtime_sessions WHERE session_key = ? ORDER BY at, rowid", key).map((r) => ({
      id: String(r.id ?? ""),
      runtime: typeof r.runtime === "string" && r.runtime !== "" ? r.runtime : null,
      profile: typeof r.profile === "string" && r.profile !== "" ? r.profile : null,
    }));
  }

  /// Whether `id` is already owned by any session outside `allowedKeys` (indexed SEARCH, never COLLATE NOCASE table SCAN).
  runtimeIdOwnedByOther(id: string, allowedKeys: ReadonlySet<string>): boolean {
    const lower = id.toLowerCase();
    const ids = lower === id ? [id] : [id, lower];
    const sql1 = ids.length === 1
      ? "SELECT key FROM sessions WHERE runtime_session_id IS NOT NULL AND runtime_session_id = ?"
      : "SELECT key FROM sessions WHERE runtime_session_id IS NOT NULL AND runtime_session_id IN (?, ?)";
    for (const r of this.#all(sql1, ...ids)) {
      if (!allowedKeys.has(String(r.key ?? ""))) return true;
    }
    const sql2 = ids.length === 1
      ? "SELECT session_key FROM runtime_sessions WHERE id = ?"
      : "SELECT session_key FROM runtime_sessions WHERE id IN (?, ?)";
    for (const r of this.#all(sql2, ...ids)) {
      if (!allowedKeys.has(String(r.session_key ?? ""))) return true;
    }
    return false;
  }

  /// Active local sessions currently owned by this station (excluding sessions handed over to another station
  /// whose `ws` starts with `handedWs("")` or that have a row in `handed_over`), with their runtime session ids
  /// fetched in a single joined SQL query.
  activeLocalSessions(): { key: string; workspace: string; runtimeIds: string[] }[] {
    const handedPrefix = handedWs("");
    const rows = this.#all(
      `SELECT s.key, s.workspace, s.runtime_session_id, rs.id AS rs_id
       FROM sessions s
       LEFT JOIN runtime_sessions rs ON rs.session_key = s.key
       WHERE (s.ws IS NULL OR s.ws NOT LIKE ? || '%')
         AND NOT EXISTS (SELECT 1 FROM handed_over h WHERE h.session = s.key)`,
      handedPrefix,
    ) as { key: string; workspace: string; runtime_session_id: string | null; rs_id: string | null }[];
    const byKey = new Map<string, { key: string; workspace: string; runtimeIds: Set<string> }>();
    for (const r of rows) {
      const key = String(r.key ?? "");
      let entry = byKey.get(key);
      if (entry === undefined) {
        entry = { key, workspace: String(r.workspace ?? ""), runtimeIds: new Set() };
        byKey.set(key, entry);
      }
      if (typeof r.runtime_session_id === "string" && r.runtime_session_id !== "") entry.runtimeIds.add(r.runtime_session_id);
      if (typeof r.rs_id === "string" && r.rs_id !== "") entry.runtimeIds.add(r.rs_id);
    }
    return [...byKey.values()].map((e) => ({ key: e.key, workspace: e.workspace, runtimeIds: [...e.runtimeIds] }));
  }

  // ── chats shared with other workspaces (chat_shares; xshare/) ──

  /// What a chat (by the session key its link names) is shared with now, if anything: the workspaces whose share did
  /// not lapse (XSHARE_IDLE_MS unused).
  chatShare(session: string): ChatShare | null {
    const r = this.#one("SELECT * FROM chat_shares WHERE session = ?", session);
    return r ? liveShare(toChatShare(r), this.now()) : null;
  }

  /// Every chat shared with another workspace now, by its session key.
  chatShares(): Map<string, ChatShare> {
    const now = this.now();
    let indexed: Json[] | null = null;
    try { indexed = liveChatShareRows(this.db, now); } catch { /* Keep the original read if the lookup is unavailable. */ }
    return new Map((indexed ?? this.#all("SELECT * FROM chat_shares")).flatMap((r) => {
      const share = liveShare(toChatShare(r), now);
      return share === null ? [] : [[r.session, share] as const];
    }));
  }

  /// Whether a chat's share with one of `workspaces` (null: any) lapsed (unused too long), so is not on.
  chatShareLapsed(session: string, workspaces: string[] | null): boolean {
    return this.chatShareLapsedIdleMs(session, workspaces) !== null;
  }

  /// The `idleMs` of a lapsed share target for `workspaces` (null: any), or null if none lapsed.
  chatShareLapsedIdleMs(session: string, workspaces: string[] | null): number | null {
    const r = this.#one("SELECT * FROM chat_shares WHERE session = ?", session);
    if (r === undefined) return null;
    const now = this.now();
    const hit = toChatShare(r).to.find((t) => (workspaces === null || workspaces.includes(t.workspace)) && !shareLive(t, now));
    return hit === undefined ? null : hit.idleMs;
  }

  /// The workspaces some chat's share with lapsed: their stations are still answered why they read it no more.
  lapsedShareWorkspaces(workspaces: readonly string[] | null = null): Set<string> {
    const now = this.now();
    if (workspaces !== null) {
      try {
        const indexed = lapsedChatShareWorkspaces(this.db, workspaces, now);
        if (indexed !== null) return indexed;
      } catch { /* Keep the original read if the lookup is unavailable. */ }
    }
    const wanted = workspaces === null ? null : new Set(workspaces);
    return new Set(this.#all("SELECT * FROM chat_shares").flatMap((r) => toChatShare(r).to
      .filter((t) => !shareLive(t, now) && (wanted === null || wanted.has(t.workspace))).map((t) => t.workspace)));
  }

  /// The agents of `workspaces` read a chat or wrote to it: its share with them goes on from now (one lapsed stays
  /// so). Noted at most once a minute, no change to anything shown.
  usedChatShare(session: string, workspaces: string[]): void {
    const r = this.#one("SELECT * FROM chat_shares WHERE session = ?", session);
    if (!r) return;
    const now = this.now();
    const share = toChatShare(r);
    if (!share.to.some((t) => workspaces.includes(t.workspace) && t.idleMs !== 0 && shareLive(t, now) && now - t.used >= USED_NOTE_MS)) return;
    const to = share.to.map((t) => {
      const used = workspaces.includes(t.workspace) && t.idleMs !== 0 && shareLive(t, now) ? now : t.used;
      return t.idleMs === XSHARE_IDLE_MS
        ? { workspace: t.workspace, name: t.name, used }
        : { workspace: t.workspace, name: t.name, used, idleMs: t.idleMs };
    });
    this.#run("UPDATE chat_shares SET shared = ? WHERE session = ?", JSON.stringify(to), session);
  }

  /// The chats whose share with a workspace lapsed after `since` and by now: their views change (they are shared with
  /// it no longer). Answers when the next one lapses, null when none will.
  lapseChatShares(since: number): number | null {
    const now = this.now();
    let indexed: ReturnType<typeof dueChatShareRows> = null;
    try { indexed = dueChatShareRows(this.db, since, now); } catch { /* Keep the original read if the lookup is unavailable. */ }
    let next: number | null = indexed?.next ?? null;
    this.#with((changes) => {
      for (const r of indexed?.rows ?? this.#all("SELECT * FROM chat_shares")) {
        const share = toChatShare(r);
        const ends = share.to.filter((t) => t.idleMs !== 0).map((t) => t.used + t.idleMs);
        if (ends.some((end) => end > since && end <= now)) {
          for (const t of this.sessionThreads(r.session)) changes.push({ type: "thread", id: t.thread.id, entries: [] });
          const live = share.to.filter((t) => shareLive(t, now)).map((t) => ({ workspace: t.workspace, name: t.name }));
          changes.push({ type: "session", key: r.session }, { type: "chatMark", thread: null, session: r.session, share: { to: live, write: share.write } });
        }
        for (const end of ends) if (end > now && (next === null || end < next)) next = end;
      }
    });
    return next;
  }

  /// The chats that go by key `session` where a chat is shared (chat_shares): the session's own chat on the pages and
  /// the conversations of no session's own whose first agent it is, earliest first. Reads every conversation of the
  /// session, as shares may.
  shareCandidates(session: string): ThreadRow[] {
    const keyOf = (t: ThreadRow) => t.home ?? this.threadSessions(t.id)[0]?.session ?? "";
    const home = this.homeChat(session);
    const out = home !== null && keyOf(home) === session ? [home] : [];
    for (const { thread } of this.sessionThreads(session)) {
      if (thread.home === null && keyOf(thread) === session && !out.some((t) => t.id === thread.id)) out.push(thread);
    }
    return out.sort((a, b) => a.id - b.id);
  }

  /// The one chat a share by key `session` gives: the one kept with it when it was shared (chat_shares.thread), so it
  /// never moves to another chat as agents come and go. A share kept from before that was kept gives none: which
  /// chat it was given for cannot be told, so it is shared again from its page (shares lapse within hours unused).
  shareThread(session: string): ThreadRow | null {
    const r = this.#one("SELECT thread FROM chat_shares WHERE session = ?", session);
    return typeof r?.thread === "number" ? this.getThread(r.thread) : null;
  }

  /// Shares a chat with other workspaces (`to`), or (none) no longer, each from now; its chat's views change.
  /// `thread`: the one chat it gives (Store.shareThread), kept with it; null keeps what was kept.
  setChatShare(session: string, to: { workspace: string; name: string }[], write: boolean, by: string, thread: number | null = null, idleMs: number = XSHARE_IDLE_MS): void {
    this.#with((changes) => {
      if (to.length === 0) this.#run("DELETE FROM chat_shares WHERE session = ?", session);
      else {
        const now = this.now();
        this.#run(
          "INSERT INTO chat_shares (session, shared, write, by, at, thread) VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT (session) DO UPDATE SET shared = ?2, write = ?3, by = ?4, at = ?5, thread = COALESCE(?6, thread)",
          session, JSON.stringify(to.map((t) => (idleMs === XSHARE_IDLE_MS ? { workspace: t.workspace, name: t.name, used: now } : { workspace: t.workspace, name: t.name, used: now, idleMs }))), write ? 1 : 0, by, now, thread,
        );
      }
      for (const t of this.sessionThreads(session)) changes.push({ type: "thread", id: t.thread.id, entries: [] });
      changes.push({ type: "session", key: session }, { type: "chatMark", thread: null, session, share: { to: to.map((t) => ({ workspace: t.workspace, name: t.name })), write } });
    });
  }

  // ── chats agents opened (opened_chats; sessions/opened.ts) ──

  /// Records a chat opened for a session: by its station and key, and its parent's ('' for this station).
  insertOpened(o: Omit<Opened, "state" | "createdAt" | "openerTitle" | "led"> & { openerTitle?: string | null; led: boolean | null }): void {
    this.#with((changes) => {
      const at = this.now();
      this.#run(
        `INSERT INTO opened_chats (child_station, child, parent_station, parent, key, title, link, opener_title, led, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        o.childStation, o.child, o.parentStation, o.parent, o.key, o.title, o.link, o.openerTitle ?? null, o.led === null ? null : o.led ? 1 : 0, at,
      );
      // Told of the chat it was opened from, here (the parent's station is this one: '').
      if (o.parentStation === "") {
        const opened = { childStation: o.childStation, child: o.child, parent: o.parent, title: o.title, openerTitle: o.openerTitle ?? null, createdAt: at };
        changes.push({ type: "chatMark", thread: null, session: o.parent, opened });
      }
    });
  }

  /// The chat a parent opened with `key` on `childStation`, if it has.
  openedWith(parentStation: string, parent: string, key: string, childStation: string): Opened | null {
    const r = this.#one("SELECT * FROM opened_chats WHERE parent_station = ? AND parent = ? AND key = ? AND child_station = ?", parentStation, parent, key, childStation);
    return r ? toOpened(r) : null;
  }

  /// The efforts `createdBy`'s chats on `runtime` and `model` here since `since` ran at, the most used first (what
  /// chat_create runs when it is told no effort).
  effortsUsedBy(createdBy: string, runtime: string, model: string | null, since: number): { effort: string; n: number }[] {
    return this.#all(this.#effortsIndex ? EFFORTS_USED_BY : EFFORTS_USED_BY_BEFORE_INDEX, createdBy, runtime, model, since)
      .map((r) => ({ effort: r.effort as string, n: Number(r.n) }));
  }

  /// The sessions whose latest turn a restart cut off (`detail` 'other: cut off by restart', ended since `since`) and
  /// that no person let be since (`cut_off_let_be`), newest cut off first, `most` at most: what hub.ts offers to take up
  /// again after a restart, so a second restart still offers them (host_sessions `cut_off_kept`, the same statement).
  cutOffKept(since: number, most: number): string[] {
    return this.#all(CUT_OFF_KEPT, since, most).map((r) => String(r.session_key));
  }

  /// What a chat cut off by a restart was doing, for its line in the list of them (host_sessions `cut_off_detail`, the
  /// same statements): when it was cut off (its latest turn's end), its own agent's last words in `thread` by then (the first 140
  /// characters, on one line).
  cutOffDetail(key: string, thread: number | null): { at: number | null; last: string | null } {
    const row = this.#one(CUT_OFF_AT, key);
    const at = row !== undefined && typeof row.ended_at === "number" ? row.ended_at : null;
    // (its own agent's words, said by the time it was cut off: a chat several agents share has others' too)
    const last = thread === null ? undefined : this.#one(CUT_OFF_LAST, thread, key, at ?? Number.MAX_SAFE_INTEGER);
    return {
      at,
      last: last !== undefined && typeof last.text === "string" && last.text !== "" ? last.text : null,
    };
  }

  /// Whether a crash's cut off of `key` is taken up again by itself where the station is set to (hub.ts `recover`;
  /// host_sessions `crash_resumable`, the same statement): its latest turn is under way, has said no state it ends in
  /// but a wait (about a post or not) and asks nothing (a turn retried, as `endCutOff` binds its notice), and is not the resume of one a
  /// restart cut off (a crash it brings on itself: left for a person, so a crash loop never runs on by itself).
  crashResumable(key: string): boolean {
    const [last, before] = this.#all(CRASH_RESUMABLE, key);
    if (last === undefined || last.ended_at !== null) return false;
    // (a wait may say which progress post it is about; a turn that said nothing must ask nothing)
    if (!(last.declared === "waiting" || (last.declared === null && last.about_n === null))) return false;
    return !(last.kind === "resume" && before?.detail === "other: cut off by restart");
  }

  /// Whether an agent leads session `key` (chat_create for me): a chat cut off taken up after its leader
  /// (host_sessions `cut_off_led`, the same statement).
  cutOffLed(key: string): boolean {
    return this.#one(CUT_OFF_LED, key) !== undefined;
  }

  /// Chats cut off by a restart a person let be (hub.ts `dismissInterrupted`): each by its latest turn, so a later turn
  /// cut off is offered again.
  letCutOffBe(keys: readonly string[]): void {
    if (keys.length === 0) return;
    const at = this.now();
    this.#with(() => {
      for (const key of keys) this.#run(CUT_OFF_LET_BE, key, at);
    });
  }

  /// The profile session `key` was started on past its account's concurrency cap by a person (a retry or a reply to it
  /// queued), on which the cap never queues it again (accounts.ts `runOn`); null: none. Asked as each turn starts, so
  /// kept in memory once read (as `sessionWs`): only `admitOverCap` and deleting the session change it, and this
  /// station's writer alone writes it; read inside a transaction, it is not kept.
  capAdmitted(key: string): string | null {
    if (this.#capAdmittedOf.has(key)) return this.#capAdmittedOf.get(key)!;
    const row = this.#one(CAP_ADMITTED, key);
    const profile = row !== undefined && typeof row.profile === "string" && row.profile !== "" ? row.profile : null;
    if (!this.db.isTransaction) this.#capAdmittedOf.set(key, profile);
    return profile;
  }
  readonly #capAdmittedOf = new Map<string, string | null>();

  /// Session `key` was started on `profile` past its account's concurrency cap, as a person asked (`capAdmitted`).
  admitOverCap(key: string, profile: string): void {
    if (this.capAdmitted(key) === profile) return;
    this.#run(CAP_ADMIT, key, profile, this.now());
    if (this.db.isTransaction) this.#capAdmittedOf.delete(key);
    else this.#capAdmittedOf.set(key, profile);
  }

  /// The persisted post-rate-limit cooldown marks (`profile_spent`) ending at `since` or later, loaded once by
  /// `Accounts`: those ending before are deleted.
  listProfileSpent(since: number): ProfileSpentRow[] {
    this.#run(PROFILE_SPENT_PURGE, Math.trunc(since));
    const out: ProfileSpentRow[] = [];
    for (const r of this.#all(PROFILE_SPENT_LIST)) {
      const account = typeof r.account === "string" ? r.account : "";
      const scope = typeof r.scope === "string" ? r.scope : "";
      const spentAt = Number(r.spent_at);
      const untilAt = Number(r.until_at);
      const strikes = Math.max(1, Math.trunc(Number(r.strikes) || 1));
      if (account === "" || !Number.isFinite(spentAt) || !Number.isFinite(untilAt)) continue;
      out.push({ account, scope, spentAt, untilAt, strikes, isApi: Number(r.is_api) === 1 });
    }
    return out;
  }

  /// Persists an account's post-rate-limit cooldown mark (`profile_spent`).
  setProfileSpent(row: ProfileSpentRow): void {
    this.#run(PROFILE_SPENT_SET, row.account, row.scope, Math.trunc(row.spentAt), Math.trunc(row.untilAt), Math.max(1, Math.trunc(row.strikes)), row.isApi ? 1 : 0);
  }

  /// Removes a persisted cooldown mark (`scope` omitted: every scope of `account`).
  deleteProfileSpent(account: string, scope?: string): void {
    if (scope === undefined) this.#run(PROFILE_SPENT_DELETE_ALL, account);
    else this.#run(PROFILE_SPENT_DELETE, account, scope);
  }

  /// Removes only a persisted API-key credit cooldown mark for `account`.
  deleteProfileApiSpent(account: string): void {
    this.#run(PROFILE_SPENT_DELETE_API, account);
  }

  /// Who opened session `child` of this station, if another agent did.
  openerOf(child: string): Opened | null {
    const r = this.#one("SELECT * FROM opened_chats WHERE child_station = '' AND child = ?", child);
    return r ? toOpened(r) : null;
  }

  /// The sessions other than `session` whose agents wrote in its chats (a letter, an opener's first message, a post
  /// there), as each wrote it (another station's as `<station>/<session>`); `most` of them at most.
  agentAuthors(session: string, most: number): string[] | null {
    return agentWriters(this.db, session, most);
  }

  /// Whether session `key` came here from another station (`came_from`), began on one (`began_on`) or was ever put in
  /// here by a hand-over or move (`moved_in_sessions`, which nothing clears): a chat moved.
  movedHere(key: string): boolean {
    return this.#one("SELECT 1 AS moved FROM sessions WHERE key = ? AND (COALESCE(came_from, '') <> '' OR COALESCE(began_on, '') <> '')", key) !== undefined
      || this.#one("SELECT 1 AS moved FROM moved_in_sessions WHERE session = ?", key) !== undefined;
  }

  /// The chats session `parent` of this station opened, each with its station ('' this one) and whether `parent` is told
  /// of it as it ends its turns or ever was (`heard`, rows.ts LED_CHILDREN); `most` of them at most.
  ledChildren(parent: string, most: number): { childStation: string; child: string; heard: boolean }[] {
    return (this.#all(LED_CHILDREN, parent, most) as { child_station: string; child: string; heard: number }[])
      .map((r) => ({ childStation: r.child_station, child: r.child, heard: Number(r.heard) === 1 }));
  }

  /// Says the station the opener of session `child` of this station is on ('' this one): it was handed there since.
  setOpenerStation(child: string, parentStation: string): void {
    this.#run("UPDATE opened_chats SET parent_station = ? WHERE child_station = '' AND child = ?", parentStation, child);
  }

  /// An `opened_chats` row by `(childStation, child)`, if present.
  openedRecord(childStation: string, child: string): Opened | null {
    const r = this.#one("SELECT * FROM opened_chats WHERE child_station = ? AND child = ?", childStation, child);
    return r ? toOpened(r) : null;
  }

  /// How many chats `createdBy` started here since `since`, by runtime and model (what chat_create runs when it is told
  /// no model: sessions/model-choice.ts).
  modelsUsedBy(createdBy: string, since: number): { runtime: string; model: string | null; n: number }[] {
    return this.#all(MODELS_USED_BY, createdBy, since).map((r) => ({
      runtime: r.runtime as string,
      model: typeof r.model === "string" ? r.model : null,
      n: Number(r.n),
    }));
  }

  /// The chats this station's session `parent` opened, the first first.
  openedBy(parent: string): Opened[] {
    return this.#all("SELECT * FROM opened_chats WHERE parent_station = '' AND parent = ? ORDER BY created_at, rowid", parent).map(toOpened);
  }

  /// How a chat opened from here last ended a turn, as its station told.
  setOpenedState(childStation: string, child: string, state: string): void {
    this.#with((changes) => {
      // (its opener's row says whether a chat it leads is still at work: read/views opened's `active`)
      for (const r of this.#all("UPDATE opened_chats SET state = ? WHERE child_station = ? AND child = ? RETURNING parent, parent_station", state, childStation, child)) {
        if (r.parent_station === "") changes.push({ type: "session", key: r.parent as string });
      }
    });
  }

  /// Changes whether an opened chat is led by its opener (`for: "person"` sets `led = 0`).
  /// Emits `chatMark` and `session` for affected local sessions so clients refresh immediately.
  setOpenedLed(childStation: string, child: string, led: boolean): { changed: boolean; prev: Opened | null } {
    let changed = false;
    let prev: Opened | null = null;
    this.#with((changes) => {
      const existing = this.#one("SELECT * FROM opened_chats WHERE child_station = ? AND child = ?", childStation, child);
      if (!existing) return;
      prev = toOpened(existing);
      if (prev.led === led) return;
      this.#run("UPDATE opened_chats SET led = ? WHERE child_station = ? AND child = ?", led ? 1 : 0, childStation, child);
      changed = true;
      if (childStation === "") {
        changes.push({ type: "chatMark", thread: null, session: child }, { type: "session", key: child });
      }
      if (prev.parentStation === "") {
        changes.push({ type: "chatMark", thread: null, session: prev.parent }, { type: "session", key: prev.parent });
      }
    });
    return { changed, prev };
  }

  /// Silently unbinds a local child chat from a deleted cross-station parent (`parentUnbind`).
  /// Only updates rows matching `(child_station = '', child, parent, parent_station = peer OR '')` where `led IS NOT 0`,
  /// emitting `chatMark` and `session` when changed.
  unbindOpenedFromParent(child: string, parent: string, parentStation: string): boolean {
    let changed = false;
    this.#with((changes) => {
      const n = this.#run(
        "UPDATE opened_chats SET led = 0 WHERE child_station = '' AND child = ? AND parent = ? AND (parent_station = ? OR parent_station = '') AND led IS NOT 0",
        child,
        parent,
        parentStation,
      );
      if (n > 0) {
        changed = true;
        changes.push({ type: "chatMark", thread: null, session: child }, { type: "session", key: child });
      }
    });
    return changed;
  }

  /// Adopts a chat as led by `(parentStation, parent)` (`for: "me"`): updates an existing row preserving
  /// `key`/`title`/`link`/`created_at`, or inserts a new row with `key = "adopt:" + child`.
  adoptOpened(o: { childStation: string; child: string; parentStation: string; parent: string; title: string | null; link: string | null; openerTitle?: string | null }): { changed: boolean; prev: Opened | null } {
    let changed = false;
    let prev: Opened | null = null;
    this.#with((changes) => {
      const existing = this.#one("SELECT * FROM opened_chats WHERE child_station = ? AND child = ?", o.childStation, o.child);
      if (existing) {
        prev = toOpened(existing);
        if (prev.led === true && prev.parentStation === o.parentStation && prev.parent === o.parent) {
          const titleChanged = o.title !== null && o.title !== prev.title;
          const linkChanged = o.link !== null && o.link !== prev.link;
          if (titleChanged || linkChanged) {
            this.#run(
              "UPDATE opened_chats SET title = COALESCE(?, title), link = COALESCE(?, link) WHERE child_station = ? AND child = ?",
              o.title, o.link, o.childStation, o.child,
            );
            if (o.childStation === "") {
              changes.push({ type: "chatMark", thread: null, session: o.child }, { type: "session", key: o.child });
            }
            if (o.parentStation === "") {
              changes.push({ type: "chatMark", thread: null, session: o.parent }, { type: "session", key: o.parent });
            }
          }
          return;
        }
        this.#run(
          "UPDATE opened_chats SET parent_station = ?, parent = ?, title = COALESCE(?, title), link = COALESCE(?, link), opener_title = ?, led = 1 WHERE child_station = ? AND child = ?",
          o.parentStation, o.parent, o.title, o.link, o.openerTitle ?? null, o.childStation, o.child,
        );
        changed = true;
        if (o.childStation === "") {
          changes.push({ type: "chatMark", thread: null, session: o.child }, { type: "session", key: o.child });
        }
        if (o.parentStation === "") {
          changes.push({ type: "chatMark", thread: null, session: o.parent }, { type: "session", key: o.parent });
        }
        if (prev.parentStation === "" && (prev.parent !== o.parent || prev.parentStation !== o.parentStation)) {
          changes.push({ type: "chatMark", thread: null, session: prev.parent }, { type: "session", key: prev.parent });
        }
        return;
      }
      const at = this.now();
      this.#run(
        "INSERT INTO opened_chats (child_station, child, parent_station, parent, key, title, link, opener_title, led, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)",
        o.childStation, o.child, o.parentStation, o.parent, `adopt:${o.child}`, o.title, o.link, o.openerTitle ?? null, at,
      );
      changed = true;
      if (o.childStation === "") {
        changes.push({ type: "chatMark", thread: null, session: o.child }, { type: "session", key: o.child });
      }
      if (o.parentStation === "") {
        changes.push({ type: "chatMark", thread: null, session: o.parent }, { type: "session", key: o.parent });
      }
    });
    return { changed, prev };
  }

  /// The runtime sessions the session has run in, the first first, ending with the one it runs in now.
  /// The session that went on with `runtime`'s session `id` (its current one, or one it ran in before), the latest
  /// active if more did; null if none did.
  sessionOfRuntime(runtime: string, id: string): SessionRow | null {
    const r = this.#one(SESSION_OF_RUNTIME, runtime, id);
    return r === undefined ? null : this.getSession(r.key);
  }

  runtimeSessions(key: string): string[] {
    const current = this.getSession(key)?.runtimeSessionId ?? null;
    const ids: string[] = this.#all("SELECT id FROM runtime_sessions WHERE session_key = ? ORDER BY at, rowid", key).map((r) => r.id);
    return current === null ? ids : [...ids.filter((id) => id !== current), current];
  }

  /// Each recorded transcript's runtime and profile, in conversation order.
  runtimeSessionSources(key: string, known?: SessionRow): { id: string; runtime: string; profile: string | null }[] {
    const row = known ?? this.getSession(key);
    if (!row) return [];
    const sources = this.#all(`SELECT r.id, COALESCE(r.runtime, s.original_runtime, s.runtime) AS runtime, r.profile
      FROM sessions s CROSS JOIN runtime_sessions r ON r.session_key = s.key WHERE s.key = ? ORDER BY r.at, r.rowid`, key)
      .map((r) => ({ id: r.id as string, runtime: r.runtime as string, profile: (r.profile ?? null) as string | null }));
    const current = row.runtimeSessionId;
    if (current === null) return sources;
    const entry = sources.find((s) => s.id === current) ?? { id: current, runtime: row.runtime, profile: row.profile };
    return [...sources.filter((s) => s.id !== current), entry];
  }

  /// When session `key` went on from its runtime session `id`: when the next one it ran in began (null: none yet).
  leftAt(key: string, id: string): number | null {
    const r = this.#one(`SELECT MIN(n.at) AS at FROM runtime_sessions n
      WHERE n.session_key = ?1 AND n.at > (SELECT at FROM runtime_sessions WHERE session_key = ?1 AND id = ?2)`, key, id);
    return r?.at == null ? null : Number(r.at);
  }

  /// A primary-key-bounded page of every session's runtime sessions, after `(key, id)`.
  runtimeSessionsPage(after: { key: string; id: string } | null, limit = RUNTIME_SESSIONS_BATCH): RuntimeSessionRow[] {
    return (this.#all(RUNTIME_SESSIONS_PAGE, after?.key ?? "", after?.id ?? "", limit) as Json[]).map((r) => ({
      key: String(r.key),
      id: String(r.id),
      runtime: String(r.runtime),
      profile: r.profile == null ? null : String(r.profile),
      current: r.current == null ? null : String(r.current),
      archivedAt: r.archived_at == null ? null : Number(r.archived_at),
    }));
  }

  /// One transcript's source, with the same identity and fallback rules as the ordered list.
  runtimeSessionSource(key: string, id: string): RuntimeSource | null {
    return findRuntimeSource(key, id, (sql, ...args) => this.#one(sql, ...args),
      () => this.runtimeSessionSources(key).find((source) => source.id === id) ?? null);
  }

  /// A transcript is left unpacked while another shown or running session can still write it.
  transcriptInUse(runtime: string, id: string, except: string): boolean {
    return this.#one(TRANSCRIPT_IN_USE, id, runtime, except) !== undefined;
  }

  /// Whether a session other than those of `keys` goes on with this transcript (a whole conversation let go together:
  /// cloud-archive.ts `transcriptReferencedOutside`).
  transcriptReferencedOutside(runtime: string, id: string, keys: ReadonlySet<string>): boolean {
    return transcriptReferencedOutside(this.db, runtime, id, keys);
  }

  /// A conversation as its cloud archive sees it (store/cloud-archive.ts).
  cloudConversation(anchor: string): CloudConversation {
    return cloudConversation(this.db, anchor);
  }

  cloudReceipts(anchor: string): CloudReceipt[] {
    return cloudReceipts(this.db, anchor);
  }

  /// A receipt written if conversation `receipt.conversationKey`, read again in the same transaction, passes `still`.
  putCloudReceiptIf(receipt: CloudReceipt, still: (now: CloudConversation) => boolean, targetScope?: string): boolean {
    return this.#tx(() => {
      if (!still(cloudConversation(this.db, receipt.conversationKey))) return false;
      const prev = this.#one(
        "SELECT target_id, ws, origin, conversation_key, archive_id, manifest_key, manifest_sha256, target_scope FROM cloud_archives WHERE conversation_key = ?1 AND target_id = ?2",
        receipt.conversationKey,
        receipt.targetId,
      );
      if (prev !== undefined && String(prev.archive_id) !== receipt.archiveId) {
        cloudDeleteQueueEnqueueOne(
          this.db,
          {
            targetId: String(prev.target_id),
            ws: String(prev.ws),
            origin: prev.origin == null ? "" : String(prev.origin),
            conversationKey: String(prev.conversation_key),
            archiveId: String(prev.archive_id),
            manifestKey: String(prev.manifest_key),
            manifestSha256: prev.manifest_sha256 == null ? "" : String(prev.manifest_sha256),
          },
          this.now(), String(prev.target_scope ?? ""),
        );
      }
      putCloudReceipt(this.db, receipt, targetScope ?? this.#targetScope(receipt.targetId));
      return true;
    });
  }

  /// A receipt that no longer holds what is on the disk (a transcript packed since): sealed again next round.
  cloudReceiptStale(anchor: string, target: string): void {
    this.db.prepare("UPDATE cloud_archives SET has_transcripts = 0 WHERE conversation_key = ? AND target_id = ? AND evicted_at IS NULL").run(anchor, target);
  }

  /// A conversation's receipts marked as read again (brought back for a while: its eviction waits).
  touchCloudArchive(anchor: string, at: number): void {
    this.db.prepare("UPDATE cloud_archives SET touched_at = ?2 WHERE conversation_key = ?1").run(anchor, at);
  }

  /// A conversation wholly brought back: its receipts say it is on the disk again (each kept for a later eviction), read
  /// at `at` (its eviction waits a while from then).
  cloudBack(anchor: string, at: number): void {
    this.db.prepare("UPDATE cloud_archives SET evicted_at = NULL, touched_at = ?2 WHERE conversation_key = ?1").run(anchor, at);
  }

  /// Objects of a target the station took to be there that are not: never counted as uploaded again.
  cloudObjectsGone(target: string, keys: readonly string[]): void {
    const drop = this.db.prepare("DELETE FROM cloud_archive_objects WHERE target_id = ? AND key = ?");
    for (const k of keys) drop.run(target, k);
  }

  /// Count cold conversations that lose their last readable target. Old receipts without a scope need the same ID and binding.
  cloudStranded(change: readonly string[] | { before: [string, string][]; after: [string, string][] }): number {
    const { before, after } = "before" in change ? change : {
      before: change.map(id => [id, null]), after: [],
    };
    if (!before.length) return 0;
    const r = this.#one(`WITH prior AS (
        SELECT json_extract(value,'$[0]') id, json_extract(value,'$[1]') scope FROM json_each(?1)
      ), kept AS (
        SELECT json_extract(value,'$[0]') id, json_extract(value,'$[1]') scope FROM json_each(?2)
      )
      SELECT COUNT(DISTINCT c.conversation_key) AS n FROM cloud_archives c INDEXED BY cloud_archives_evicted
      WHERE c.evicted_at IS NOT NULL AND EXISTS (SELECT 1 FROM prior p WHERE
        c.target_scope=p.scope OR ((c.target_scope='' OR p.scope IS NULL) AND c.target_id=p.id))
      AND NOT EXISTS (SELECT 1 FROM cloud_archives o JOIN kept k ON
        o.target_scope=k.scope OR (o.target_scope='' AND o.target_id=k.id AND EXISTS (
          SELECT 1 FROM prior p WHERE p.id=k.id AND p.scope=k.scope))
        WHERE o.conversation_key=c.conversation_key AND o.evicted_at IS NOT NULL)`,
      JSON.stringify(before), JSON.stringify(after));
    return Number(r?.n ?? 0);
  }

  /// Number of pending remote cloud-archive deletions queued for any of `gone`.
  cloudDeletePending(gone: readonly string[]): number {
    return cloudDeletePending(this.db, gone, this.cloudDeleteRoutes?.().targets.filter(([id]) => gone.includes(id)).map(([, scope]) => scope));
  }

  cloudDeleteUnverified(gone: readonly string[]): boolean {
    return cloudDeleteUnverified(this.db, gone);
  }

  #targetScope(id: string): string {
    return this.cloudDeleteRoutes?.().targets.find(([target]) => target === id)?.[1] ?? "";
  }

  cloudDeleteQueueEnqueueOne(
    item: { targetId: string; ws: string; origin: string; conversationKey: string; archiveId: string; manifestKey: string; manifestSha256: string; chatKey?: string; candidates?: readonly string[] },
    targetScope?: string,
  ): void {
    this.#tx(() => cloudDeleteQueueEnqueueOne(this.db, item, this.now(), targetScope ?? this.#targetScope(item.targetId)));
  }

  retireOldGensNeeded(ws: string, targetId: string): number {
    return retireOldGensNeeded(this.db, ws, targetId);
  }

  clearRetireOldGens(ws: string, targetId: string, retiredAt: number): void {
    this.#tx(() => clearRetireOldGens(this.db, ws, targetId, retiredAt));
  }

  cloudDeleteQueueList(limit = 64, readyOnly = false, busy: readonly string[] = []): CloudDeleteItem[] {
    return cloudDeleteQueueList(this.db, limit, readyOnly, busy);
  }

  cloudDeleteQueueSetCandidates(id: number, candidates: readonly string[], chatKey?: string, bumpAttempts = false): void {
    this.#tx(() => cloudDeleteQueueSetCandidates(this.db, id, candidates, chatKey, bumpAttempts));
  }

  cloudDeleteQueueFail(id: number, error: string): void {
    this.#tx(() => cloudDeleteQueueFail(this.db, id, error));
  }

  cloudDeleteQueueDone(id: number): void {
    this.#tx(() => cloudDeleteQueueDone(this.db, id));
  }

  cloudArchivesForTarget(targetId: string, afterRowid = 0, limit = 500): { receipts: CloudReceipt[]; lastRowid: number } {
    return cloudArchivesForTarget(this.db, targetId, afterRowid, limit);
  }

  /// Candidate surviving sessions whose workspace is outside `<dataDir>/sessions/` (for async realpath alias matching).
  externalSiblingSessions(dataDir: string, exceptKey: string, realDataDir?: string | null): { sessions: { key: string; workspace: string; cloudEvictedAt: number | null }[]; truncated: boolean } {
    const likePrefix = (d: string) => `${join(d, "sessions").replace(/\\/g, "/").replace(/[%_]/g, "\\$&")}/%`;
    const p1 = likePrefix(dataDir);
    const p2 = realDataDir && realDataDir !== dataDir ? likePrefix(realDataDir) : p1;
    const rows = this.#all(
      "SELECT key, workspace, cloud_evicted_at FROM sessions WHERE key != ?1 AND workspace != '' AND replace(workspace, '\\', '/') NOT LIKE ?2 ESCAPE '\\' AND replace(workspace, '\\', '/') NOT LIKE ?3 ESCAPE '\\' LIMIT 1025",
      exceptKey,
      p1,
      p2,
    );
    const truncated = rows.length > 1024;
    const slice = truncated ? rows.slice(0, 1024) : rows;
    return {
      sessions: slice.map((r) => ({
        key: String(r.key),
        workspace: String(r.workspace),
        cloudEvictedAt: r.cloud_evicted_at == null ? null : Number(r.cloud_evicted_at),
      })),
      truncated,
    };
  }

  /// Any incomplete or unreadable sibling history prevents external file deletion.
  attachmentPathsForSessions(sessionKeys: readonly string[]): { paths: string[]; truncated: boolean } {
    if (sessionKeys.length === 0) return { paths: [], truncated: false };
    const keys = JSON.stringify(sessionKeys);
    const threads = this.#all(
      `SELECT DISTINCT ts.thread, t.cloud_evicted_at FROM thread_sessions AS ts INDEXED BY thread_sessions_session
       JOIN threads t ON t.id = ts.thread WHERE ts.session IN (SELECT value FROM json_each(?1)) LIMIT 513`,
      keys,
    );
    if (threads.length > 512) return { paths: [], truncated: true };
    const out = new Set<string>();
    for (const t of threads) {
      if (t.cloud_evicted_at != null || !collectAttachmentPaths(this.db, Number(t.thread), out)) return { paths: [], truncated: true };
    }
    return { paths: [...out], truncated: false };
  }

  /// The workspaces of conversations let go to the cloud with no receipt here (a station restored from a copy): where
  /// their archives are looked for, "" for the home one (bounded by the workspaces a station is in).
  cloudUnreceiptedWs(targetId?: string): string[] {
    if (targetId !== undefined && targetId !== "") {
      return this.#all(
        `SELECT DISTINCT COALESCE(s.ws, '') AS ws FROM sessions s INDEXED BY sessions_cloud_evicted WHERE s.cloud_evicted_at IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM cloud_archives c WHERE c.conversation_key = COALESCE(NULLIF(s.conv, ''), s.key) AND c.target_id = ?1) LIMIT 64`,
        targetId,
      ).map((r) => String(r.ws));
    }
    return this.#all(`SELECT DISTINCT COALESCE(s.ws, '') AS ws FROM sessions s INDEXED BY sessions_cloud_evicted WHERE s.cloud_evicted_at IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM cloud_archives c WHERE c.conversation_key = COALESCE(NULLIF(s.conv, ''), s.key)) LIMIT 64`)
      .map((r) => String(r.ws));
  }

  cloudObjectHeld(target: string, key: string): number | null {
    return cloudObjectHeld(this.db, target, key);
  }

  cloudObjectPut(target: string, key: string, sha256: string, size: number, stored = sha256, origSize = size, codec = "raw"): void {
    cloudObjectPut(this.db, target, key, sha256, size, this.now(), stored, origSize, codec);
  }

  cloudEvictedThreads(ids: readonly number[]): number[] {
    return cloudEvictedThreads(this.db, ids);
  }

  cloudEvictedSession(key: string): boolean {
    return cloudEvictedSession(this.db, key);
  }

  /// A conversation's chat and turns let go for its cloud archive, as `plan` checked it (false: it changed).
  cloudEvict(plan: CloudEvictPlan): boolean {
    return this.#with((changes) => {
      const done = this.#tx(() => cloudEvictInTx(this.db, plan, this.now()));
      if (done) {
        for (const id of plan.threads) changes.push({ type: "thread", id, entries: [] });
        for (const key of plan.members) changes.push({ type: "session", key });
      }
      return done;
    });
  }

  /// Rows of a cloud archive put back (store/cloud-archive.ts `cloudRestoreInTx`), a batch in one transaction.
  cloudRestoreRows(threads: readonly number[], rows: readonly CloudRow[], uploads?: ReadonlyMap<string, string>): number {
    return this.#tx(() => cloudRestoreInTx(this.db, threads, rows, uploads));
  }

  /// The chat of `threads` is on the disk again.
  cloudChatBack(threads: readonly number[]): void {
    this.#with((changes) => {
      this.#tx(() => this.db.prepare("UPDATE threads SET cloud_evicted_at = NULL WHERE id IN (SELECT value FROM json_each(?1))").run(JSON.stringify(threads)));
      for (const id of threads) changes.push({ type: "thread", id, entries: [] });
    });
  }

  /// The transcripts of `keys` are on the disk again.
  cloudTranscriptsBack(keys: readonly string[]): void {
    this.#with((changes) => {
      this.#tx(() => this.db.prepare("UPDATE sessions SET cloud_evicted_at = NULL WHERE key IN (SELECT value FROM json_each(?1))").run(JSON.stringify(keys)));
      for (const key of keys) changes.push({ type: "session", key });
    });
  }

  /// Whether any other session row (including archived ones) still references this transcript.
  transcriptReferenced(runtime: string, id: string, except: string): boolean {
    return this.#one(TRANSCRIPT_REFERENCED, id, runtime, except) !== undefined;
  }

  /// A primary-key-bounded page of session workspace/cwd paths for low-disk clone reclamation.
  sessionPathsPage(after: string, limit = SESSION_PATHS_BATCH): { key: string; workspace: string; cwd: string | null; archivedAt: number | null }[] {
    return (this.#all(SESSION_PATHS_PAGE, after, limit) as Json[]).map((r) => ({
      key: String(r.key),
      workspace: String(r.workspace),
      cwd: r.cwd === null || r.cwd === undefined ? null : String(r.cwd),
      archivedAt: r.archived_at === null || r.archived_at === undefined ? null : Number(r.archived_at),
    }));
  }

  setRunning(key: string, running: boolean): void {
    const next = flag(running);
    this.#with((changes) => {
      const was = this.#one("SELECT running FROM sessions WHERE key = ?", key)?.running;
      this.#run("UPDATE sessions SET running = ?1, last_active_at = ?2 WHERE key = ?3", next, this.now(), key);
      changes.push({ type: "session", key });
      if (was !== undefined && Number(was) !== next) changes.push({ type: "workload" });
    });
  }

  #updateSession(key: string, sql: string, ...args: Arg[]): void {
    this.#with((changes) => {
      this.#run(sql, ...args);
      changes.push({ type: "session", key });
    });
  }

  touch(key: string): void {
    this.#run("UPDATE sessions SET last_active_at = ? WHERE key = ?", this.now(), key);
  }

  /// Hides a session from lists, or shows it again, with its own chat (ThreadRow.home); `by` is MANUAL or AUTO. Its
  /// threads' entries stay where they are (in the database); one an older station wrote out to a file is brought back.
  setArchived(key: string, archived: boolean, by: string): void {
    this.#with((changes) => this.#setArchived(key, archived, by, changes));
  }

  /// Out of lists by hand: the chat archived itself, or its sessions archived with one of them by hand. No one is given
  /// what is said there until it is shown again, by hand or (a platform's thread) by a mention of its agent there (hub
  /// `acceptInTurn`); one archived by the station comes back with anything new said.
  manuallyArchived(thread: number): boolean {
    const r = this.#one("SELECT hidden_by FROM threads WHERE id = ?", thread);
    if (r === undefined || !this.#outOfLists(thread)) return false;
    if (r.hidden_by === MANUAL) return true;
    return this.#one("SELECT 1 FROM thread_sessions ts JOIN sessions s ON s.key = ts.session WHERE ts.thread = ? AND s.archived_by = ? LIMIT 1", thread, MANUAL) !== undefined;
  }

  /// Hides a chat of its own from lists, or shows it again; its sessions stay as they are.
  setThreadHidden(thread: number, hidden: boolean, by: string): void {
    this.#with((changes) => this.#setThreadHidden(thread, hidden, by, changes));
  }

  /// Names a chat, or (null) leaves it to be named by the first thing a person said in it.
  setThreadTitle(thread: number, title: string | null): void {
    this.#with((changes) => {
      this.#run("UPDATE threads SET title = ?1 WHERE id = ?2", title, thread);
      this.#titleRevisions.set(thread, this.titleRevision(thread) + 1);
      changes.push({ type: "thread", id: thread, entries: [] });
    });
  }

  /// A chat named by hand by another program (the reader serving devices, mesh/served.ts): as `setThreadTitle`.
  retitled(thread: number): void {
    this.#titleRevisions.set(thread, this.titleRevision(thread) + 1);
  }

  /// Changes even when a person writes the same title again; a pending generation must respect that choice.
  titleRevision(thread: number): number {
    return this.#titleRevisions.get(thread) ?? 0;
  }

  /// An explicitly requested generated title replaces the manual title in a single visible update.
  setGeneratedTitle(thread: number, title: string): void {
    this.#with((changes) => {
      const n = this.lastEntry(thread);
      this.#run(
        "UPDATE threads SET title = NULL, auto_title = ?1, auto_title_n = ?2, auto_title_changes = auto_title_changes + CASE WHEN auto_title IS NULL THEN 0 ELSE 1 END WHERE id = ?3",
        title, n, thread,
      );
      changes.push({ type: "thread", id: thread, entries: [] });
    });
  }

  /// The name a chat's agent gave it, as it stands: the name, the entry it came at, and how often it was changed since.
  autoTitle(thread: number): AutoTitle {
    const r = this.#one("SELECT auto_title, auto_title_n, auto_title_changes FROM threads WHERE id = ?", thread);
    return r ? { title: r.auto_title, n: r.auto_title_n ?? 0, changes: r.auto_title_changes } : { title: null, n: 0, changes: 0 };
  }

  /// Stores validated external links (e.g. Comma Task web/app links) on a thread; no-op when unchanged.
  setThreadLinks(thread: number, links: { web?: string; app?: string } | null): void {
    const raw = links !== null && (links.web !== undefined || links.app !== undefined) ? JSON.stringify(links) : null;
    const prev = this.#one("SELECT links FROM threads WHERE id = ?", thread);
    if (!prev || (prev.links ?? null) === raw) return;
    this.#with((changes) => {
      this.#run("UPDATE threads SET links = ?1 WHERE id = ?2", raw, thread);
      changes.push({ type: "thread", id: thread, entries: [] });
    });
  }

  /// Names a chat as its agent did: the first name, or (`changed`) another one, counted.
  setAutoTitle(thread: number, title: string, changed: boolean): void {
    this.#with((changes) => {
      const n = this.lastEntry(thread);
      this.#run(
        "UPDATE threads SET auto_title = ?1, auto_title_n = ?2, auto_title_changes = auto_title_changes + ?3 WHERE id = ?4",
        title, n, flag(changed), thread,
      );
      changes.push({ type: "thread", id: thread, entries: [] });
    });
  }

  /// How many messages people have written after `n`, up to the number the caller needs.
  peopleSaidAfter(thread: number, n: number, limit: number): number {
    return this.#one(PEOPLE_SAID_AFTER, thread, n, Math.max(0, Math.trunc(limit))).c;
  }

  /// The session's first post in a thread after entry `n`, including its entry number even if it has no ts.
  postAfter(session: string, thread: number, n: number): { n: number; ts: string | null } | null {
    if (this.#one(POST_BLOCKS_READY, thread, n)?.ready !== 1) {
      // The usual old-thread delivery is at the end, or just before this session's own post. Both answers are one
      // primary-key seek and need no historical markers. This read shares the batch's snapshot with every answer.
      const first = this.#one(POST_AFTER_FIRST, thread, n);
      if (!first) return null;
      if (first.kind === "message" && first.author_kind === "agent" && first.author === session) {
        return { n: first.n, ts: first.ts ?? null };
      }
      throw new PostBlocksUnavailable([{ thread, n }]);
    }
    const row = this.#one(POST_AFTER_INDEXED, thread, session, Math.floor(n / POST_BLOCK_SIZE), n);
    return row ? { n: row.n, ts: row.ts ?? null } : null;
  }

  /// First later posts for a batch, in its delivery order. Messages between the same two posts share an answer. The
  /// batch sees one snapshot even if another station is still writing during a handover.
  postsAfter(session: string, messages: readonly { thread: number; n: number }[]): (string | null)[] {
    const out: (string | null)[] = messages.map(() => null);
    const missing: PostPosition[] = [];
    if (messages.length === 0) return out;
    const ordered = messages.map((m, index) => ({ ...m, index })).sort((a, b) => a.thread - b.thread || a.n - b.n);
    this.db.exec("SAVEPOINT posts_after");
    try {
      let thread: number | undefined;
      let next: { n: number; ts: string | null } | null = null;
      let searched = false;
      let skip = false;
      for (const m of ordered) {
        if (thread !== m.thread) { thread = m.thread; searched = false; skip = false; }
        if (skip) continue;
        if (!searched || (next !== null && m.n >= next.n)) {
          try { next = this.postAfter(session, m.thread, m.n); }
          catch (error) {
            if (!(error instanceof PostBlocksUnavailable)) throw error;
            missing.push({ thread: m.thread, n: m.n });
            skip = true;
            continue;
          }
          searched = true;
        }
        if (next !== null) out[m.index] = next.ts;
      }
    } finally {
      this.db.exec("RELEASE posts_after");
    }
    if (missing.length !== 0) throw new PostBlocksUnavailable(missing);
    return out;
  }

  /// When anyone last read a thread (moved their read position), in ms; null if nobody has.
  lastReadAt(thread: number): number | null {
    return this.#one(LAST_READ_AT, thread).at;
  }

  /// The anchor session key of `key`'s conversation (`conv ?? key`).
  conversationOf(key: string): string {
    return conversationOf(this.db, key);
  }

  /// All owned sessions in conversation `anchor` (`conv = anchor OR key = anchor`).
  membersOf(anchor: string, limit?: number): string[] {
    return membersOf(this.db, anchor, limit);
  }

  /// Idempotent conversation grouping for `thread` (§3.2). Returns true if any session or thread changed.
  settleConversation(thread: number, born: string | null = null): boolean {
    return this.#with((changes) => {
      const touched = this.#tx(() => settleConversationInTx(this.db, thread, this.now(), born));
      for (const key of touched.sessions) changes.push({ type: "session", key });
      for (const id of touched.threads) changes.push({ type: "thread", id, entries: [] });
      return touched.sessions.length > 0 || touched.threads.length > 0;
    });
  }

  /// Members of conversation `anchor` that have not left their birth thread, or `[fallbackSession]` if all left.
  activeConversationMembers(anchor: string, fallbackSession: string): string[] {
    return activeConversationMembers(this.db, anchor, fallbackSession);
  }

  /// A session's own chat on the page (ThreadRow.home), resolved via `conversationOf(session)`.
  homeChat(session: string): ThreadRow | null {
    const r = this.#one(
      "SELECT * FROM threads WHERE home = COALESCE((SELECT NULLIF(conv, '') FROM sessions WHERE key = ?1), ?1) ORDER BY id LIMIT 1",
      session,
    );
    return r ? toThread(r) : null;
  }

  /// Chats of their own on the page (no session's home) still in lists.
  chatsOfTheirOwn(): ThreadRow[] {
    return this.#all("SELECT * FROM threads WHERE surface = ? AND home IS NULL AND hidden_at IS NULL", STILLFAIL_SURFACE).map(toThread);
  }

  #deleteMarks(marks: ReturnType<typeof deleteViewerMarks>, key: Arg): void {
    this.#run(this.#one(marks.choice).seek ? marks.indexed : marks.small, key);
  }

  cloudDeleteRoutes?: () => DeleteRoutes;
  cloudReplay?: {
    start(scope: string, count: number): number;
    submit(item: CloudReplay): void;
    busy(ws: string, domain: string, origin: string): boolean;
    pending?(ws: string, domain: string, origin: string, key: string): CloudReplay | undefined;
  };

  /// The pin and all invalidations must survive the same crash.
  saveCloudPin(write: () => void): void {
    this.#tx(write);
  }

  /// Forgets a session: its row, turns, deliveries, memberships and bindings, and the threads only it took part in,
  /// with their entries (or archive files) and reads.
  deleteSession(key: string, collectAttachments = false, mayDelete?: () => boolean, source?: "rollback" | CloudReplay, transfers?: UploadTransfer[], applyUploads?: () => void): string[] {
    const paths = new Set<string>();
    this.#with((changes) => {
      let ws: string | null = null;
      let deleted = false;
      const kept: number[] = [];
      const removed: number[] = [];
      let tails: { entries: number; letters: number } | undefined;
      let reanchored: { sessions: string[]; threads: number[]; newAnchor: string | null } = { sessions: [], threads: [], newAnchor: null };
      const unboundChildren: string[] = [];
      const notifiedParents: string[] = [];
      this.#tx(() => {
        const session = this.#one("SELECT ws, conv, created_at FROM sessions WHERE key = ?", key);
        const replay = typeof source === "object" ? source : undefined;
        if (replay && (key !== replay.key || session?.created_at !== replay.createdAt || session?.ws !== (replay.home ? null : replay.ws))) {
          throw new Error("The session changed during backup replay.");
        }
        if (mayDelete && !mayDelete()) throw new Error("The session has changed. Check it before you delete it.");
        if (session === undefined) return;
        applyUploads?.();
        deleted = true;
        ws = session.ws ?? null;
        const anchor = session.conv || key;
        reanchored = reanchorOnDeleteInTx(this.db, key);
        const hasRemaining = reanchored.sessions.length > 0 || (anchor !== key && this.#one("SELECT 1 FROM sessions WHERE (conv = ?1 OR key = ?1) AND key != ?2 LIMIT 1", anchor, key) !== undefined);
        const routes = this.cloudDeleteRoutes?.() ?? { home: "", owner: "", origins: [], targets: [] };
        const now = this.now();
        if (source !== "rollback") enqueueCloudDeletesOnDeleteInTx(this.db, anchor, !hasRemaining, reanchored.newAnchor, now, key, routes, replay, transfers);
        markRetireOldGensInTx(this.db, ws ?? replay?.ws ?? routes?.home ?? null, now, source === "rollback");
        if (this.#one("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'cloud_channel_sessions'") !== undefined) {
          this.#run("DELETE FROM cloud_channel_sessions WHERE chat_key = ?", key);
        }
        if (this.#one("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'cloud_channel_inbound'") !== undefined) {
          this.#run("DELETE FROM cloud_channel_inbound WHERE chat_key = ?", key);
        }
        const threads: number[] = this.#all("SELECT thread FROM thread_sessions WHERE session = ?", key).map((r) => r.thread);
        this.#run("DELETE FROM thread_sessions WHERE session = ?", key);
        this.#run("DELETE FROM slack_stops WHERE session = ?", key);
        // All of this session's deliveries go: clear its first one once instead of finding the next after every deletion.
        this.#run("DELETE FROM session_first WHERE session = ?", key);
        this.#run("DELETE FROM deliveries WHERE session = ?", key);
        this.#run("DELETE FROM comma_router_once_targets WHERE session = ?", key);
        this.#run("DELETE FROM letter_deliveries WHERE session = ?", key);
        this.#run("DELETE FROM turns WHERE session_key = ?", key);
        this.#run("DELETE FROM runtime_sessions WHERE session_key = ?", key);
        this.#run(sessionBindingsReady(this.db) ? SESSION_BINDINGS_DELETE : "DELETE FROM bindings WHERE session_key = ?", key);
        this.#run("DELETE FROM job_notices WHERE job_id IN (SELECT id FROM jobs WHERE session_key = ?)", key);
        this.#run("DELETE FROM jobs WHERE session_key = ?", key);
        this.#run("DELETE FROM session_up_job_scopes WHERE session = ?", key);
        this.#run("DELETE FROM widget_states WHERE session = ?", key);
        this.#deleteMarks(PIN_MARKS, key);
        this.#run("DELETE FROM transcript_lengths WHERE session = ?", key);
        this.#run("DELETE FROM session_usage WHERE session = ?", key);
        this.#run("DELETE FROM pending_proposals WHERE author = ?", key);
        this.#run("DELETE FROM session_creators WHERE session_key = ?", key);
        this.#run("DELETE FROM cap_admitted WHERE session = ?", key);
        this.#run("DELETE FROM session_compactions WHERE session = ?", key);
        this.#capAdmittedOf.delete(key);
        // Unbind surviving led children (never physically DELETE FROM opened_chats) so they become independent.
        for (const r of this.#all("UPDATE opened_chats SET led = 0 WHERE parent_station = '' AND parent = ? AND led IS NOT 0 RETURNING child_station, child", key)) {
          const ch = String(r.child ?? "");
          if (r.child_station === "" && ch !== "" && ch !== key && this.#one("SELECT 1 FROM sessions WHERE key = ?", ch) !== undefined) {
            unboundChildren.push(ch);
          }
        }
        // Notify surviving local parent so its opened list / waitingAsync refreshes immediately.
        for (const r of this.#all("SELECT o.parent FROM opened_chats o JOIN sessions p ON o.parent_station = '' AND p.key = o.parent WHERE o.child_station = '' AND o.child = ?", key)) {
          const p = String(r.parent ?? "");
          if (p !== "" && p !== key) notifiedParents.push(p);
        }
        this.#run("DELETE FROM sessions WHERE key = ?", key);
        this.#wsOf.delete(key);
        for (const [token, of] of this.#tokenKey) if (of === key) this.#tokenKey.delete(token);
        for (const thread of threads) {
          if (this.#one("SELECT 1 FROM thread_sessions WHERE thread = ? LIMIT 1", thread) !== undefined) {
            kept.push(thread);
            continue;
          }
          removed.push(thread);
          if (collectAttachments) collectAttachmentPaths(this.db, thread, paths);
          this.#run("DELETE FROM comma_router_once_targets WHERE id IN (SELECT id FROM comma_router_once WHERE thread = ?)", thread);
          this.#run("DELETE FROM comma_router_once WHERE thread = ?", thread);
          this.#run("DELETE FROM comma_router_connects WHERE thread = ?", thread);
          this.#run("DELETE FROM comma_task_participants WHERE thread = ?", thread);
          this.#run("DELETE FROM deliveries WHERE thread = ?", thread);
          this.#run("DELETE FROM deferred_files WHERE thread = ?", thread);
          this.#run("DELETE FROM entries WHERE thread = ?", thread);
          this.#run("DELETE FROM letter_deliveries WHERE thread = ?", thread);
          this.#run("DELETE FROM letters WHERE thread = ?", thread);
          this.#deleteMarks(READ_MARKS, thread);
          this.#deleteMarks(DISMISSED_MARKS, thread);
          this.#run("DELETE FROM closed_cards WHERE thread = ?", thread);
          this.#run("DELETE FROM entry_proposals WHERE thread = ?", thread);
          this.#run("DELETE FROM proposal_outcomes WHERE thread = ?", thread);
          this.#run("DELETE FROM open_proposals WHERE thread = ?", thread);
          this.#run("DELETE FROM pending_proposals WHERE thread = ?", thread);
          this.#run("DELETE FROM card_choices WHERE thread = ?", thread);
          this.#deleteMarks(KEPT_MARKS, thread);
          this.#deleteMarks(HIDDEN_MARKS, thread);
          this.#deleteMarks(SHOWN_MARKS, thread);
          this.#deleteMarks(MUTED_MARKS, thread);
          this.#run("DELETE FROM threads WHERE id = ?", thread);
        }
        // SQLite can reuse these rowids before the next export, even in a surviving thread.
        if (removed.length) {
          const row = this.#one("SELECT (SELECT MAX(rowid) FROM entries) AS entries, (SELECT MAX(rowid) FROM letters) AS letters");
          tails = { entries: Number(row?.entries ?? 0), letters: Number(row?.letters ?? 0) };
        }
      });
      if (!deleted) return;
      this.#sessionWorkspaceChanged();
      changes.push({ type: "sessionRemoved", key, ws, ...(tails && { tails }) });
      // Clients drop what they keep of the threads that went with it.
      for (const id of removed) changes.push({ type: "threadRemoved", id, ws });
      for (const id of kept) changes.push({ type: "thread", id, entries: [] });
      for (const s of reanchored.sessions) changes.push({ type: "session", key: s });
      for (const id of reanchored.threads) changes.push({ type: "thread", id, entries: [] });
      for (const ch of unboundChildren) changes.push({ type: "chatMark", thread: null, session: ch }, { type: "session", key: ch });
      for (const p of notifiedParents) changes.push({ type: "session", key: p });
    });
    return [...paths];
  }

  // ── chats handed over one at a time (replica/handover.ts, store/handover.ts) ──

  /// The threads sessions `keys` take part in after `after`, at most `limit`: what a chat handed over sends.
  chatThreads(keys: readonly string[], after: number, limit = handover.PAGE): number[] {
    return handover.chatThreads(this.db, keys, after, limit);
  }

  /// A page of a chat's rows of `table` (store/handover.ts `chatPage`).
  chatPage(table: handover.ChatTable, of: number | string, after: handover.After, limit = handover.PAGE, keys: readonly string[] = []): Json[] {
    return handover.chatPage(this.db, table, of, after, limit, keys);
  }

  /// A page of another station's chat's rows put in (store/handover.ts `importRows`), one transaction: its sessions say
  /// `ctx.ws` (not shown) until `showChat`. `ctx` says what was put in.
  /// `id`: the hand-over's, whose ctx is kept with the rows (`handover_in`, `importCtx`).
  importRows(ctx: handover.ImportCtx, table: handover.ChatTable, rows: Json[], id?: string): void {
    this.importPages(ctx, [{ table, rows }], id);
  }

  /// Pages of several tables of another station's chat put in, in their order, in one transaction (`importRows`'s).
  importPages(ctx: handover.ImportCtx, pages: readonly { table: handover.ChatTable; rows: Json[] }[], id?: string): void {
    this.#with((changes) => {
      const touched: handover.Touched = { sessions: new Set(), threads: new Set() };
      this.#tx(() => {
        for (const p of pages) handover.importRows(this.db, ctx, p.table, p.rows, touched);
        if (id !== undefined) this.#run("INSERT INTO handover_in (id, ctx) VALUES (?1, ?2) ON CONFLICT (id) DO UPDATE SET ctx = ?2", id, JSON.stringify(ctx));
      });
      for (const key of touched.sessions) this.#wsOf.delete(key);
      for (const key of touched.sessions) changes.push({ type: "session", key });
      for (const id of touched.threads) changes.push({ type: "thread", id, entries: [] });
      for (const c of touched.marks ?? []) {
        // (a read put in: its number as it is here)
        if (c.type === "read" && c.n === null) c.n = this.readPosition(c.viewer, c.thread);
        changes.push(c);
      }
      if (touched.sessions.size > 0) this.#sessionWorkspaceChanged();
    });
  }

  /// What a hand-over that failed put in (`ctx`), taken out: its sessions put in anew deleted, those there before as
  /// they were, the threads it put in anew gone.
  /// What hand-over `id` put in here so far, as kept with its rows (null: nothing, or it ended).
  importCtx(id: string): handover.ImportCtx | null {
    const r = this.#one("SELECT ctx FROM handover_in WHERE id = ?", id);
    return r === undefined ? null : (JSON.parse(r.ctx as string) as handover.ImportCtx);
  }

  /// Hand-over `id` ended (shown, or dropped): what it put in is kept no more.
  forgetImport(id: string): void {
    this.#run("DELETE FROM handover_in WHERE id = ?", id);
  }

  dropImport(ctx: handover.ImportCtx): void {
    const fresh = this.#with((changes) => {
      const fresh = this.#tx(() => handover.dropImport(this.db, ctx));
      for (const s of ctx.made.sessions) {
        this.#wsOf.delete(s.key);
        changes.push({ type: "session", key: s.key });
      }
      return fresh;
    });
    for (const key of fresh) this.deleteSession(key, false, undefined, "rollback");
    this.#with((changes) => {
      for (const id of this.#tx(() => handover.dropEmptyThreads(this.db, ctx))) changes.push({ type: "threadRemoved", id });
    });
    this.#sessionWorkspaceChanged();
  }

  /// Sessions `keys` put in from another station shown: of workspace `ws` (null: the home one) from now on; one handed
  /// from here before and back now is no longer said to be there (`handed_over`).
  showChat(keys: readonly string[], ws: string | null): void {
    this.#with((changes) => {
      const settledSessions = new Set<string>();
      const settledThreads = new Set<number>();
      this.#tx(() => {
        for (const key of keys) {
          this.#run("UPDATE sessions SET ws = ? WHERE key = ?", ws, key);
          if (this.#run("DELETE FROM handed_over WHERE session = ?", key) > 0) changes.push({ type: "moved", key, station: null, ws, thread: null, there: null });
        }
        const birthIds = new Set<number>();
        for (const key of keys) for (const tid of birthThreadsOf(this.db, key)) birthIds.add(tid);
        const now = this.now();
        for (const tid of birthIds) {
          const touched = settleConversationInTx(this.db, tid, now, null);
          for (const s of touched.sessions) settledSessions.add(s);
          for (const id of touched.threads) settledThreads.add(id);
        }
      });
      for (const key of keys) {
        this.#wsOf.delete(key);
        this.#handed.delete(key);
        changes.push({ type: "session", key });
        for (const t of this.sessionThreads(key)) changes.push({ type: "thread", id: t.thread.id, entries: [] });
      }
      for (const s of settledSessions) if (!keys.includes(s)) changes.push({ type: "session", key: s });
      for (const id of settledThreads) changes.push({ type: "thread", id, entries: [] });
      this.#sessionWorkspaceChanged();
    });
  }

  /// Sessions `keys` said gone to `station` (`goneTo`) whose hand-over did not go after all, nor are they there: no longer
  /// said to be there, in sight here as they were (replica/handover.ts `#mend`). One out of sight here, or said to be at
  /// another station, is left as it is.
  notGone(keys: readonly string[], station: string): string[] {
    const back: string[] = [];
    this.#with((changes) => {
      this.#tx(() => {
        for (const key of keys) {
          const row = this.#one("SELECT ws FROM sessions WHERE key = ?", key);
          if (row === undefined || (row.ws as string | null)?.startsWith(handedWs("")) === true) continue;
          if (this.#run("DELETE FROM handed_over WHERE session = ? AND station = ?", key, station) === 0) continue;
          back.push(key);
          changes.push({ type: "moved", key, station: null, ws: (row.ws as string | null) ?? null, thread: null, there: null });
        }
      });
      for (const key of back) {
        this.#handed.delete(key);
        this.#wsOf.delete(key);
        changes.push({ type: "session", key });
      }
      if (back.length > 0) this.#sessionWorkspaceChanged();
    });
    return back;
  }

  /// Sessions `keys` handed to `station`: where each went kept with its chat's thread here and there, then out of sight
  /// here (`goneTo`, then `shownThere`, at once).
  handOff(keys: readonly string[], station: string, home: string | null, threads: Record<string, { thread: number | null; there: number | null }>): void {
    this.goneTo(keys, station, threads);
    this.shownThere(keys, home);
    this.deliveredThere(keys);
  }

  /// Sessions `keys` went to `station` (the hand-over's `gone`): where each went kept, with its chat's thread here and
  /// there, so what its platforms say goes there (hub `movedTo`); still in sight here, as it went, until that station
  /// shows it (`shownThere`): a device is pointed there only once it is there to be read.
  goneTo(keys: readonly string[], station: string, threads: Record<string, { thread: number | null; there: number | null }>): void {
    this.#with(() => {
      this.#tx(() => {
        for (const key of keys) {
          const row = this.#one("SELECT ws FROM sessions WHERE key = ?", key);
          if (row === undefined) continue;
          const ws = (row.ws as string | null) ?? null;
          if (ws?.startsWith(handedWs("")) === true) continue;
          const t = threads[key] ?? { thread: null, there: null };
          this.#run("INSERT INTO handed_over (session, station, ws, thread, there, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT (session) DO UPDATE SET station = ?2, ws = ?3, thread = ?4, there = ?5, at = ?6", key, station, ws, t.thread, t.there, this.now());
        }
      });
      for (const key of keys) this.#handed.delete(key);
    });
  }

  /// Sessions `keys`, gone (`goneTo`), shown where they went: out of sight here (`handedWs`: `home` names the home
  /// one's), devices told where (`moved`), in one step.
  shownThere(keys: readonly string[], home: string | null): void {
    this.#with((changes) => {
      this.#tx(() => {
        for (const key of keys) {
          const row = this.#one("SELECT ws FROM sessions WHERE key = ?", key);
          const h = this.#one("SELECT * FROM handed_over WHERE session = ?", key);
          if (row === undefined || h === undefined) continue;
          const ws = (row.ws as string | null) ?? null;
          if (ws?.startsWith(handedWs("")) === true) continue;
          // Gone from here for anywhere: no longer the station it came here from that its row says (`from`).
          this.#run("UPDATE sessions SET ws = ?, came_from = NULL WHERE key = ?", handedWs(ws ?? home ?? ""), key);
          changes.push({ type: "moved", key, station: h.station as string, ws, thread: (h.thread as number | null) ?? null, there: (h.there as number | null) ?? null });
        }
      });
      for (const key of keys) {
        this.#wsOf.delete(key);
        this.#handed.delete(key);
        changes.push({ type: "session", key });
      }
      this.#sessionWorkspaceChanged();
    });
  }

  /// What sessions `keys` had yet to be handed here went with them, the last of it once they were out of sight here
  /// (handed there, store/handover.ts `deliveries`): none of it is handed to their agent here again should they come
  /// back.
  deliveredThere(keys: readonly string[]): void {
    this.#with((changes) => {
      const changed: string[] = [];
      this.#tx(() => {
        const now = this.now();
        for (const key of keys) {
          if (this.#run("UPDATE deliveries SET delivered_at = ?2 WHERE session = ?1 AND delivered_at IS NULL", key, now) > 0) {
            changed.push(key);
          }
        }
      });
      for (const key of changed) changes.push({ type: "session", key });
    });
  }

  /// Of sessions `keys`, those this station has in sight: a row of its own (`ws` none or a workspace's), not one put
  /// out of sight (handed away, coming, a retirement's leftover). One statement whatever their number.
  liveOf(keys: readonly string[]): string[] {
    if (keys.length === 0) return [];
    return this.#all(`SELECT key FROM sessions WHERE key IN (SELECT value FROM json_each(?1))
      AND (ws IS NULL OR (ws NOT LIKE 'handed:%' AND ws NOT LIKE 'coming:%' AND ws NOT LIKE 'retired:%'))`, JSON.stringify(keys)).map((r) => String(r.key));
  }

  /// Where session `key` was handed (null: it was not, or came back): kept in memory once read.
  handedTo(key: string): HandedChat | null {
    if (this.#handed.has(key)) return this.#handed.get(key)!;
    const r = this.#one("SELECT * FROM handed_over WHERE session = ?", key);
    const h: HandedChat | null = r === undefined ? null : { session: key, station: r.station, ws: r.ws ?? null, thread: r.thread ?? null, there: r.there ?? null, at: r.at };
    if (!this.db.isTransaction) this.#handed.set(key, h);
    return h;
  }
  readonly #handed = new Map<string, HandedChat | null>();

  /// A page of moves after `after`. Recovery omits the workspace to include unfinished handovers too.
  handedChats(after: string, limit: number, workspace?: string | null): HandedChat[] {
    const rows = workspace === undefined
      ? this.#all("SELECT * FROM handed_over WHERE session > ? ORDER BY session LIMIT ?", after, limit)
      : this.#all(`SELECT h.session, h.station, h.ws, h.thread, h.there, h.at
          FROM handed_over h JOIN sessions s ON s.key = h.session
          WHERE h.session > ? AND (h.ws IS NULL OR ? IS NULL OR h.ws = ?) AND s.ws LIKE 'handed:%'
          ORDER BY h.session LIMIT ?`, after, workspace, workspace, limit);
    return rows.map((r) => ({ session: r.session, station: r.station, ws: r.ws ?? null, thread: r.thread ?? null, there: r.there ?? null, at: r.at }));
  }

  /// What a chat handed here is told of it, once, as its next turn starts (`untoldMovedNote`): said anew where it came
  /// here before.
  setMovedNote(session: string, text: string): void {
    this.#run("INSERT INTO moved_notes (session, text, told_at) VALUES (?1, ?2, NULL) ON CONFLICT (session) DO UPDATE SET text = ?2, told_at = NULL", session, text);
    this.#movedUntold.add(session);
  }

  /// The sessions that came through connect `id`, at most `limit` (what a connect's move waits for).
  sessionsOfConnect(id: string, limit: number, after = ""): string[] {
    return this.#all("SELECT key FROM sessions WHERE connect = ? AND key > ? ORDER BY key LIMIT ?", id, after, limit).map((r) => r.key as string);
  }

  /// The sessions of workspace `ws` (null: the home one's, which say none) after `after`, at most `limit`, handed ones
  /// (`handedWs`) with them.
  sessionsOfWs(ws: string | null, home: string | null, after: string, limit: number): string[] {
    const named = ws === null ? home : ws;
    // (each by the index of a workspace's sessions, sessions_of_ws, then the two merged)
    const page = "SELECT key FROM sessions WHERE COALESCE(ws, '') = ? AND key > ? ORDER BY key LIMIT ?";
    const own = this.#all(page, ws ?? "", after, limit);
    // (the home one's sessions say its id too: those from before workspaces were written say none, a station enrolled
    // since writes the home's id, as hub `ofWorkspace` takes both; the move drill's A had every chat so, 2026-11-14)
    const named_ = ws === null && home !== null && home !== "" ? this.#all(page, home, after, limit) : [];
    const handed = this.#all(page, handedWs(named ?? ""), after, limit);
    return [...new Set([...own, ...named_, ...handed].map((r) => r.key as string))].sort().slice(0, limit);
  }

  /// `sessionsOfWs`'s page (the same keys in the same order) as a page of sessions (`SessionPage`), read in one
  /// statement: each session's row, where it was handed (kept as `handedTo` keeps it) and the accounts its runtime
  /// sessions ran on.
  sessionPageOfWs(ws: string | null, home: string | null, after: string, limit: number): SessionPage {
    const named = ws === null ? home : ws;
    const branch = "SELECT * FROM (SELECT * FROM sessions WHERE COALESCE(ws, '') = ? AND key > ? ORDER BY key LIMIT ?)";
    const homeToo = ws === null && home !== null && home !== "";
    const ran = "(SELECT json_group_array(profile) FROM (SELECT profile, MIN(id) AS first FROM runtime_sessions WHERE session_key = u.key AND profile IS NOT NULL GROUP BY profile ORDER BY first))";
    const sql = `SELECT u.*, CASE WHEN u.compactions > 0 THEN (SELECT times FROM session_compactions WHERE session = u.key) END AS compaction_times, h.station AS h_station, h.ws AS h_ws, h.thread AS h_thread, h.there AS h_there, h.at AS h_at, ${ran} AS h_ran FROM (${[branch, ...(homeToo ? [branch] : []), branch].join(" UNION ALL ")}) u LEFT JOIN handed_over h ON h.session = u.key ORDER BY u.key LIMIT ?`;
    const args: Arg[] = [ws ?? "", after, limit, ...(homeToo ? [home, after, limit] : []), handedWs(named ?? ""), after, limit, limit];
    const rows: SessionRow[] = [];
    const ranOf = new Map<string, string[]>();
    for (const r of this.#all(sql, ...args)) {
      const key = r.key as string;
      if (!this.db.isTransaction) this.#handed.set(key, r.h_station === null || r.h_station === undefined ? null : { session: key, station: r.h_station, ws: r.h_ws ?? null, thread: r.h_thread ?? null, there: r.h_there ?? null, at: r.h_at });
      ranOf.set(key, JSON.parse((r.h_ran as string | null) ?? "[]") as string[]);
      rows.push(toSession(r));
    }
    return new SessionPage(this, rows.map((r) => r.key), rows, ranOf);
  }

  /// What a page of sessions is read with at once (move/: a plan's modules): their rows (given, or read as first asked),
  /// the sessions of each one's still.fail home chat, the accounts their runtime sessions ran on, each one statement for
  /// the page and one for the sessions a home chat brings that the page lacks; a session not of the page is read alone.
  sessionPage(keys: readonly string[], rows?: readonly SessionRow[]): SessionPage {
    return new SessionPage(this, keys, rows);
  }

  /// Of sessions `keys`: those that are the home of a still.fail chat, with that chat's sessions (`homeChat`: its first
  /// such thread), in one statement.
  stillfailHomes(keys: readonly string[]): Map<string, string[]> {
    const out = new Map<string, string[]>();
    if (keys.length === 0) return out;
    const first = new Map<string, number>();
    const ownedP = "(p.ws IS NULL OR (p.ws NOT LIKE 'handed:%' AND p.ws NOT LIKE 'coming:%'))";
    const sql = `SELECT kind, id, k, surface, member FROM (
        SELECT 0 AS kind, t.id AS id, j.value AS k, t.surface AS surface, m.session AS member, m.joined_at AS j, m.rowid AS r
          FROM json_each(?1) j
          JOIN sessions s ON s.key = j.value
          JOIN threads t INDEXED BY threads_home ON t.home = COALESCE(NULLIF(s.conv, ''), s.key)
          LEFT JOIN thread_sessions m ON m.thread = t.id
        UNION ALL
        SELECT 1 AS kind, 0 AS id, j.value AS k, ?3 AS surface, p.key AS member, 0 AS j, 0 AS r
          FROM json_each(?1) j
          JOIN sessions s ON s.key = j.value
          JOIN sessions p INDEXED BY sessions_conv_grouped
            ON p.conv IS NOT NULL AND p.conv != p.key
           AND p.conv = COALESCE(NULLIF(s.conv, ''), s.key)
           AND ${ownedP}
        UNION ALL
        SELECT 1 AS kind, 0 AS id, s.key AS k, ?3 AS surface, s.conv AS member, 0 AS j, 0 AS r
          FROM sessions s
          WHERE s.key IN (SELECT value FROM json_each(?1))
            AND s.conv IS NOT NULL AND s.conv != '' AND s.conv != s.key
      ) ORDER BY kind, id, j, r LIMIT ?2`;
    for (const r of this.#all(sql, JSON.stringify(keys), keys.length * 64, STILLFAIL_SURFACE)) {
      const home = r.k as string;
      if (r.kind === 0) {
        if (!first.has(home)) first.set(home, r.id as number);
        if (first.get(home) !== r.id || r.surface !== STILLFAIL_SURFACE) continue;
      }
      const list = out.get(home) ?? [];
      if (typeof r.member === "string" && !list.includes(r.member)) list.push(r.member);
      out.set(home, list);
    }
    return out;
  }

  /// The accounts sessions `keys`' runtime sessions ran on, each session's in the order its runtime sessions are kept
  /// (by id), in one statement.
  ranOnOf(keys: readonly string[]): Map<string, string[]> {
    const out = new Map<string, string[]>();
    if (keys.length === 0) return out;
    for (const r of this.#all("SELECT session_key, profile, MIN(id) AS first FROM runtime_sessions WHERE session_key IN (SELECT value FROM json_each(?)) AND profile IS NOT NULL GROUP BY session_key, profile ORDER BY session_key, first LIMIT ?", JSON.stringify(keys), keys.length * 64)) {
      const list = out.get(r.session_key as string) ?? [];
      list.push(r.profile as string);
      out.set(r.session_key as string, list);
    }
    return out;
  }

  /// No chat of a connect's thread runs on another station any more (one handed back here).
  dropConnectThreadStation(connect: string, channel: string, threadTs: string): void {
    this.#run("DELETE FROM connect_threads WHERE connect = ? AND channel = ? AND thread_ts = ?", connect, channel, threadTs);
  }

  // ── single-session bindings ──

  /// The session a single-session connect delivers into, if one is bound.
  binding(connect: string): string | null {
    const r = this.#one("SELECT session_key FROM bindings WHERE connect = ?", connect);
    return r ? r.session_key : null;
  }

  /// Binds a connect to a session, or unbinds it (null) so its next message starts a new one.
  setBinding(connect: string, session: string | null): void {
    this.#with((changes) => {
      const before = this.binding(connect);
      if (session !== null) this.#run("INSERT OR REPLACE INTO bindings (connect, session_key) VALUES (?, ?)", connect, session);
      else this.#run("DELETE FROM bindings WHERE connect = ?", connect);
      const keys = [...new Set([before, session].filter((k): k is string => k !== null))].sort(byBytes);
      for (const key of keys) changes.push({ type: "session", key });
    });
  }

  /// Connects bound to each session (by session key, in the BTreeMap's order).
  listBindings(): Map<string, string[]> {
    const out = new Map<string, string[]>();
    for (const r of this.#all("SELECT connect, session_key FROM bindings")) out.set(r.session_key, [...(out.get(r.session_key) ?? []), r.connect]);
    return new Map([...out].sort(([a], [b]) => byBytes(a, b)));
  }

  /// Whether a session has a binding, after the session-binding lookup is ready.
  preparedSessionBound(key: string): boolean { return this.#one(SESSION_BINDINGS_EXISTS, key) !== undefined; }

  // ── threads ──

  getThread(id: number): ThreadRow | null {
    const r = this.#one("SELECT * FROM threads WHERE id = ?", id);
    return r ? toThread(r) : null;
  }

  threadAt(surface: string, channel: string, threadTs: string): ThreadRow | null {
    surface = ownName(surface);
    const r = this.#one(
      "SELECT t.*, EXISTS (SELECT 1 FROM deferred_files df WHERE df.thread = t.id AND df.resolved_at IS NULL) AS has_deferred FROM threads t WHERE t.surface = ? AND t.channel = ? AND t.thread_ts = ?",
      surface, channel, threadTs,
    );
    return r ? toThread(r) : null;
  }

  /// The threads at CHANNEL/THREAD_TS on any surface (an agent names a conversation without its surface).
  threadsAt(channel: string, threadTs: string): ThreadRow[] {
    return this.#all("SELECT * FROM threads WHERE channel = ? AND thread_ts = ? ORDER BY id", channel, threadTs).map(toThread);
  }

  /// The thread at this address, made if new.
  openThread(surface: string, channel: string, threadTs: string, title: string | null, createdBy: string | null): ThreadRow {
    return this.openThreadOf(surface, channel, threadTs, title, createdBy, null);
  }

  /// The thread at this address, made if new as `home`'s own chat (ThreadRow.home).
  openThreadOf(surface: string, channel: string, threadTs: string, title: string | null, createdBy: string | null, home: string | null): ThreadRow {
    surface = ownName(surface);
    this.#run(
      THREAD_INSERT_IF_ABSENT,
      surface, channel, threadTs, title, createdBy, this.now(), home,
    );
    const thread = this.threadAt(surface, channel, threadTs);
    if (thread === null) throw new Error(`thread ${surface} ${channel}/${threadTs} not made`);
    return thread;
  }

  /// The thread a platform message is in: the one it was said in, else the one it starts.
  threadOfMessage(surface: string, channel: string, ts: string): ThreadRow | null {
    surface = ownName(surface);
    const said = this.#one(
      "SELECT t.* FROM entries e JOIN threads t ON t.id = e.thread WHERE t.surface = ? AND t.channel = ? AND e.ts = ? LIMIT 1",
      surface, channel, ts,
    );
    return said ? toThread(said) : this.threadAt(surface, channel, ts);
  }

  /// Makes a session take part in a thread, posting through `connect`, or hear it again after it left. False if it
  /// already did.
  joinThread(thread: number, session: string, connect: string): boolean {
    connect = ownName(connect);
    return this.#with((changes) => {
      if (this.#one("SELECT 1 FROM thread_sessions WHERE thread = ? AND session = ? AND left_at IS NULL", thread, session) !== undefined) {
        return false;
      }
      const now = this.now();
      const sRow = this.#one("SELECT scope FROM sessions WHERE key = ?", session) as { scope?: string } | undefined;
      const tRow = sRow?.scope === "thread"
        ? (this.#one("SELECT channel, thread_ts FROM threads WHERE id = ?", thread) as { channel?: string; thread_ts?: string } | undefined)
        : undefined;
      const isBirthCandidate =
        sRow?.scope === "thread" &&
        typeof tRow?.channel === "string" &&
        tRow.channel !== "" &&
        typeof tRow?.thread_ts === "string" &&
        tRow.thread_ts !== "" &&
        session.endsWith(`:${tRow.channel}:${tRow.thread_ts}`);

      if (!isBirthCandidate) {
        const joined = this.#run(MEMBER_JOIN_IF_NEEDED, thread, session, connect, now) > 0;
        if (joined) {
          changes.push({ type: "session", key: session });
          changes.push({ type: "thread", id: thread, entries: [] });
        }
        return joined;
      }

      let joined = false;
      let settled: { sessions: string[]; threads: number[] } = { sessions: [], threads: [] };
      const body = () => {
        const isBorn =
          this.#one("SELECT 1 FROM thread_sessions WHERE session = ? LIMIT 1", session) === undefined &&
          this.#one("SELECT 1 FROM turns WHERE session_key = ? LIMIT 1", session) === undefined &&
          this.#one("SELECT 1 FROM chat_shares WHERE session = ? LIMIT 1", session) === undefined;
        joined = this.#run(MEMBER_JOIN_IF_NEEDED, thread, session, connect, now) > 0;
        if (joined) settled = settleConversationInTx(this.db, thread, now, isBorn ? session : null);
      };
      if (this.db.isTransaction) body();
      else this.#tx(body);
      if (joined) {
        changes.push({ type: "session", key: session });
        changes.push({ type: "thread", id: thread, entries: [] });
        for (const s of settled.sessions) if (s !== session) changes.push({ type: "session", key: s });
        for (const id of settled.threads) if (id !== thread) changes.push({ type: "thread", id, entries: [] });
      }
      return joined;
    });
  }

  /// A session stops hearing a thread it takes part in, until someone mentions it there (hub `acceptInTurn`). It stays
  /// a member: it still reads the thread and can post there. False if it was not hearing it.
  leaveThread(thread: number, session: string): boolean {
    return this.#with((changes) => {
      const left = this.#run("UPDATE thread_sessions SET left_at = ? WHERE thread = ? AND session = ? AND left_at IS NULL", this.now(), thread, session) > 0;
      if (left) {
        changes.push({ type: "session", key: session });
        changes.push({ type: "thread", id: thread, entries: [] });
      }
      return left;
    });
  }

  /// Whether a session left a thread it takes part in through `connect` (leaveThread) and was not mentioned there since.
  leftThread(session: string, connect: string, channel: string, threadTs: string): boolean {
    connect = ownName(connect);
    return (
      this.#one(
        `SELECT 1 FROM thread_sessions m JOIN threads t ON t.id = m.thread
         WHERE m.session = ? AND m.connect = ? AND t.channel = ? AND t.thread_ts = ? AND m.left_at IS NOT NULL LIMIT 1`,
        session, connect, channel, threadTs,
      ) !== undefined
    );
  }

  threadSessions(thread: number): Membership[] {
    return this.#all("SELECT * FROM thread_sessions WHERE thread = ? ORDER BY joined_at, rowid", thread).map(toMembership);
  }

  /// Whether an agent in this thread has a watch running, without reading its completed jobs.
  hasActiveWatch(thread: number): boolean {
    return this.#active(HAS_ACTIVE_WATCH, HAS_ACTIVE_WATCH_BEFORE_UPGRADE, thread).length !== 0;
  }

  /// Whether this session has a watch running, without reading its completed jobs.
  hasSessionActiveWatch(session: string): boolean {
    return this.#active(HAS_SESSION_ACTIVE_WATCH, HAS_SESSION_ACTIVE_WATCH_BEFORE_UPGRADE, session).length !== 0;
  }

  /// A thread of this session by the address the agent names it with, and how the session posts there.
  sessionThread(session: string, channel: string, threadTs: string): SessionThread | null {
    const r = this.#one(
      "SELECT t.*, EXISTS (SELECT 1 FROM deferred_files df WHERE df.thread = t.id AND df.resolved_at IS NULL) AS has_deferred, ts.connect FROM thread_sessions ts JOIN threads t ON t.id = ts.thread WHERE ts.session = ? AND t.channel = ? AND t.thread_ts = ?",
      session, channel, threadTs,
    );
    return r ? toSessionThread(r) : null;
  }

  /// One thread of a session, by its id, and the connect it posts through there.
  sessionThreadById(session: string, thread: number): SessionThread | null {
    const r = this.#one(SESSION_THREAD_BY_ID, thread, session);
    return r ? toSessionThread(r) : null;
  }

  /// A session's own chat among those it joined, with the same order as sessionThreads.
  sessionHomeThread(session: string): SessionThread | null {
    const r = this.#one(SESSION_HOME_THREAD, session);
    return r ? toSessionThread(r) : null;
  }

  /// The threads a still.fail chat can copy people's messages to (rows.ts CC_THREADS_SQL).
  ccThreads(thread: number): SessionThread[] {
    return indexedCcThreads(this.db, thread).map(toSessionThread);
  }

  /// The threads a session takes part in, most recently joined first, with the connect it posts through in each.
  /// Every one of them: for what must see all (a share, an archive); what an agent is told of or the station decides by
  /// looks at the recent ones (`recentSessionThreads`), and `limit` gives the first few.
  sessionThreads(session: string, limit = -1): SessionThread[] {
    return this.#all(
      "SELECT t.*, ts.connect FROM thread_sessions ts JOIN threads t ON t.id = ts.thread WHERE ts.session = ? ORDER BY ts.joined_at DESC, ts.rowid DESC LIMIT ?",
      session, limit,
    ).map(toSessionThread);
  }

  /// The threads of a session its agent is told of and what it answers is looked for in: its own chat, the ones it heard
  /// from last (by the latest thread's order, once prepared) and the ones it joined last, at most `limit`, read by
  /// indexes and limits however many threads it joined (a chat that posts each release in a new Slack thread joins
  /// thousands). `more`: it takes part in others too.
  recentSessionThreads(session: string, limit = RECENT_THREADS): { threads: SessionThread[]; more: boolean } {
    const recent = recentThreadRows(this.db, session, limit);
    if (recent.unprepared) this.requestLatestThread?.(session);
    return { threads: recent.rows.map(toSessionThread), more: recent.more };
  }

  /// The latest thread when its order is ready, or undefined while an old multi-chat session needs preparation.
  /// Read readiness and the answer together so another writer cannot change them between the two.
  latestThreadIfReady(session: string): SessionThread | null | undefined {
    const attempt = this.#one(LATEST_THREAD_ATTEMPT, session)!;
    if (attempt._latest_version !== LATEST_THREAD_VERSION)
      throw new Error(`latest thread index version ${attempt._latest_version ?? "missing"} is incompatible with ${LATEST_THREAD_VERSION}`);
    if (attempt._latest_ready !== 1 && attempt._latest_members > 1) return undefined;
    return attempt.id === null ? null : toSessionThread(attempt);
  }

  /// The thread a session last heard from: where the station's own notices go and whose connect's name the agent goes
  /// by. Falls back to the thread it joined last when it has heard nothing yet.
  latestThread(session: string): SessionThread | null {
    const ready = this.latestThreadIfReady(session);
    if (ready !== undefined) return ready;
    // A synchronous caller keeps its exact immediate answer until the old session is prepared.
    this.requestLatestThread?.(session);
    const latest = this.#one(
      `SELECT t.*, ts.connect FROM thread_sessions ts JOIN threads t ON t.id = ts.thread
       WHERE ts.session = ?
       ORDER BY (SELECT d.rowid FROM deliveries d INDEXED BY deliveries_session
                 WHERE d.session = ts.session AND d.thread = ts.thread ORDER BY d.rowid DESC LIMIT 1) DESC,
                ts.joined_at DESC, ts.rowid DESC LIMIT 1`,
      session,
    );
    return latest ? toSessionThread(latest) : null;
  }

  /// Threads with their sessions, last entry, latest message and the viewer's unread count, most recently said in
  /// first: those of one session, one thread, or all.
  /// What a session's chat is called by: its thread said in last (as `listThreads` orders them) and, for one whose title may
  /// come from them (not a still.fail chat's: read/views.ts `titleOf`), its first person's words. Null when it has none.
  /// A row's lookups, not a list's: titles are asked of every chat a list of checks names.
  sessionChat(session: string): { thread: ThreadRow; firstText: string | null } | null {
    // Most sessions have just their own chat. This one cached statement reads the version, at most two memberships,
    // and the answer in one snapshot, without starting a transaction or preparing an order for that common case.
    const small = this.#one(SESSION_CHAT_SMALL, session)!;
    if (small._session_chat_version !== SESSION_CHAT_VERSION)
      throw new Error(`session chat index version ${small._session_chat_version ?? "missing"} is incompatible with ${SESSION_CHAT_VERSION}`);
    let r: Json | null;
    if (small._member_count < 2) r = small.id === null ? null : small;
    else {
      try { r = indexedSessionChat(this.db, session); }
      catch (error) {
        if (!(error instanceof SessionChatUnavailable)) throw error;
        this.requestSessionChat?.(session);
        // This synchronous path also names phone-grant events: while an old session is prepared it must say the title
        // at once, as before, rather than delay or invent it. Prepared sessions use the bounded lookup above.
        r = this.#one(
          `SELECT t.* FROM thread_sessions m JOIN threads t ON t.id = m.thread WHERE m.session = ?
           ORDER BY (SELECT e.at FROM entries e WHERE e.thread = t.id ORDER BY e.n DESC LIMIT 1) DESC, t.created_at DESC, t.id DESC LIMIT 1`,
          session,
        ) ?? null;
      }
    }
    if (!r) return null;
    const thread = toThread(r);
    return { thread, firstText: thread.surface === STILLFAIL_SURFACE ? null : this.firstText(thread.id) };
  }

  listThreads(viewer: string, session: string | null, thread: number | null, unread: "count" | "none" = "count"): ThreadSummary[] {
    const base = "SELECT t.*, COALESCE(r.n, 0) AS read_n FROM threads t LEFT JOIN reads r ON r.thread = t.id AND r.viewer = ?1";
    const rows =
      thread !== null
        ? this.#all(`${base} WHERE t.id = ?2`, viewer, thread)
        : session !== null
          ? this.#all(`${base} WHERE t.id IN (SELECT thread FROM thread_sessions WHERE session = ?2)`, viewer, session)
          : this.#all(base, viewer);
    const summaries: ThreadSummary[] = rows.map((r) => {
      const t = toThread(r);
      const read: number = r.read_n;
      return {
        sessions: this.threadSessions(t.id),
        last: this.lastEntry(t.id),
        lastMessage: this.#lastSaid(t.id),
        read,
        unread: unread === "none" ? 0 : this.#unreadCount(viewer, t.id, read),
        people: this.#threadPeople(t.id, t.surface),
        firstText: this.firstText(t.id),
        letters: this.#letterCount(t.id),
        lettersLast: this.lastLetter(t.id),
        thread: t,
      };
    });
    const said = (t: ThreadSummary) => t.lastMessage?.createdAt ?? 0;
    summaries.sort((a, b) => said(b) - said(a) || b.thread.createdAt - a.thread.createdAt || b.thread.id - a.thread.id);
    return summaries;
  }

  /// People of a connect's threads among the station's latest `limit`: what a connecting platform learns. Order and
  /// limit all threads first, as listThreads does; only then look up people for the threads of this connect.
  recentConnectPeople(connect: string, limit: number): { thread: number; people: string[] }[] {
    return recentConnectPeople(this.db, connect, limit);
  }

  /// The unfiltered chat_list, with full details only for the selected chats.
  recentChatList(ws: string | null, home: string | null, limit: number): RecentChatList {
    const { ids, total } = recentChatIds(this.db, ws, home, limit);
    const threads = ids.flatMap((id) => {
      const thread = this.getThread(id);
      if (thread === null) return [];
      return [{ thread, sessions: this.threadSessions(id), lastMessage: this.#lastSaid(id),
        firstText: thread.title === null && thread.autoTitle === null ? this.firstText(id) : null }];
    });
    const keys = new Set(threads.flatMap((t) => t.sessions.map((m) => m.session)));
    const sessions = [...keys].flatMap((key) => {
      const s = this.getSession(key);
      return s === null ? [] : [{ key: s.key, title: s.title, archivedAt: s.archivedAt, ws: s.ws, runtime: s.runtime, model: s.model, effort: s.effort, running: s.running, createdBy: s.createdBy }];
    });
    return { threads, sessions, total };
  }

  searchChatList(ws: string | null, home: string | null, limit: number, query: string, filter?: ChatListFilter): RecentChatList {
    return searchChats(this.db, ws, home, limit, query, (id) => this.#lastSaid(id), undefined, filter);
  }

  /// The thread's latest message as merged, for lists.
  lastMessage(thread: number): MessageRow | null {
    const r = this.#one(this.#legacySaid ? LEGACY_LAST_MESSAGE : LAST_MESSAGE, thread);
    return r ? toMessage(r) : null;
  }

  /// The time used by auto-archive; an unknown answer waits for the requested chat's bounded preparation.
  lastMessageAtForArchive(thread: number): { known: boolean; at: number | null } {
    return archiveLastRead(this.db, thread);
  }

  /// How many letters the thread has (rows.ts isLetter), in either way.
  #letterCount(thread: number): number {
    // (those kept as entries before letters had their own log, and those of it)
    const apart = this.lastLetter(thread);
    return apart + (this.#one("SELECT letters FROM thread_state WHERE thread = ?", thread)?.letters ?? 0);
  }

  /// The thread's latest message that is not a letter (rows.ts isLetter), for lists: what they show and sort by.
  #lastSaid(thread: number): MessageRow | null {
    const r = this.#one("SELECT m.* FROM thread_state t JOIN merged m ON m.thread = t.thread AND m.n = t.said_n WHERE t.thread = ?", thread);
    return r ? toMessage(r) : null;
  }

  /// Messages after the viewer's read position that are not the viewer's own (nor of a Slack user they are), nor
  /// letters (rows.ts isLetter), capped at 100.
  unreadCount(viewer: string, thread: number): number {
    return this.#unreadCount(viewer, thread, this.readPosition(viewer, thread));
  }

  /// How many messages the thread has, everyone's, less letters (rows.ts isLetter).
  messageCount(thread: number): number {
    if (this.#legacySaid) return this.#one(LEGACY_UNREAD, thread, -1, "[]").c;
    return this.#one(MESSAGE_COUNT, thread).c;
  }

  /// Whether a still.fail chat's starter has anything unread. Null asks the sidebar state worker to finish an old run.
  unreadForArchive(viewer: string, thread: number): boolean | null {
    // The read position, last message and its boundary must describe the same snapshot while other stations write.
    this.db.exec("SAVEPOINT archive_unread");
    try {
      const read = this.readPosition(viewer, thread);
      const head = this.#legacySaid ? legacySaidReadHead(this.db, thread)
        : { known: true, row: this.#one(SAID_LATEST, thread) };
      if (!head.known) return null;
      const latest = head.row;
      if (!latest || latest.n <= read) return false;
      if (latest.author_kind !== "person" || latest.author !== viewer) return true;
      const boundary = saidBoundary(this.#one(SAID_STATE, thread), latest);
      if (boundary.known) return boundary.other !== null && boundary.other > read;
      if (this.#legacySaid && legacySaidThreadNeedsDrain(this.db, thread)) {
        const near = legacySaidReadBoundary(this.db, thread, latest.n, latest.author);
        return near.known ? near.other !== null && near.other > read : null;
      }
      const previous = this.#all(this.#legacySaid ? LEGACY_SAID_SCAN : SAID_SCAN, thread, latest.n, SAID_BATCH_SIZE);
      if (previous.some((p) => p.n > read && (p.author_kind !== "person" || p.author !== viewer))) return true;
      if (previous.length < SAID_BATCH_SIZE || previous.at(-1)!.n <= read) return false;
      return null;
    } finally { this.db.exec("RELEASE archive_unread"); }
  }

  // ── entries ──

  /// Records something said. A message already recorded in that thread (Slack delivers to every connect in the channel,
  /// and redelivers) is the same message: its n comes back with `fresh` false and nothing changes. For a new message,
  /// `before` runs under the write lock; `inserted` runs there after the new entry has its number. Either may throw
  /// to roll back, and must only do bounded, synchronous work. If another writer has the lock, MessageWriteBusy says
  /// nothing was written and the caller may retry later.
  /// `files`: unfetched platform files of the message, recorded in the same transaction and told after it is committed
  /// (a message kept without them could never get them: its redelivery is the same message).
  insertMessage(m: NewMessage, before?: () => void, inserted?: (n: number) => void, files?: readonly DeferredFileRow[]): [number, boolean] {
    return this.#with((changes) => {
      const existing = this.messageNumberAt(m.thread, m.ts);
      if (existing !== null) return [existing, false];
      const card = m.card ?? undefined;
      const options = m.options ?? undefined;
      const entry = this.#append(
        {
          agentIdentity: m.agentIdentity, thread: m.thread, n: 0, kind: "message", target: null, ts: m.ts, authorKind: m.authorKind,
          author: m.author, text: m.text, attachments: m.attachments ?? [], quotes: m.quotes ?? [], declared: m.declared ?? null,
          client: m.client ?? null, profile: m.profile ?? null, runtime: m.runtime ?? null,
          // An options card is kept as options too (what stations and clients from before cards read).
          options: options ?? (card !== undefined && card !== null && typeof card === "object" && card.type === "options" ? card.options : undefined),
          card: card ?? (options === undefined ? undefined : optionsCard(options)),
          at: m.at ?? this.now(),
          ...(m.letter !== undefined ? { letter: m.letter } : {}),
          ...(m.change !== undefined ? { change: m.change } : {}),
          // (kept only valid whole, as the Pion station keeps one (`station_ops::valid_code`): a code over a client's
          // bounds, a title over 4,000 units, is none, its text read instead)
          ...(m.notice !== undefined && validCode(asNotice(m.text, m.notice)) ? { noticeCode: asNotice(m.text, m.notice) } : {}),
          ...(m.proposal !== undefined ? { proposal: m.proposal } : {}),
          ...(m.fromBot === true ? { fromBot: true } : {}),
        },
        changes,
        before,
        before !== undefined,
        undefined,
        files !== undefined && files.length > 0 ? (n) => { inserted?.(n); this.#recordDeferredFilesIn(m.thread, n, files); } : inserted,
      );
      if (files !== undefined && files.length > 0) changes.push({ type: "thread", id: m.thread, entries: [] });
      return [entry.n, true];
    });
  }

  /// A platform edit: an edit entry with the message's new words, and the station's code of them where they are its
  /// notice's (kept as `insertMessage` keeps one: only valid; the cores' edit rule, client/i18n/notice-edit-vectors.json,
  /// gives new words that code or none). The thread, or null for a message the station never recorded or one whose
  /// words did not change.
  editMessage(surface: string, channel: string, threadTs: string, ts: string, text: string, notice?: NoticeCode): number | null {
    return this.#editMessage(surface, channel, threadTs, ts, text, false, notice) ?? null;
  }

  /// The same edit, or undefined when its old edit lookup must first be prepared off the station thread.
  editMessageIfReady(surface: string, channel: string, threadTs: string, ts: string, text: string, notice?: NoticeCode): number | null | undefined {
    return this.#editMessage(surface, channel, threadTs, ts, text, true, notice);
  }

  #editMessage(surface: string, channel: string, threadTs: string, ts: string, text: string, bounded: boolean, notice?: NoticeCode): number | null | undefined {
    surface = ownName(surface);
    return this.#with((changes) => {
      const thread = this.threadAt(surface, channel, threadTs);
      if (thread === null) return null;
      const message = bounded ? this.messageAtIfReady(thread.id, ts) : this.#messageAt(thread.id, ts);
      if (message === undefined) return undefined;
      if (message === null || message.text === text) return null;
      this.#append(
        {
          agentIdentity: undefined, thread: message.thread, n: 0, kind: "edit", target: message.n, ts: null,
          authorKind: message.authorKind, author: message.author, text, attachments: message.attachments, quotes: message.quotes,
          declared: null, client: null, profile: null, runtime: null, options: undefined, card: undefined, at: this.now(),
          ...(notice !== undefined && validCode(asNotice(text, notice)) ? { noticeCode: asNotice(text, notice) } : {}),
        },
        changes,
      );
      return message.thread;
    });
  }

  /// What message n says since its latest edit; null for one never edited. Its edits all come after it.
  editedText(thread: number, n: number): string | null {
    const r = this.#one("SELECT text FROM entries WHERE thread = ?1 AND target = ?2 AND n > ?2 AND kind = 'edit' ORDER BY n DESC LIMIT 1", thread, n);
    return r === undefined ? null : r.text;
  }

  /// Brings in what message n was recorded without (its files, the message it quotes): an edit entry, as a platform's.
  /// Preserves any attachments already resolved on a prior edit so late completion never drops downloaded files.
  completeMessage(thread: number, n: number, text: string, attachments: Attachment[]): void {
    this.#with((changes) => {
      const row = this.#one("SELECT * FROM entries WHERE thread = ? AND n = ? AND kind = 'message'", thread, n);
      if (row === undefined) return;
      const message = toEntry(row);
      const latestEdit = this.#one(
        "SELECT text, attachments FROM entries WHERE thread = ?1 AND target = ?2 AND n > ?2 AND kind = 'edit' ORDER BY n DESC LIMIT 1",
        thread,
        n,
      );
      const currentText = latestEdit !== undefined ? String(latestEdit.text ?? "") : message.text;
      const existingAttachments: Attachment[] = latestEdit !== undefined ? ((parsed(latestEdit.attachments) as Attachment[] | null) ?? []) : message.attachments;
      const merged = [...existingAttachments];
      for (const a of attachments) {
        if (!merged.some((e) => e.path === a.path)) merged.push(a);
      }
      if (currentText === text && merged.length === existingAttachments.length) return;
      this.#append(
        {
          agentIdentity: undefined, thread, n: 0, kind: "edit", target: n, ts: null,
          authorKind: message.authorKind, author: message.author, text, attachments: merged, quotes: message.quotes,
          declared: null, client: null, profile: null, runtime: null, options: undefined, card: undefined, at: this.now(),
        },
        changes,
      );
    });
  }

  /// Records unfetched platform files attached to message `n` in `thread`, preserving order and ignoring duplicates.
  recordDeferredFiles(thread: number, n: number, files: readonly DeferredFileRow[]): void {
    if (files.length === 0) return;
    this.#with((changes) => {
      this.#recordDeferredFilesIn(thread, n, files);
      changes.push({ type: "thread", id: thread, entries: [] });
    });
  }

  /// The rows of `recordDeferredFiles`, written where the caller's transaction is; what they change is told by the caller.
  #recordDeferredFilesIn(thread: number, n: number, files: readonly DeferredFileRow[]): void {
    const existing = this.#one("SELECT COALESCE(MAX(ord), -1) AS max_ord FROM deferred_files WHERE thread = ? AND n = ?", thread, n);
    let ord = Number(existing?.max_ord ?? -1) + 1;
    for (const f of files) {
      const fid = deferredFileId(f);
      const uploadName = safeUploadName(fid, f.name);
      const thumbUrl = typeof f.thumbUrl === "string" && f.thumbUrl !== "" ? f.thumbUrl : null;
      const width = typeof f.width === "number" && Number.isFinite(f.width) && f.width > 0 ? Math.trunc(f.width) : null;
      const height = typeof f.height === "number" && Number.isFinite(f.height) && f.height > 0 ? Math.trunc(f.height) : null;
      this.#run(
        "INSERT OR IGNORE INTO deferred_files (thread, n, file_id, name, size, url, ord, thumb_url, width, height, upload_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        thread, n, fid, f.name, f.size, f.url, ord++, thumbUrl, width, height, uploadName,
      );
    }
  }

  /// Unfetched platform files for the given message numbers in `thread`, in original order (indexed & bounded).
  deferredFiles(thread: number, ns: readonly number[]): Map<number, DeferredFileRow[]> {
    const out = new Map<number, DeferredFileRow[]>();
    if (ns.length === 0) return out;
    const rows = this.#all(
      "SELECT n, file_id, name, size, url, thumb_url, width, height, upload_name FROM deferred_files WHERE thread = ? AND n IN (SELECT value FROM json_each(?)) AND resolved_at IS NULL ORDER BY n, ord LIMIT 500",
      thread,
      JSON.stringify(ns),
    );
    for (const r of rows) {
      const n = Number(r.n);
      let list = out.get(n);
      if (list === undefined) {
        list = [];
        out.set(n, list);
      }
      list.push(toDeferredFileRow(r));
    }
    return out;
  }

  /// All occurrences of `fileId` recorded for `thread` (resolved or unresolved), in message order (indexed & bounded).
  deferredFilesById(thread: number, fileId: string): { n: number; resolvedAt: number | null; file: DeferredFileRow }[] {
    return this.#all(
      "SELECT n, file_id, name, size, url, thumb_url, width, height, upload_name, resolved_at FROM deferred_files WHERE thread = ? AND file_id = ? ORDER BY n, ord LIMIT 500",
      thread,
      fileId,
    ).map((r) => ({
      n: Number(r.n),
      resolvedAt: r.resolved_at === null || r.resolved_at === undefined ? null : Number(r.resolved_at),
      file: toDeferredFileRow(r),
    }));
  }

  /// O(1) indexed, session-scoped lookup of a deferred platform file by its deterministic upload basename (`safeUploadName`).
  /// Enforces thread membership via `thread_sessions (thread, session)` so a session can only access files in threads it belongs to.
  deferredFileForSession(session: string, uploadName: string): { thread: ThreadRow; connect: string; file: DeferredFileRow } | null {
    if (uploadName === "") return null;
    const row = this.#one(
      `SELECT t.*, ts.connect AS ts_connect,
              df.file_id AS df_file_id, df.name AS df_name, df.size AS df_size, df.url AS df_url,
              df.thumb_url AS df_thumb_url, df.width AS df_width, df.height AS df_height, df.upload_name AS df_upload_name
       FROM deferred_files df INDEXED BY deferred_files_by_upload_name
       JOIN thread_sessions ts ON ts.thread = df.thread AND ts.session = ?1
       JOIN threads t ON t.id = df.thread
       WHERE df.upload_name = ?2
       ORDER BY df.resolved_at IS NOT NULL, df.n DESC
       LIMIT 1`,
      session,
      uploadName,
    );
    if (row !== undefined) {
      return { thread: toThread(row), connect: String(row.ts_connect), file: toDeferredFileRow(row, "df_") };
    }
    // Compatibility fallback for rows imported via handover from an older station before `upload_name` existed.
    const dash = uploadName.indexOf("-");
    if (dash <= 0) return null;
    const prefix = uploadName.slice(0, dash);
    const candidates = this.#all(
      `SELECT t.*, ts.connect AS ts_connect,
              df.file_id AS df_file_id, df.name AS df_name, df.size AS df_size, df.url AS df_url,
              df.thumb_url AS df_thumb_url, df.width AS df_width, df.height AS df_height, df.upload_name AS df_upload_name
       FROM deferred_files df INDEXED BY deferred_files_by_file_id
       JOIN thread_sessions ts ON ts.thread = df.thread AND ts.session = ?1
       JOIN threads t ON t.id = df.thread
       WHERE df.file_id = ?2
       ORDER BY df.resolved_at IS NOT NULL, df.n DESC
       LIMIT 20`,
      session,
      prefix,
    );
    for (const c of candidates) {
      const f = toDeferredFileRow(c, "df_");
      if (safeUploadName(f.id, f.name) === uploadName) {
        return { thread: toThread(c), connect: String(c.ts_connect), file: f };
      }
    }
    return null;
  }

  /// Atomically attaches a downloaded file to every unresolved message in `thread` referencing `fileId` (merging with
  /// existing attachments and preserving the latest edited text) and marks those rows resolved.
  resolveDeferredFile(thread: number, fileId: string, attachment: Attachment): number[] {
    return this.#with((changes) => {
      const ns = this.#all("SELECT DISTINCT n FROM deferred_files WHERE thread = ? AND file_id = ? AND resolved_at IS NULL ORDER BY n LIMIT 500", thread, fileId).map((r) => Number(r.n));
      const now = this.now();
      for (const n of ns) {
        const row = this.#one("SELECT * FROM entries WHERE thread = ? AND n = ? AND kind = 'message'", thread, n);
        if (row === undefined) continue;
        const message = toEntry(row);
        const latestEdit = this.#one(
          "SELECT text, attachments FROM entries WHERE thread = ?1 AND target = ?2 AND n > ?2 AND kind = 'edit' ORDER BY n DESC LIMIT 1",
          thread,
          n,
        );
        const text = latestEdit !== undefined ? String(latestEdit.text ?? "") : message.text;
        const current: Attachment[] = latestEdit !== undefined ? ((parsed(latestEdit.attachments) as Attachment[] | null) ?? []) : message.attachments;
        if (!current.some((a) => a.path === attachment.path)) {
          this.#append(
            {
              agentIdentity: undefined, thread, n: 0, kind: "edit", target: n, ts: null,
              authorKind: message.authorKind, author: message.author, text, attachments: [...current, attachment], quotes: message.quotes,
              declared: null, client: null, profile: null, runtime: null, options: undefined, card: undefined, at: now,
            },
            changes,
          );
        }
      }
      this.#run("UPDATE deferred_files SET resolved_at = ? WHERE thread = ? AND file_id = ? AND resolved_at IS NULL", now, thread, fileId);
      if (ns.length > 0 && changes.length === 0) changes.push({ type: "thread", id: thread, entries: [] });
      return ns;
    });
  }

  /// Looks up a previously downloaded platform file on this station for `(scope, fileId)`.
  downloadedFile(scope: string, fileId: string): { name: string; size: number; path: string } | null {
    const r = this.#one("SELECT name, size, path FROM downloaded_files WHERE scope = ? AND file_id = ?", scope, fileId);
    return r === undefined ? null : { name: String(r.name), size: Number(r.size), path: String(r.path) };
  }

  /// Records where a platform file was downloaded on this station so later or cross-session fetches reuse it, pruning
  /// entries older than 30 days via the `downloaded_files_at` index so the table stays bounded.
  recordDownloadedFile(scope: string, fileId: string, name: string, size: number, path: string): void {
    const now = this.now();
    const cutoff = now - 30 * 24 * 60 * 60 * 1000;
    this.#with(() => {
      this.#run(
        "INSERT OR REPLACE INTO downloaded_files (scope, file_id, name, size, path, at) VALUES (?, ?, ?, ?, ?, ?)",
        scope, fileId, name, size, path, now,
      );
      this.#run("DELETE FROM downloaded_files WHERE at < ?", cutoff);
    });
  }

  /// Changes each time a decision check or the archive policy is written here: what is made of them (the overview's
  /// automatic decisions) is made again only then.
  decisionsVersion(): number {
    return this.#decisions;
  }

  recentDecisions(): Json[] {
    return this.#all("SELECT id, session, created_at, result FROM decision_checks ORDER BY id DESC LIMIT 30").map((r) => ({
      id: r.id, session: r.session, at: r.created_at, detail: parsed(r.result) ?? null,
    }));
  }

  /// Audit metadata only: no conversation text or API credentials.
  recordDecision(session: string, result: Json): void {
    this.#with((changes) => {
      this.#run("INSERT INTO decision_checks(session, created_at, result) VALUES (?, ?, ?)", session, this.now(), JSON.stringify(result));
      changes.push({ type: "decisionChecks" });
      this.#decisions++;
    });
  }

  /// Select the lookup visible in this connection's snapshot. Another opener may have built the native index while
  /// our old lookup was still being prepared; use it without publishing or completing the partial lookup.
  #useDecisionSession(lookup: "native" | "shared" | "separate" | "repair"): void {
    this.#legacyDecisionSession = lookup === "native" ? null : lookup;
    this.#decisionSessionIndexWasMissing = false;
  }

  #decisionSessionLookup(verifyNative = false): "native" | "shared" | "separate" | "repair" | "pending" {
    // Normal new stores use a named index in the actual query. An unexpected removal makes that query fail and
    // switches this connection to the checked path; readiness checks must also notice a removal before any read.
    if (!this.#decisionSessionIndexWasMissing && !verifyNative) {
      const legacy = this.#legacyDecisionSession;
      if (legacy === null) return "native";
      const table = legacy === "shared" ? "legacy_decision_time_meta"
        : legacy === "repair" ? "legacy_decision_session_repair_meta" : "legacy_decision_session_meta";
      try {
        const state = this.#one(`SELECT complete, CASE WHEN complete=0 THEN EXISTS (
          SELECT 1 FROM sqlite_master WHERE type='index' AND name='decision_checks_session') ELSE 0 END AS native
          FROM ${table} WHERE id=1`);
        if (state?.complete === 1) return legacy;
        if (state?.native === 1) { this.#useDecisionSession("native"); return "native"; }
        // The first lookup may have lost its index while it was still preparing. Another opener can finish a
        // replacement without changing that old metadata, so only the pending path needs the full recheck.
        const current = this.#decisionSessionLookup(true);
        if (current !== "pending") this.#useDecisionSession(current);
        return current;
      } catch (error) {
        if (!(error instanceof Error) || !error.message.includes(`no such table: ${table}`)) throw error;
        this.#decisionSessionIndexWasMissing = true;
      }
    }
    const indexes = this.#one(`SELECT
      EXISTS(SELECT 1 FROM sqlite_master WHERE type='index' AND name='decision_checks_session') AS native,
      EXISTS(SELECT 1 FROM sqlite_master WHERE type='index' AND name='legacy_decision_time_by_session') AS shared,
      EXISTS(SELECT 1 FROM sqlite_master WHERE type='index' AND name='legacy_decision_session_by_session') AS separate,
      EXISTS(SELECT 1 FROM sqlite_master WHERE type='index' AND name='legacy_decision_session_repair_by_session') AS repair`);
    if (indexes?.native === 1) return "native";
    for (const [kind, table] of [["shared", "legacy_decision_time_meta"], ["separate", "legacy_decision_session_meta"],
      ["repair", "legacy_decision_session_repair_meta"]] as const) {
      if (indexes?.[kind] !== 1) continue;
      try { if (this.#one(`SELECT complete FROM ${table} WHERE id=1`)?.complete === 1) return kind; }
      catch (error) {
        if (!(error instanceof Error) || !error.message.includes(`no such table: ${table}`)) throw error;
      }
    }
    return "pending";
  }

  /// Whether a session lookup can answer without reading the old source table.
  decisionSessionsReady(): boolean {
    const current = this.#decisionSessionLookup(true);
    if (current !== "pending") this.#useDecisionSession(current);
    return current !== "pending";
  }

  async prepareDecisionSessions(): Promise<void> {
    if (this.decisionSessionsReady()) return;
    if (this.waitForDecisionSessions === null) throw new DecisionSessionsUnavailable();
    await this.waitForDecisionSessions();
    if (!this.decisionSessionsReady()) throw new DecisionSessionsUnavailable();
  }

  /// A complete small recent range can be read through a time index without the still-preparing session index.
  #smallRecentDecisionScope(since: number, workspace: string | null): Json[] | null {
    const timeIndex = this.#one(`SELECT name FROM sqlite_master WHERE type='index'
      AND name IN ('decision_checks_lately','decision_checks_at') ORDER BY name='decision_checks_lately' DESC LIMIT 1`)?.name;
    const source = timeIndex === "decision_checks_lately" ? "native" : timeIndex === "decision_checks_at" ? "old"
      : this.#legacyDecisionTime && this.#one("SELECT complete FROM legacy_decision_time_meta WHERE id=1")?.complete === 1 ? "prepared" : null;
    if (source === null) return null;
    let rows: Json[];
    try { rows = this.#all(SMALL_DECISION_SCOPE[source], since, workspace); }
    catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (!/no such (?:index|table): (?:main\.)?(?:decision_checks_lately|decision_checks_at|legacy_decision_time(?:_at)?)$/.test(message)) throw error;
      return null;
    }
    if (rows[0]?.n > DECISION_SCOPE_BATCH) return null;
    return rows.filter((row) => row.id !== null).map((row) => ({
      id: row.id, session: row.session, at: row.created_at, detail: parsed(row.result) ?? null,
    }));
  }

  /// The session's latest decision record, if any.
  lastDecision(session: string): Json | null {
    const lookup = this.#decisionSessionLookup();
    if (lookup === "pending") {
      const recent = this.#one(RECENT_LAST_DECISION, session);
      if (recent?.found === 1) return parsed(recent.result) ?? null;
      if (recent && recent.n < DECISION_SCOPE_BATCH) return null;
      throw new DecisionSessionsUnavailable();
    }
    const source = () => this.#one("SELECT result FROM decision_checks INDEXED BY decision_checks_session WHERE session = ? ORDER BY id DESC LIMIT 1", session);
    let row: Json | undefined;
    try { row = lookup === "native" ? source() : this.#one(
      lookup === "shared" ? LEGACY_LAST_DECISION_SHARED
        : lookup === "repair" ? LEGACY_LAST_DECISION_REPAIR : LEGACY_LAST_DECISION_SEPARATE, session); }
    catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (!/no such (?:index|table): (?:main\.)?(?:decision_checks_session|legacy_decision_(?:time|session)(?:_repair)?(?:_meta|_by_session)?)$/.test(message)) throw error;
      if (!this.#decisionSessionIndexWasMissing) {
        this.#decisionSessionIndexWasMissing = true;
        return this.lastDecision(session);
      }
      const recent = this.#one(RECENT_LAST_DECISION, session);
      if (recent?.found === 1) return parsed(recent.result) ?? null;
      if (recent && recent.n < DECISION_SCOPE_BATCH) return null;
      throw new DecisionSessionsUnavailable();
    }
    if (this.#decisionSessionIndexWasMissing) this.#useDecisionSession(lookup);
    return row ? (parsed(row.result) ?? null) : null;
  }

  /// Each session's latest check of those recorded since `since` (ms), the oldest first: what the archive policy's view
  /// counts (accounts/index.ts, sessions/archive-policy.ts).
  latestDecisionsSince(since: number, viewer?: InWorkspace): Json[] {
    const lookup = viewer?.home === false ? this.#decisionSessionLookup() : "native";
    const missingSession = () => {
      this.#decisionSessionIndexWasMissing = true;
      const current = this.#decisionSessionLookup(true);
      if (current !== "pending" && current !== lookup) return this.latestDecisionsSince(since, viewer);
      const small = this.#smallRecentDecisionScope(since, viewer!.workspace);
      if (small !== null) return small;
      throw new DecisionSessionsUnavailable();
    };
    const isMissingSession = (message: string) => /no such (?:index|table): (?:main\.)?(?:decision_checks_session|legacy_decision_time_by_session|legacy_decision_session(?:_repair)?(?:_meta|_by_session)?)$/.test(message);
    if (viewer?.home === false && lookup === "pending") {
      const small = this.#smallRecentDecisionScope(since, viewer.workspace);
      if (small !== null) return small;
      throw new DecisionSessionsUnavailable();
    }
    let rows: Json[];
    try {
      if (viewer === undefined) rows = this.#all(this.#legacyDecisionTime ? LEGACY_LATEST_DECISIONS : LATEST_DECISIONS, since);
      else if (viewer.home !== false) rows = this.#all(this.#legacyDecisionTime ? LEGACY_LATEST_DECISIONS_SCOPED_FALLBACK : LATEST_DECISIONS_SCOPED_FALLBACK, since, viewer.workspace, 1);
      else rows = this.#all(lookup === "shared" || lookup === "separate" || lookup === "repair"
        ? decisionScopedWithSession(this.#legacyDecisionTime, false, lookup)
        : this.#legacyDecisionTime ? LEGACY_LATEST_DECISIONS_SCOPED : LATEST_DECISIONS_SCOPED, since, viewer.workspace, 0);
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (!/no such index: (sessions_by_connect|decision_checks_session|decision_checks_lately|legacy_decision_time_at|legacy_decision_time_by_session|legacy_decision_session_by_session|legacy_decision_session_repair_by_session)$/.test(message)
        && !/no such table: (?:main\.)?legacy_decision_(?:time|session(?:_repair)?)(?:_meta)?$/.test(message)) throw error;
      if (viewer?.home === false && isMissingSession(message)) return missingSession();
      const fallback = () => viewer === undefined ? this.#all(LATEST_DECISIONS, since)
        : this.#all(LATEST_DECISIONS_SCOPED_FALLBACK, since, viewer.workspace, flag(viewer.home !== false));
      if (viewer?.home === false && (/no such index: (decision_checks_lately|legacy_decision_time_at)$/.test(message)
        || /no such table: (?:main\.)?legacy_decision_time(?:_meta)?$/.test(message))) {
        // A time index can disappear after this store opened. Keep the bounded session path if its indexes remain.
        try { rows = this.#all(lookup === "shared" || lookup === "separate" || lookup === "repair"
          ? decisionScopedWithSession(false, true, lookup)
          : LATEST_DECISIONS_SCOPED_NO_TIME, since, viewer.workspace, 0); }
        catch (retryError) {
          const retryMessage = retryError instanceof Error ? retryError.message : "";
          if (isMissingSession(retryMessage)) return missingSession();
          if (!/no such (?:index|table): (?:main\.)?(?:sessions_by_connect|legacy_decision_time(?:_meta)?)$/.test(retryMessage)) throw retryError;
          rows = fallback();
        }
      } else rows = fallback();
    }
    if (viewer?.home === false && lookup !== "pending" && this.#decisionSessionIndexWasMissing) this.#useDecisionSession(lookup);
    return rows.map((r) => ({
      id: r.id, session: r.session, at: r.created_at, detail: parsed(r.result) ?? null,
    }));
  }

  /// A workspace's archive policy as last saved, and who saved it (`ws` null, or absent: the station's home workspace's);
  /// null until anyone has (the default then).
  archivePolicy(ws: string | null = null): { policy: Json; change: Json } | null {
    const r = this.#one(this.#legacyArchivePolicy ? LEGACY_ARCHIVE_POLICY : ARCHIVE_POLICY, ws);
    if (!r) return null;
    const policy = parsed(r.policy);
    if (!policy) return null;
    return { policy, change: { id: r.id, at: r.at, by: parsed(r.author) ?? null, summary: r.summary } };
  }

  /// A new archive policy of a workspace (null, or absent: the home one's), by whom, and what it changed.
  setArchivePolicy(policy: Json, author: Json, summary: string, ws: string | null = null): void {
    this.#with((changes) => {
      this.#run("INSERT INTO archive_policy(at, policy, author, summary, ws) VALUES (?, ?, ?, ?, ?)", this.now(), JSON.stringify(policy), JSON.stringify(author), summary, ws);
      changes.push({ type: "decisionChecks" });
      this.#decisions++;
    });
  }

  /// What the latest review found for a thread as it stood at `version`: the option picked, or why there is none.
  setArchiveVerdict(session: string, thread: number, version: number, verdict: Json): void {
    this.#with((changes) => {
      this.#run(
        "INSERT INTO archive_verdicts(thread, version, at, verdict) VALUES (?, ?, ?, ?) ON CONFLICT(thread) DO UPDATE SET version = excluded.version, at = excluded.at, verdict = excluded.verdict",
        thread, version, this.now(), JSON.stringify(verdict),
      );
      changes.push({ type: "session", key: session }, { type: "chatMark", thread, session, archive: { verdict } });
    });
  }

  /// The decision found nothing left to do in this thread as it stood at `version` (its last entry then).
  suggestArchive(session: string, thread: number, version: number): void {
    this.#with((changes) => {
      this.#run(
        "INSERT INTO archive_suggestions(thread, version, at) VALUES (?, ?, ?) ON CONFLICT(thread) DO UPDATE SET version = excluded.version, at = excluded.at",
        thread, version, this.now(),
      );
      changes.push({ type: "session", key: session }, { type: "chatMark", thread, session, archive: { suggested: version } });
    });
  }

  /// The decision no longer says so (it found something left, or could not tell).
  clearArchiveSuggestion(session: string, thread: number): void {
    this.#with((changes) => {
      if (this.#run("DELETE FROM archive_suggestions WHERE thread = ?", thread) > 0) {
        changes.push({ type: "session", key: session }, { type: "chatMark", thread, session, archive: { suggested: null } });
      }
    });
  }

  /// Whether the archive is recommended for the thread: the decision looked at it as it stands now.
  archiveSuggested(thread: number): boolean {
    let version: number | null = null;
    try {
      version = this.#one("SELECT version FROM archive_suggestions WHERE thread = ?", thread)?.version ?? null;
    } catch {
      // `.ok()`: a failing read is no suggestion.
    }
    return version !== null && version === this.lastEntry(thread);
  }

  /// The thread's last entry number, 0 before anything is said.
  lastEntry(thread: number): number {
    return this.#one("SELECT MAX(n) AS n FROM entries WHERE thread = ?", thread).n ?? 0;
  }

  /// Overlays `proposal_outcomes` rows onto entries that carry an inline or sidecar (`entry_proposals`) project proposal.
  /// Sidecar proposals are joined inline in the entry SELECT (`COALESCE(e.proposal, ep.proposal) AS proposal`), so ordinary
  /// entries with no proposal incur 0 extra SQL statements.
  #applyProposalOutcomes(thread: number, entries: EntryRow[]): EntryRow[] {
    const ns = entries.filter((e) => e.proposal !== undefined).map((e) => e.n);
    if (ns.length === 0) return entries;
    const outcomes = new Map<number, Json>();
    for (const o of this.#all(
      "SELECT n, status, project, resolved_by, resolved_at FROM proposal_outcomes WHERE thread = ? AND n IN (SELECT value FROM json_each(?)) AND NOT (status = 'accepted' AND COALESCE(info_synced, 1) = 0)",
      thread, JSON.stringify(ns),
    )) {
      outcomes.set(Number(o.n), o);
    }
    if (outcomes.size === 0) return entries;
    return entries.map((e) => {
      if (e.proposal === undefined) return e;
      const o = outcomes.get(e.n);
      return o ? { ...e, proposal: mergeProposalOutcome(e.proposal, o) } : e;
    });
  }

  /// A single entry by `(thread, n)`, with any `entry_proposals` sidecar and `proposal_outcomes` overlaid.
  getEntry(thread: number, n: number): EntryRow | null {
    const row = this.#one(
      "SELECT e.*, COALESCE(e.proposal, ep.proposal) AS proposal FROM entries e LEFT JOIN entry_proposals ep ON ep.thread = e.thread AND ep.n = e.n WHERE e.thread = ? AND e.n = ?",
      thread, n,
    );
    if (!row) return null;
    return this.#applyProposalOutcomes(thread, [toEntry(row)])[0]!;
  }

  /// Entries after n: what came since.
  entriesAfter(thread: number, n: number): EntryRow[] {
    return this.entriesBetween(thread, n + 1, I64_MAX);
  }

  /// The latest `limit` entries before n (the latest of all without it), oldest first.
  entriesBefore(thread: number, n: number | null, limit: number): EntryRow[] {
    const before = n ?? I64_MAX;
    return this.#applyProposalOutcomes(
      thread,
      this.#all(
        "SELECT e.*, COALESCE(e.proposal, ep.proposal) AS proposal FROM entries e LEFT JOIN entry_proposals ep ON ep.thread = e.thread AND ep.n = e.n WHERE e.thread = ? AND e.n < ? ORDER BY e.n DESC LIMIT ?",
        thread, before, limit,
      ).map(toEntry).reverse(),
    );
  }

  /// Whether `thread` already recorded a non-failure station notice for one of `profileIds` at or after `sinceMs`,
  /// without switching or running a turn on another account since then.
  hasOverageNoticeSince(sessionKey: string, thread: number, profileIds: readonly string[], sinceMs: number): boolean {
    if (profileIds.length === 0) return false;
    const set = new Set(profileIds);
    let cutoffMs = Math.trunc(sinceMs);
    const recentTurns = this.#all(
      "SELECT profile, started_at FROM turns WHERE session_key = ? AND started_at >= ? ORDER BY started_at DESC, rowid DESC",
      sessionKey,
      cutoffMs,
    );
    let latestOwnStart: number | null = null;
    for (const t of recentTurns) {
      const prof = typeof t.profile === "string" ? t.profile : "";
      const at = Number(t.started_at);
      if (prof !== "" && set.has(prof)) {
        if (latestOwnStart === null && Number.isFinite(at)) latestOwnStart = Math.trunc(at);
        continue;
      }
      if (prof !== "" && !set.has(prof)) {
        if (Number.isFinite(at)) {
          const nextCut = latestOwnStart !== null ? Math.min(Math.trunc(at) + 1, latestOwnStart) : Math.trunc(at) + 1;
          if (nextCut > cutoffMs) cutoffMs = nextCut;
        }
        break;
      }
    }
    const rows = this.#all(
      "SELECT author_kind, profile, text, change FROM entries WHERE thread = ? AND n > COALESCE((SELECT n FROM entries WHERE thread = ? AND at < ? ORDER BY n DESC LIMIT 1), 0) AND (change IS NOT NULL OR author_kind IN ('ember', 'station')) ORDER BY n DESC",
      thread,
      thread,
      cutoffMs,
    );
    for (const r of rows) {
      if (typeof r.change === "string" && r.change !== "") {
        try {
          const ch = JSON.parse(r.change);
          const wasProfile = typeof ch?.was?.profile === "string" ? ch.was.profile : "";
          const nowProfile = typeof ch?.now?.profile === "string" ? ch.now.profile : "";
          if ((wasProfile !== "" && !set.has(wasProfile)) || (nowProfile !== "" && !set.has(nowProfile))) return false;
        } catch {}
        continue;
      }
      if ((r.author_kind === "ember" || r.author_kind === "station") && typeof r.profile === "string" && set.has(r.profile)) {
        const text = typeof r.text === "string" ? r.text : "";
        if (!text.startsWith("⚠️")) return true;
      }
    }
    return false;
  }

  /// Entries from n = `from` to n = `to`, both included: a gap.
  entriesBetween(thread: number, from: number | bigint, to: number | bigint): EntryRow[] {
    return this.#applyProposalOutcomes(
      thread,
      this.#all(
        "SELECT e.*, COALESCE(e.proposal, ep.proposal) AS proposal FROM entries e LEFT JOIN entry_proposals ep ON ep.thread = e.thread AND ep.n = e.n WHERE e.thread = ? AND e.n >= ? AND e.n <= ? ORDER BY e.n",
        thread, from, to,
      ).map(toEntry),
    );
  }

  /// The entries for a message page, oldest first, without reading events between the page's messages.
  messagePageEntries(thread: number, numbers: readonly number[]): EntryRow[] {
    if (numbers.length === 0) return [];
    // Consecutive keys leave no room for intervening entries, so the existing range read is already bounded.
    const first = numbers[0]!;
    if (Number.isSafeInteger(first) && numbers.every((n, i) => Number.isSafeInteger(n) && n === first + i))
      return this.entriesBetween(thread, first, numbers.at(-1)!);
    return this.#applyProposalOutcomes(thread, this.#all(MESSAGE_PAGE_ENTRIES, thread, JSON.stringify(numbers)).map(toEntry));
  }

  /// A message of the thread by its platform id, as merged.
  messageAt(thread: number, ts: string): MessageRow | null {
    return this.#messageAt(thread, ts);
  }

  /// A message as edited, or undefined when its old edit lookup needs preparation first.
  messageAtIfReady(thread: number, ts: string): MessageRow | null | undefined {
    // Read the readiness and the message in one snapshot; a missing message needs no old-index preparation.
    this.db.exec("SAVEPOINT bounded_message_at");
    try {
      if (legacyMergedReadReady(this.db)) return this.#messageAt(thread, ts);
      const found = this.#one("SELECT CAST(n AS TEXT) AS n FROM entries WHERE thread = ? AND ts = ? AND kind = 'message'", thread, ts);
      if (!found) return null;
      if (legacyMergedNeedsRepair(this.db)) return undefined;
      const edit = boundedEditKey(this.db, thread, found.n);
      if (edit === undefined) return undefined;
      const row = this.#one(LAST_MESSAGE_WITH_EDIT, thread, found.n, edit);
      return row ? toMessage(row) : null;
    } finally { this.db.exec("RELEASE bounded_message_at"); }
  }

  /// A message's number without reading its text or edits.
  messageNumberAt(thread: number, ts: string): number | null {
    return this.#one("SELECT n FROM entries WHERE thread = ? AND ts = ? AND kind = 'message'", thread, ts)?.n ?? null;
  }

  /// The card the message at `ts` in a thread was posted with, if any (a Slack login card's field answered: whose login).
  cardAt(thread: number, ts: string): Json | null {
    const row = this.#one("SELECT card FROM entries WHERE thread = ? AND ts = ? AND kind = 'message'", thread, ts);
    return parsed(row?.card) ?? null;
  }

  /// The latest `limit` messages before n (the latest of all without it), as merged, oldest first.
  messagesBefore(thread: number, n: number | null, limit: number): MessageRow[] {
    const before = n ?? I64_MAX;
    return this.#all(this.#legacySaid ? LEGACY_MESSAGES_BEFORE : MESSAGES_BEFORE, thread, before, limit).map(toMessage).reverse();
  }

  // ── letters ──

  /// Keeps a letter in thread `thread`'s own log of them (schema.ts LETTERS), not among its entries: its n there. One
  /// coming in brings its chat back as a message does (#bringBack).
  insertLetter(l: { thread: number; ts: string; authorKind: AuthorKind; author: string; text: string; attachments?: Attachment[]; letter: Letter }): number {
    return this.#with((changes) => {
      let n = 0;
      const at = this.now();
      this.#tx(() => {
        n = (this.#one("SELECT MAX(n) AS n FROM letters WHERE thread = ?", l.thread).n ?? 0) + 1;
        this.#run(
          "INSERT INTO letters (thread, n, ts, author_kind, author, text, attachments, at, letter) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          l.thread, n, l.ts, l.authorKind, l.author, l.text, jsonList<Attachment>(l.attachments ?? [], attachment), at, JSON.stringify(l.letter),
        );
      });
      const entry = letterEntry(this.#one("SELECT * FROM letters WHERE thread = ? AND n = ?", l.thread, n));
      changes.push({ type: "letters", id: l.thread, letters: [entry] });
      this.#bringBack(entry, changes);
      return n;
    });
  }

  /// The last letter of the thread's own log (0: none).
  lastLetter(thread: number): number {
    return this.#one("SELECT MAX(n) AS n FROM letters WHERE thread = ?", thread).n ?? 0;
  }

  /// Hands a letter of the thread's own log to sessions: those that did not have it yet (as `deliver` a message).
  deliverLetter(thread: number, n: number, sessions: string[]): string[] {
    return this.#with((changes) => {
      const added: string[] = [];
      for (const s of sessions) {
        if (this.#run("INSERT OR IGNORE INTO letter_deliveries (thread, n, session) VALUES (?, ?, ?)", thread, n, s) > 0) {
          added.push(s);
          changes.push({ type: "session", key: s });
        }
      }
      return added;
    });
  }

  /// Queues any incoming (`way: "in"`) letters already recorded on `thread` that `sessions` have not yet received
  /// (for example proactive flat-DM notes inserted before the recipient replied), without waking actors on its own.
  deliverUndeliveredIncomingLetters(thread: number, sessions: string[], limit = 20): number {
    if (sessions.length === 0) return 0;
    return this.#with((changes) => {
      let queued = 0;
      const incoming = this.#all(
        "SELECT n FROM letters WHERE thread = ? AND json_extract(letter, '$.way') = 'in' ORDER BY n DESC LIMIT ?",
        thread,
        limit,
      ).map((r) => r.n as number).reverse();
      if (incoming.length === 0) return 0;
      for (const s of sessions) {
        let addedForSession = false;
        for (const n of incoming) {
          if (this.#run("INSERT OR IGNORE INTO letter_deliveries (thread, n, session) VALUES (?, ?, ?)", thread, n, s) > 0) {
            queued++;
            addedForSession = true;
          }
        }
        if (addedForSession) changes.push({ type: "session", key: s });
      }
      return queued;
    });
  }

  // ── deliveries ──

  /// Hands a message to sessions. Those that did not have it yet.
  deliver(thread: number, n: number, sessions: string[], workspace?: { expected: string | null; fallback: string | null }): string[] {
    return this.#with((changes) => {
      // The conversational card a person's message settles as it is handed over (schema.ts pending_cards_delivered):
      // told, so that where a platform shows it, it shows it closed. What waited is the first delivery's (later ones see
      // it settled already).
      let waited: number | null | undefined;
      const insert = (sql: string, ...args: (string | number)[]): boolean => {
        const r = this.#one(sql, ...args);
        if (r === undefined) return false;
        if (waited === undefined) waited = (r.waited as number | null) ?? null;
        return true;
      };
      const settled = () => {
        if (waited === undefined || waited === null || waited >= n) return;
        const by = this.#one("SELECT author, ts FROM entries WHERE thread = ? AND n = ? AND kind = 'message' AND author_kind = 'person'", thread, n);
        if (by !== undefined) changes.push({ type: "thread", id: thread, entries: [], answered: { n, author: by.author, ts: by.ts ?? "" } });
      };
      if (workspace === undefined) {
        const added: string[] = [];
        for (const s of sessions) {
          if (insert(DELIVERY_INSERT_IF_ABSENT, thread, n, s)) {
            added.push(s);
            changes.push({ type: "session", key: s });
          }
        }
        if (added.length > 0) settled();
        return added;
      }
      // The workspace check and all Router deliveries see one write-locked snapshot. A concurrent move must not
      // happen between authorization and inserting the deliveries.
      const added = this.#tx(() => {
        if (
          this.#one("SELECT 1 FROM thread_sessions WHERE thread = ? LIMIT 1", thread) === undefined ||
          this.#one(ROUTER_WORKSPACE_MISMATCH, thread, workspace.fallback, workspace.expected) !== undefined
        ) throw new Error("no such chat of the workspace");
        const added: string[] = [];
        for (const s of sessions) {
          if (insert(DELIVERY_INSERT_IF_MEMBER, thread, n, s, MANUAL)) added.push(s);
        }
        return added;
      }, true);
      for (const s of added) changes.push({ type: "session", key: s });
      if (added.length > 0) settled();
      return added;
    });
  }

  /// Whether this exact message was handed to the session and still waits to be read.
  deliveryPending(thread: number, n: number, session: string): boolean {
    return this.#one("SELECT 1 FROM deliveries WHERE thread = ? AND n = ? AND session = ? AND delivered_at IS NULL", thread, n, session) !== undefined;
  }

  /// Whether this session was given this message, read since or not.
  wasDelivered(thread: number, n: number, session: string): boolean {
    return this.#one("SELECT 1 FROM deliveries WHERE thread = ? AND n = ? AND session = ?", thread, n, session) !== undefined;
  }

  /// Finishes this particular Router write, never a later write which has reused its expired key.
  completeRouterWrite(id: string): boolean {
    return this.#tx(() => {
      const changed = this.#run("UPDATE comma_router_once SET pending = 0 WHERE id = ? AND pending = 1", id);
      if (changed > 0) this.#run("DELETE FROM comma_router_once_targets WHERE id = ?", id);
      return changed > 0 || this.#one("SELECT 1 FROM comma_router_once WHERE id = ? AND pending = 0", id) !== undefined;
    }, true);
  }

  /// What the session has yet to read, as merged now, in the order it was handed over: its threads' messages, and the
  /// letters of their own logs among them by when each was kept.
  pendingMessages(session: string): PendingMessage[] {
    const said = this.#all(
      `SELECT m.*, t.surface, t.channel, t.thread_ts,
        EXISTS (SELECT 1 FROM deferred_files df WHERE df.thread = t.id AND df.resolved_at IS NULL) AS has_deferred,
        ts.connect FROM deliveries d
       JOIN merged m ON m.thread = d.thread AND m.n = d.n JOIN threads t ON t.id = d.thread
       JOIN thread_sessions ts ON ts.thread = t.id AND ts.session = d.session
       WHERE d.session = ? AND d.delivered_at IS NULL ORDER BY d.rowid`,
      session,
    ).map((r) => {
      const item: PendingMessage = { message: toMessage(r), surface: r.surface, channel: r.channel, threadTs: r.thread_ts, connect: r.connect };
      // Non-enumerable so PendingMessage keeps the exact wire shape of Pion readers
      // (`pending-delivery-reader.test.ts`). Callers fail open (query `deferred_files` directly) if spread/JSON-cloned.
      Object.defineProperty(item, "hasDeferred", { value: r.has_deferred === 1, configurable: true });
      return item;
    });
    const letters = this.#all(
      `SELECT l.*, t.surface, t.channel, t.thread_ts, ts.connect FROM letter_deliveries d
       JOIN letters l ON l.thread = d.thread AND l.n = d.n JOIN threads t ON t.id = d.thread
       JOIN thread_sessions ts ON ts.thread = t.id AND ts.session = d.session
       WHERE d.session = ? AND d.delivered_at IS NULL ORDER BY d.rowid`,
      session,
    ).map((r) => {
      const item: PendingMessage = { message: letterMessage(r), surface: r.surface, channel: r.channel, threadTs: r.thread_ts, connect: r.connect };
      Object.defineProperty(item, "hasDeferred", { value: false, configurable: true });
      return item;
    });
    if (letters.length === 0) return said;
    if (said.length === 0) return letters;
    // (each in the order handed over; the two together by when each was kept, a message first at the same time)
    const out: PendingMessage[] = [];
    let i = 0;
    let j = 0;
    while (i < said.length || j < letters.length) {
      if (j >= letters.length || (i < said.length && said[i]!.message.createdAt <= letters[j]!.message.createdAt)) out.push(said[i++]!);
      else out.push(letters[j++]!);
    }
    return out;
  }

  /// The timestamps needed to tell an agent what arrived before its post, without reading messages or their edits.
  pendingBefore(session: string, thread: number, n: number): string[] {
    return this.#all(`SELECT m.ts FROM deliveries d INDEXED BY deliveries_pending
      JOIN entries m ON m.thread = d.thread AND m.n = d.n AND m.kind = 'message'
      JOIN threads t ON t.id = d.thread
      JOIN thread_sessions ts ON ts.thread = t.id AND ts.session = d.session
      WHERE d.session = ? AND d.delivered_at IS NULL AND d.thread = ? AND d.n < ? ORDER BY d.rowid`, session, thread, n)
      .map((r) => r.ts ?? "");
  }

  /// How many messages and letters pendingMessages would find, without reading their bodies.
  pendingCount(session: string): number {
    return this.#one(PENDING_COUNT, session).n;
  }

  /// Whether `pendingMessages` would find anything, stopping at the first message or letter.
  hasPending(session: string): boolean {
    return this.#one(HAS_PENDING_MESSAGE, session) !== undefined || this.#one(HAS_PENDING_LETTER, session) !== undefined;
  }

  /// What `pendingMessages` would hand over, as Handed tokens only, bounded to `limit`.
  pendingHanded(session: string, limit = 1000): Handed[] {
    if (limit <= 0) return [];
    const said = this.#all(PENDING_HANDED_MESSAGES, session, limit) as { thread: number; n: number; at: number }[];
    const letters = this.#all(PENDING_HANDED_LETTERS, session, limit) as { thread: number; n: number; at: number }[];
    if (letters.length === 0) return said.map((r) => ({ thread: r.thread, n: r.n, apart: false }));
    if (said.length === 0) return letters.map((r) => ({ thread: r.thread, n: r.n, apart: true }));
    const out: Handed[] = [];
    let i = 0;
    let j = 0;
    while (out.length < limit && (i < said.length || j < letters.length)) {
      if (j >= letters.length || (i < said.length && said[i]!.at <= letters[j]!.at)) {
        const r = said[i++]!;
        out.push({ thread: r.thread, n: r.n, apart: false });
      } else {
        const r = letters[j++]!;
        out.push({ thread: r.thread, n: r.n, apart: true });
      }
    }
    return out;
  }

  /// Whether any delivery is undelivered, including an orphan: what statsOf's pending count tests, without counting it.
  hasUndelivered(session: string): boolean {
    return this.#one("SELECT 1 FROM deliveries INDEXED BY deliveries_pending WHERE session = ? AND delivered_at IS NULL LIMIT 1", session) !== undefined
      || this.#one("SELECT 1 FROM letter_deliveries INDEXED BY letter_deliveries_pending WHERE session = ? AND delivered_at IS NULL LIMIT 1", session) !== undefined;
  }

  /// Marks messages read by the session.
  markDelivered(session: string, messages: Handed[]): number {
    return this.#with((changes) => {
      const now = this.now();
      let marked = 0;
      for (const { thread, n, apart } of messages) {
        marked += this.#run(`UPDATE ${apart ? "letter_deliveries" : "deliveries"} SET delivered_at = ? WHERE thread = ? AND n = ? AND session = ? AND delivered_at IS NULL`, now, thread, n, session);
      }
      if (messages.length > 0) {
        const pending = Number(this.#one(
          "SELECT (SELECT COUNT(*) FROM deliveries INDEXED BY deliveries_pending WHERE session = ?1 AND delivered_at IS NULL) + (SELECT COUNT(*) FROM letter_deliveries WHERE session = ?1 AND delivered_at IS NULL) AS n",
          session,
        )?.n ?? 0);
        changes.push({ type: "session", key: session, pending });
      }
      return marked;
    });
  }

  /// Makes messages delivered to the session pending again: the runtime they were handed to ended before it could be
  /// sure to have read them.
  markUndelivered(session: string, messages: Handed[]): void {
    this.#with((changes) => {
      for (const { thread, n, apart } of messages) {
        this.#run(`UPDATE ${apart ? "letter_deliveries" : "deliveries"} SET delivered_at = NULL WHERE thread = ? AND n = ? AND session = ?`, thread, n, session);
      }
      if (messages.length > 0) changes.push({ type: "session", key: session });
    });
  }

  /// Of `threads`, those the session has already read something from: each by the index of its deliveries by session
  /// and thread, its first one delivered. Asked of every thread, it read every message the session was ever given, on
  /// the main thread as the session was given more: 3.3 s on a station short of memory (2026-11-02), every device waiting.
  heardThreads(session: string, threads: number[]): Set<number> {
    return new Set([...new Set(threads)].filter((thread) => this.#one(HEARD_IN, session, thread) !== undefined));
  }

  sessionsWithPending(): string[] {
    return this.#all(PENDING_SESSIONS).map((r) => r.session);
  }

  /// The running or pending sessions of a rejoined workspace; null until an older database's active keys are indexed.
  returningSessionsIn(ws: string): SessionRow[] | null {
    this.db.exec("SAVEPOINT returning_workspace");
    try {
      if (!workspaceActivityReady(this.db)) return null;
      return this.#all(WORKSPACE_ACTIVITY, ws).map(toSession)
        .filter((row) => row.running || this.hasPending(row.key))
        .sort((a, b) => b.lastActiveAt - a.lastActiveAt);
    } finally { this.db.exec("RELEASE returning_workspace"); }
  }

  /// The person session `key` works for, as a creator reference (lowercased): whoever its chat was started for, its
  /// createdBy (a chat an agent opened: its opener's starter, though no one has written in it yet); a session from before
  /// that was kept, the first person who wrote in it. null: neither.
  starter(key: string): string | null {
    const by = this.getSession(key)?.createdBy ?? this.participants(key).get(key)?.[0];
    return by === undefined || by === null || by === "" ? null : by.toLowerCase();
  }

  /// Everyone who wrote in each session's threads (or one session's), as creator references, earliest first.
  participants(session: string | null): Map<string, string[]> {
    const sql = `SELECT ts.session, ts.connect, t.id, t.surface FROM thread_sessions ts JOIN threads t ON t.id = ts.thread ${session !== null ? "WHERE ts.session = ?" : ""}`;
    const rows = session !== null ? this.#all(sql, session) : this.#all(sql);
    // Each person once per session, at the first time they wrote in any of its threads.
    const firsts = new Map<string, Map<string, number>>();
    for (const r of rows) {
      const authors: [string, number][] = this.#all(PEOPLE_AT, r.id).map((a) => [a.author, a.at]);
      const refs = firsts.get(r.session) ?? new Map<string, number>();
      firsts.set(r.session, refs);
      for (const [author, at] of authors) {
        const reference = r.surface === STILLFAIL_SURFACE ? author : `slack:${r.connect}:${author}`;
        const first = refs.get(reference);
        if (first === undefined || at < first) refs.set(reference, at);
      }
    }
    const out = new Map<string, string[]>();
    for (const [key, refs] of [...firsts].sort(([a], [b]) => byBytes(a, b))) {
      if (refs.size === 0) continue;
      // In the BTreeMap's order, then (stably) by when.
      const sorted = [...refs].sort(([a], [b]) => byBytes(a, b)).sort(([, a], [, b]) => a - b);
      out.set(key, sorted.map(([r]) => r));
    }
    return out;
  }

  // ── reads ──

  /// How far a viewer has read a thread (an entry number), 0 if never.
  readPosition(viewer: string, thread: number): number {
    return this.#one("SELECT n FROM reads WHERE viewer = ? AND thread = ?", viewer, thread)?.n ?? 0;
  }

  /// Moves a viewer's read position forward (never back). Where it is now.
  setRead(viewer: string, thread: number, n: number): number {
    return this.#with((changes) => {
      this.#run(
        `INSERT INTO reads (viewer, thread, n, at) VALUES (?, ?, ?, ?)
         ON CONFLICT (viewer, thread) DO UPDATE SET n = MAX(n, excluded.n), at = excluded.at`,
        viewer, thread, n, this.now(),
      );
      const now = this.readPosition(viewer, thread);
      changes.push({ type: "read", viewer, thread, n: now });
      return now;
    });
  }

  /// A personal list mark: it does not affect the task, archive policy, or another viewer. Shown again, a chat its
  /// connect hid by default (`default_hidden`) is kept shown for this viewer alone (`shown_chats`).
  setChatHidden(viewer: string, thread: number, hidden: boolean): void {
    this.#with((changes) => {
      if (hidden) {
        this.#run("INSERT OR IGNORE INTO hidden_chats (viewer, thread) VALUES (?, ?)", viewer, thread);
        this.#run("DELETE FROM shown_chats WHERE viewer = ? AND thread = ?", viewer, thread);
      } else {
        this.#run("DELETE FROM hidden_chats WHERE viewer = ? AND thread = ?", viewer, thread);
        this.#run("INSERT OR IGNORE INTO shown_chats (viewer, thread) SELECT ?, id FROM threads WHERE id = ? AND default_hidden = 1", viewer, thread);
      }
      changes.push({ type: "hidden", viewer, thread, hidden });
    });
  }

  /// Copies default_hidden, hidden_chats and shown_chats from a conversation's immutable external birth thread onto its new home chat thread.
  carryHiddenFromOrigin(targetThread: number, anchor: string): void {
    const origin = birthExternalThreadOf(this.db, anchor);
    if (origin === null) return;
    this.#with(() => {
      if (origin.defaultHidden !== 0) {
        this.#run("UPDATE threads SET default_hidden = 1 WHERE id = ?", targetThread);
      }
      this.#run("INSERT OR IGNORE INTO hidden_chats (viewer, thread) SELECT viewer, ? FROM hidden_chats WHERE thread = ?", targetThread, origin.id);
      this.#run("INSERT OR IGNORE INTO shown_chats (viewer, thread) SELECT viewer, ? FROM shown_chats WHERE thread = ?", targetThread, origin.id);
    });
  }

  /// Whether a chat is out of `viewer`'s list: hidden by them, or hidden by its connect and not shown by them.
  chatHiddenFor(viewer: string, thread: number): boolean {
    return (
      this.#one(
        `SELECT 1 AS h FROM threads t WHERE t.id = ?2 AND (EXISTS (SELECT 1 FROM hidden_chats WHERE viewer = ?1 AND thread = t.id)
           OR (t.default_hidden = 1 AND NOT EXISTS (SELECT 1 FROM shown_chats WHERE viewer = ?1 AND thread = t.id)))`,
        viewer, thread,
      ) !== undefined
    );
  }

  /// Whether a chat asks a person anything (a card waiting, a turn that ended asking): one its connect would hide stays
  /// shown (sessions/hub.ts `hideNew`). Looked at only for a chat a few seconds old.
  asksPerson(thread: number): boolean {
    return (
      this.#one(
        `SELECT 1 AS a WHERE EXISTS (SELECT 1 FROM pending_cards WHERE thread = ?1) OR EXISTS (SELECT 1 FROM pending_system_cards WHERE thread = ?1)
           OR EXISTS (SELECT 1 FROM thread_sessions ts JOIN turns t ON t.session_key = ts.session
             WHERE ts.thread = ?1 AND t.declared IN ('block', 'need_help', 'need_human', 'need_decision'))`,
        thread,
      ) !== undefined
    );
  }

  /// A new conversation of a connect that keeps it out of the lists (sessions/visibility.ts): hidden by default, unless
  /// something already asks a person of it, which keeps it shown.
  hideNew(thread: number): void {
    if (this.asksPerson(thread)) return;
    this.setDefaultHidden(thread, true);
  }

  /// A session's turn ended asking for a person: the chats of it its connect hid shown again for everyone, as it goes
  /// into 待处理 (sessions/visibility.ts).
  surfaceAsked(session: string): void {
    this.#with((changes) => {
      // (every chat of it, however many: only those still hidden by default are written)
      const shown = this.#all("UPDATE threads SET default_hidden = 0 WHERE default_hidden = 1 AND id IN (SELECT thread FROM thread_sessions WHERE session = ?) RETURNING id", session);
      for (const t of shown) changes.push({ type: "thread", id: t.id as number, entries: [] });
    });
  }

  /// A chat its connect keeps out of the list by default, or lets back in (sessions/visibility.ts): every viewer's
  /// list changes but for those who marked it themselves, told as its chat changed (`chat-changed`: a device reads its
  /// marks of it again). Nothing when it already was so.
  setDefaultHidden(thread: number, hidden: boolean): boolean {
    return this.#with((changes) => {
      const changed = this.#run("UPDATE threads SET default_hidden = ? WHERE id = ? AND default_hidden != ?", hidden ? 1 : 0, thread, hidden ? 1 : 0) > 0;
      if (changed) changes.push({ type: "thread", id: thread, entries: [] });
      return changed;
    });
  }

  /// A separate personal notification mark; pending decisions stay visible in 待处理.
  setChatMuted(viewer: string, thread: number, muted: boolean): void {
    this.#with((changes) => {
      const email = viewer.toLowerCase();
      if (muted) this.#run("INSERT OR IGNORE INTO muted_chats (viewer, thread) VALUES (?, ?)", email, thread);
      else this.#run("DELETE FROM muted_chats WHERE viewer = ? AND thread = ?", email, thread);
      changes.push({ type: "muted", viewer, thread, muted });
    });
  }

  // ── pins ──

  /// The chats a viewer pinned (by their session's key), with when.
  pins(viewer: string): Map<string, number> {
    return new Map(this.#all("SELECT session, at FROM pins WHERE viewer = ?", viewer).map((r) => [r.session, r.at]));
  }

  /// The chats someone pinned (by their session's key): the station does not archive them for idling.
  pinnedSessions(): Set<string> {
    return new Set(this.#all("SELECT DISTINCT session FROM pins").map((r) => r.session));
  }

  /// The marks needed by one automatic archive pass. Until old marks are prepared, keep every candidate safely.
  archiveMarks(): { pinned: (session: string) => boolean; kept: (thread: number) => boolean } {
    if (!archiveMarksReady(this.db)) return { pinned: () => true, kept: () => true };
    return {
      pinned: (key) => {
        const anchor = conversationOf(this.db, key);
        const members = membersOf(this.db, anchor);
        const list = members.length > 0 ? members : [key];
        return list.some((m) => this.#one(ARCHIVE_PIN_EXISTS, m) !== undefined);
      },
      kept: (id) => this.#one(ARCHIVE_KEEP_EXISTS, id) !== undefined,
    };
  }

  /// Pins a chat to the top of a viewer's list, or lets it go. Pinned again, it keeps when it was first pinned.
  setPin(viewer: string, session: string, pinned: boolean): void {
    this.#with((changes) => {
      const anchor = conversationOf(this.db, session);
      if (pinned) {
        this.#run("INSERT OR IGNORE INTO pins (viewer, session, at) VALUES (?, ?, ?)", viewer, anchor, this.now());
      } else {
        const targets = new Set<string>([anchor, session, ...membersOf(this.db, anchor)]);
        for (const m of targets) this.#run("DELETE FROM pins WHERE viewer = ? AND session = ?", viewer, m);
      }
      // As it stands now (pinned again, it keeps when it was first).
      const at = pinned ? (this.#one("SELECT at FROM pins WHERE viewer = ? AND session = ?", viewer, anchor)?.at ?? null) : null;
      changes.push({ type: "pins", viewer, session: anchor, at });
    });
  }

  /// When a chat was last relayed to each of a connect's channels and groups (by their ids).
  relayedTo(connect: string): Map<string, number> {
    return new Map(this.#all("SELECT channel, at FROM relayed_to WHERE connect = ?", connect).map((r) => [r.channel as string, r.at as number]));
  }

  /// A chat was relayed to a connect's channel or group now.
  noteRelayed(connect: string, channel: string): void {
    this.#run("INSERT INTO relayed_to (connect, channel, at) VALUES (?1, ?2, ?3) ON CONFLICT (connect, channel) DO UPDATE SET at = ?3", connect, channel, this.now());
  }

  /// The station a chat of a connect's thread runs on, when it is another of the workspace's (connects/remote.ts).
  connectThreadStation(connect: string, channel: string, threadTs: string): string | null {
    return (this.#one("SELECT station FROM connect_threads WHERE connect = ? AND channel = ? AND thread_ts = ?", connect, channel, threadTs)?.station as string | undefined) ?? null;
  }

  /// A chat of a connect's thread runs on `station` from now on.
  setConnectThreadStation(connect: string, channel: string, threadTs: string, station: string): void {
    this.#run("INSERT INTO connect_threads (connect, channel, thread_ts, station) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (connect, channel, thread_ts) DO UPDATE SET station = ?4", connect, channel, threadTs, station);
  }

  /// A connect's threads whose chats run on other stations, as a move hands them on; and taken off this station.
  connectThreads(connect: string, limit = -1): { channel: string; threadTs: string; station: string }[] {
    return this.#all("SELECT channel, thread_ts, station FROM connect_threads WHERE connect = ? LIMIT ?", connect, limit).map((r) => ({ channel: r.channel as string, threadTs: r.thread_ts as string, station: r.station as string }));
  }
  dropConnectThreads(connect: string): void {
    this.#run("DELETE FROM connect_threads WHERE connect = ?", connect);
  }

  /// The threads a connect's sessions here take part in, as a move of the connect hands them on (theirs run here still).
  connectLocalThreads(connect: string, limit = -1): { channel: string; threadTs: string }[] {
    return this.#all("SELECT DISTINCT t.channel, t.thread_ts FROM thread_sessions s JOIN threads t ON t.id = s.thread WHERE s.connect = ? LIMIT ?", connect, limit).map((r) => ({ channel: r.channel as string, threadTs: r.thread_ts as string }));
  }

  /// A page of the threads a connect's sessions of workspace `ws` take part in here (`home`: whether `ws` is this
  /// station's home one, whose sessions may say none), by channel and thread after `(channel, threadTs)`, at most
  /// `limit`: what a station that took the connect over routes back here (connects/workspace.ts `connect.threadsOwned`).
  connectThreadsIn(connect: string, ws: string, home: boolean, channel: string, threadTs: string, limit: number): { channel: string; threadTs: string }[] {
    return this.#all(
      "SELECT DISTINCT t.channel, t.thread_ts FROM thread_sessions s JOIN threads t ON t.id = s.thread JOIN sessions x ON x.key = s.session WHERE s.connect = ?1 AND (x.ws = ?2 OR (?3 AND x.ws IS NULL)) AND (t.channel > ?4 OR (t.channel = ?4 AND t.thread_ts > ?5)) ORDER BY t.channel, t.thread_ts LIMIT ?6",
      connect, ws, home ? 1 : 0, channel, threadTs, limit,
    ).map((r) => ({ channel: r.channel as string, threadTs: r.thread_ts as string }));
  }

  /// Whether `connect` already participates in `(channel, threadTs)` in workspace `ws` (indexed via `threads_at`).
  hasConnectThread(connect: string, ws: string, home: boolean, channel: string, threadTs: string): boolean {
    return (
      this.#one(
        `SELECT 1 FROM threads t INDEXED BY threads_at
         JOIN thread_sessions s ON s.thread = t.id
         JOIN sessions x ON x.key = s.session
         WHERE t.channel = ?1 AND t.thread_ts = ?2 AND s.connect = ?3 AND (x.ws = ?4 OR (?5 AND x.ws IS NULL))
         LIMIT 1`,
        channel,
        threadTs,
        connect,
        ws,
        home ? 1 : 0,
      ) !== undefined
    );
  }

  /// What a Pion station kept of members' keyed messages with them (`kept_sends`, host_mesh member_once_store.pion)
  /// still within their ten minutes at `now`, oldest first, read a page at a time by the `at` index: as Node's file
  /// carries them (`KeptSend`, the body in base64; no workspace for one kept with none). An older store without the
  /// table has none; any other read error throws so keyed sends wait rather than write twice.
  keptSendsWithin(now: number): KeptSendRow[] {
    const out: KeptSendRow[] = [];
    let lo = now - KEPT_SEND_MS + 1;
    let after = -1;
    try {
      for (;;) {
        const rows = this.#all(KEPT_SENDS_PAGE, lo, lo, after, KEPT_SENDS_PAGE_MOST);
        for (const r of rows) {
          lo = r.at;
          after = r.r;
          let headers: Record<string, string> = { "content-type": "application/json" };
          try { headers = JSON.parse(r.headers); } catch {}
          out.push({ viewer: r.viewer, thread: r.thread, key: r.key, at: r.at, status: r.status, headers, body: Buffer.from(r.body, "utf8").toString("base64"), ...(r.workspace ? { workspace: r.workspace } : {}) });
        }
        if (rows.length < KEPT_SENDS_PAGE_MOST) return out;
      }
    } catch (error) {
      if (error instanceof Error && /no such table:\s*kept_sends/i.test(error.message)) return [];
      throw error;
    }
  }

  /// Kept messages past their ten minutes at `now` let go, at most `KEPT_SENDS_DROP_MOST` by the `at` index: with
  /// the hub's archive upkeep, so a store a Pion station handed over keeps none for ever. How many.
  dropKeptSendsPast(now: number): number {
    try {
      return this.#run(KEPT_SENDS_DROP, now - KEPT_SEND_MS, KEPT_SENDS_DROP_MOST);
    } catch (error) {
      if (error instanceof Error && /no such table:\s*kept_sends/i.test(error.message)) return 0;
      throw error;
    }
  }

  /// Chats kept instead of offered for archiving. Null selects every viewer, for automatic archiving.
  keptChats(viewer: string | null): Set<number> {
    const rows = viewer === null ? this.#all("SELECT DISTINCT thread FROM kept_chats")
      : this.#all("SELECT thread FROM kept_chats WHERE viewer = ?1", viewer);
    return new Set(rows.map((r) => r.thread));
  }

  keepChat(viewer: string, thread: number): void {
    this.#with((changes) => {
      this.#run("INSERT OR IGNORE INTO kept_chats (viewer, thread) VALUES (?, ?)", viewer, thread);
      changes.push({ type: "dismissed", viewer, kept: { thread, kept: true } });
    });
  }

  /// A chat kept by the viewer let go: offered for archiving again, and archived on its own once idle (unless someone
  /// else keeps it).
  unkeepChat(viewer: string, thread: number): void {
    this.#with((changes) => {
      this.#run("DELETE FROM kept_chats WHERE viewer = ? AND thread = ?", viewer, thread);
      changes.push({ type: "dismissed", viewer, kept: { thread, kept: false } });
    });
  }

  // ── cards ──

  /// The thread's card still pending, if any: its latest post with a card (a newer one replaces an older one), as long
  /// as no person has written in the thread since. The post as merged, and its card.
  pendingCard(thread: number): [MessageRow, Json] | null {
    const n = this.#pendingCardNumber(thread);
    return n === undefined ? null : this.#cardPost(thread, n);
  }

  /// The same pending card's location and original card, for callers that do not need the merged message.
  pendingCardHeader(thread: number): [{ n: number; ts: string }, Json] | null {
    const n = this.#pendingCardNumber(thread);
    if (n === undefined) return null;
    const row = this.#one("SELECT ts, card, options FROM entries WHERE thread = ? AND n = ? AND kind = 'message'", thread, n);
    const card = row ? cardOf(row.card, row.options) : undefined;
    return card === undefined ? null : [{ n, ts: row!.ts ?? "" }, card];
  }

  /// A bounded header read, or undefined when an old thread needs its card-post index prepared first.
  pendingCardHeaderIfReady(thread: number): [{ n: number; ts: string }, Json] | null | undefined {
    this.db.exec("SAVEPOINT pending_card_header");
    try {
      if (!cardPostsReady(this.db, thread)) {
        // These probes examine one index entry each. If an old index is absent, the builder uses primary-key pages.
        const indexes = this.#one("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='index' AND name IN ('entries_cards','entries_options')")?.n;
        if (indexes === 2 &&
          !this.#one("SELECT 1 FROM entries INDEXED BY entries_cards WHERE thread = ? AND card IS NOT NULL LIMIT 1", thread) &&
          !this.#one("SELECT 1 FROM entries INDEXED BY entries_options WHERE thread = ? AND options IS NOT NULL LIMIT 1", thread)) return null;
        return undefined;
      }
      return this.pendingCardHeader(thread);
    } finally { this.db.exec("RELEASE pending_card_header"); }
  }

  #pendingCardNumber(thread: number): number | undefined {
    // A system card waiting comes first: it is settled only where it is decided (card-kinds.ts).
    const system = this.#one(SYSTEM_CARD_WAITING, thread)?.n;
    if (system !== undefined) return system;
    let n: number | undefined;
    if (cardPostsReady(this.db, thread)) n = this.#one(CONVERSATION_CARD_LATEST, thread)?.n;
    else {
      // Until an old thread is prepared, preserve its synchronous event-time answer using the original indexes.
      const latest = (column: string): Json | undefined =>
        this.#one(`SELECT n FROM entries WHERE thread = ? AND kind = 'message' AND ${column} IS NOT NULL AND NOT ${systemCardSql("card")} ORDER BY n DESC LIMIT 1`, thread);
      const a = latest("card"), b = latest("options");
      n = a && b ? Math.max(a.n, b.n) : (a ?? b)?.n;
    }
    if (n === undefined) return undefined;
    if (!this.#cardWaits(thread, n)) return undefined;
    return n;
  }

  /// Whether the card posted at `n` still waits (not its replacement by a newer one: the callers see to that): a
  /// system card until it is closed, a conversational one until it is closed or a person's message after it reached
  /// its agent (card-kinds.ts).
  #cardWaits(thread: number, n: number): boolean {
    if (this.#one("SELECT 1 FROM closed_cards WHERE thread = ? AND n = ?", thread, n) !== undefined) return false;
    if (this.#one(SYSTEM_CARD_AT, thread, n) !== undefined) return this.#one(SYSTEM_CARD_KEPT, thread, n) !== undefined;
    return this.#one(ANSWER_AFTER, thread, n) === undefined;
  }

  /// The conversational card posted before `n`. A prepared thread seeks it directly. An old thread still being prepared
  /// uses the original query: callers that tell a connect about this event must answer now, from the event's current
  /// state.
  #previousCard(thread: number, n: number): number | null {
    if (cardPostsReady(this.db, thread)) return this.#one(CONVERSATION_CARD_BEFORE, thread, n)?.n ?? null;
    const before = this.#one(CARD_BEFORE_LATEST_PERSON, thread, n).n;
    return before === null || this.#one(SYSTEM_CARD_AT, thread, before) !== undefined ? null : before;
  }

  /// Whether the card at `n` stopped waiting after it was posted, with nothing closing it: a conversational card by a
  /// person's message that reached its agent or a newer conversational card; a system card never so.
  #cardEndedAfter(thread: number, n: number): boolean {
    if (this.#one(SYSTEM_CARD_AT, thread, n) !== undefined) return false;
    if (this.#one(ANSWER_AFTER, thread, n) !== undefined) return true;
    if (cardPostsReady(this.db, thread)) {
      return this.#one(`SELECT 1 FROM card_posts c JOIN entries e ON e.thread = c.thread AND e.n = c.n
        WHERE c.thread = ?1 AND c.n > ?2 AND NOT ${systemCardSql("e.card")} LIMIT 1`, thread, n) !== undefined;
    }
    return this.#one(CLOSED_CARD_AFTER, thread, n)!.ended !== 0;
  }

  /// The card whose wait ended with this person's message (as it reached its agent: card-kinds.ts). This follows the
  /// same entry-order rules as pendingCard and answersSince, so a message written before a new card cannot be mistaken
  /// for its answer. A card already withdrawn or closed is not attributed to a later message, nor is a system card.
  cardEndedByMessage(thread: number, n: number): [MessageRow, Json] | null {
    if (this.#one(ANSWER_AT, thread, n) === undefined) return null;
    const asked = this.#previousCard(thread, n);
    if (asked === null) return null;
    const earlier = this.#one(ANSWER_BETWEEN, thread, asked, n);
    const closed = this.#one("SELECT 1 FROM closed_cards WHERE thread = ? AND n = ?", thread, asked);
    if (earlier || closed) return null;
    const row = this.#one("SELECT card, options FROM entries WHERE thread = ? AND n = ?", thread, asked);
    const card = row ? cardOf(row.card, row.options) : undefined;
    const message = this.#one("SELECT * FROM merged WHERE thread = ? AND n = ?", thread, asked);
    return card === undefined || !message ? null : [toMessage(message), card];
  }

  /// The card a new card (the post at `n`) replaced: the thread's conversational card before it, if it was still
  /// pending then (no person's message after it reached its agent, nor was it closed or withdrawn). A system card
  /// replaces none and is replaced by none.
  cardReplacedBy(thread: number, n: number): [MessageRow, Json] | null {
    const carded = this.#one("SELECT card FROM entries WHERE thread = ? AND n = ? AND kind = 'message' AND (card IS NOT NULL OR options IS NOT NULL)", thread, n);
    if (!carded || this.#one(SYSTEM_CARD_AT, thread, n) !== undefined) return null;
    const asked = this.#previousCard(thread, n);
    if (asked === null) return null;
    const answered = this.#one(ANSWER_BETWEEN, thread, asked, n);
    const closed = this.#one("SELECT 1 FROM closed_cards WHERE thread = ? AND n = ?", thread, asked);
    if (answered || closed) return null;
    return this.#cardPost(thread, asked);
  }

  /// A card closed without a message (closed_cards) while it waited (no person had written after it, nor a newer card
  /// replaced it: one answered and withdrawn after is not closed again): its post, its card, and who closed it (its own
  /// agent withdrawing it, or a person's choice).
  closedCard(thread: number, n: number): [MessageRow, Json, string] | null {
    const by = this.#one("SELECT viewer FROM closed_cards WHERE thread = ? AND n = ?", thread, n);
    if (by === undefined || this.#cardEndedAfter(thread, n)) return null;
    const found = this.#cardPost(thread, n);
    return found === null ? null : [...found, by.viewer as string];
  }

  /// The post at `n` as merged, and its card; null where it has none.
  #cardPost(thread: number, n: number): [MessageRow, Json] | null {
    const row = this.#one("SELECT card, options FROM entries WHERE thread = ? AND n = ? AND kind = 'message'", thread, n);
    const card = row ? cardOf(row.card, row.options) : undefined;
    const message = card === undefined ? undefined : this.#one("SELECT * FROM merged WHERE thread = ? AND n = ?", thread, n);
    return card === undefined || !message ? null : [toMessage(message), card];
  }

  /// The message an agent's need without a card asks with, while no person has written after it: the one its turn is
  /// about (`about`, an entry n), else the agent's latest message during the turn (`during`: from, to, ms); with the two
  /// messages before it. Null in an archived chat, or when that message has a card.
  askingMessage(thread: number, about: number | null, during: [number, number]): [MessageRow, MessageRow[]] | null {
    const n: number | null =
      about ??
      this.#one(this.#legacyAgent ? LEGACY_ASKED_DURING : ASKED_DURING_NO_PROPOSAL, thread, during[0], during[1]).n ??
      (this.#legacyAgent ? null : this.#one(ASKED_LATEST_NO_PROPOSAL, thread, during[1])?.n ?? null);
    if (n === null) return null;
    const answered = this.#one(ANSWER_AFTER, thread, n) !== undefined;
    // A post with a card or proposal is not a plain-text askingMessage.
    const carded = this.#one(CARDED_OR_PROPOSAL_AT, thread, n) !== undefined;
    if (answered || carded) return null;
    const messages = this.messagesBefore(thread, n + 1, 3);
    const m = messages.pop();
    return m && m.n === n && m.authorKind === "agent" ? [m, messages] : null;
  }

  /// Whether a card of the thread was closed since `since` (ms): a person decided it, or its agent withdrew it.
  cardClosedSince(thread: number, since: number): boolean {
    return this.#one("SELECT 1 FROM closed_cards WHERE thread = ? AND at >= ? LIMIT 1", thread, since) !== undefined;
  }

  /// The cards a viewer dismissed, as "thread:n" (read/store.ts's key for the Rust's (thread, n)).
  dismissed(viewer: string): Set<string> {
    return new Set(this.#all("SELECT thread, n FROM dismissed WHERE viewer = ?", viewer).map((r) => `${r.thread}:${r.n}`));
  }

  /// A viewer will not take up a card (the post at `n`): it leaves their list, on every device of theirs.
  dismiss(viewer: string, thread: number, n: number): void {
    this.#with((changes) => {
      this.#run("INSERT OR IGNORE INTO dismissed (viewer, thread, n, at) VALUES (?, ?, ?, ?)", viewer, thread, n, this.now());
      changes.push({ type: "dismissed", viewer, card: { thread, n } });
    });
  }

  /// The system cards still waiting (pending_system_cards), a page at a time after (thread, n), of one chat or all:
  /// their post's author, ts and card (sessions/system-cards.ts).
  waitingSystemCards(after: [number, number], limit: number, thread: number | null = null): { thread: number; n: number; ts: string | null; author: string; at: number; card: unknown }[] {
    const rows = thread === null
      ? this.#all(`${WAITING_SYSTEM_CARDS} WHERE s.thread > ?1 OR (s.thread = ?1 AND s.n > ?2) ORDER BY s.thread, s.n LIMIT ?3`, after[0], after[1], limit)
      : this.#all(`${WAITING_SYSTEM_CARDS} WHERE s.thread = ?1 AND s.n > ?2 ORDER BY s.n LIMIT ?3`, thread, thread === after[0] ? after[1] : -1, limit);
    return rows.map((r) => {
      let card: unknown = null;
      try { card = typeof r.card === "string" ? JSON.parse(r.card) : null; } catch {}
      return { thread: r.thread, n: r.n, ts: r.ts ?? null, author: r.author, at: Number(r.at) || 0, card };
    });
  }

  /// Closes a system card whose request no longer waits on this station, as its agent would withdraw it: whether it
  /// was still waiting (sessions/system-cards.ts).
  closeStrandedCard(thread: number, n: number, agent: string): boolean {
    return this.#with((changes) => {
      const closed = this.#run("INSERT OR IGNORE INTO closed_cards (thread, n, viewer, at) VALUES (?, ?, ?, ?)", thread, n, agent, this.now()) > 0;
      if (closed) changes.push({ type: "thread", id: thread, entries: [], closed: n });
      return closed;
    });
  }

  /// The author withdraws one exact card, without deleting its post or declaring the chat complete.
  withdrawCard(agent: string, thread: number, ts: string): boolean {
    return this.#with((changes) => {
      const r = this.#one(
        "SELECT n FROM entries WHERE thread = ? AND ts = ? AND kind = 'message' AND author_kind = 'agent' AND author = ? AND (card IS NOT NULL OR options IS NOT NULL)",
        thread, ts, agent,
      );
      if (r === undefined) return false;
      const closed = this.#run("INSERT OR IGNORE INTO closed_cards (thread, n, viewer, at) VALUES (?, ?, ?, ?)", thread, r.n, agent, this.now()) > 0;
      changes.push({ type: "thread", id: thread, entries: [], ...(closed ? { closed: r.n } : {}) });
      return true;
    });
  }

  /// The author restates its card on the post at `ts` (an edit entry with the post's words and `card`): what became of
  /// it, said on the post itself (a vault request's outcome). Whether the post was found.
  restateCard(agent: string, thread: number, ts: string, card: (was: Json) => Json): boolean {
    return this.#restateCard(agent, thread, ts, card)!;
  }

  /// Save the request, close its card when requested, and queue the outcome as one transaction. Announce the close
  /// only after it commits; a missing card is checked again when the queued result is applied.
  saveCardOutcome(item: Omit<CardOutcome, "id">, save: () => void): string {
    // Store listeners cannot be deferred until an arbitrary caller's outer transaction commits.
    if (this.db.isTransaction) throw new Error("card outcome save must run outside an existing transaction");
    return this.#with((changes) => {
      let closed: number | null = null;
      // Take the writer before inspecting the queue: a different connection committing after a deferred read would
      // otherwise leave this request unable to promote its snapshot to a write transaction.
      const id = this.#tx(() => saveWithCardOutcome(this.db, item, () => {
        save();
        if (item.close) {
          const row = this.#one("SELECT n FROM entries WHERE thread=? AND ts=? AND kind='message' AND author_kind='agent' AND author=? AND card IS NOT NULL", item.thread, item.ts, item.agent);
          if (row !== undefined && this.#run("INSERT OR IGNORE INTO closed_cards(thread,n,viewer,at) VALUES(?,?,?,?)",
            item.thread, row.n, item.agent, this.now()) > 0) closed = row.n;
        }
      }));
      if (closed !== null) changes.push({ type: "thread", id: item.thread, entries: [], closed });
      return id;
    });
  }

  /// Apply the oldest queued outcome to its card, or discard it if its post is gone. False means another consumer
  /// has already advanced that card; undefined means its old edits need a guarded paged read. The edit, any close and the
  /// queue advance commit together.
  restateQueuedCard(item: CardOutcome, prepared?: { scan: CardEditScan; card: string | null; edit?: string | null }): boolean | undefined {
    if (prepared && (prepared.scan.thread !== item.thread || prepared.scan.ts !== item.ts || prepared.scan.agent !== item.agent))
      throw new Error("card scan belongs to a different outcome");
    try {
      return this.#tryNow(() => this.#restateCard(item.agent, item.thread, item.ts,
        (card) => ({ ...card, [item.field]: { ...card?.[item.field], outcome: item.outcome } }), item, prepared));
    } finally {
      if (prepared) try { this.endCardEditScan(prepared.scan); }
      catch (error) { log.warn("store", "a card scan guard could not be released", { error: (error as Error).message }); }
    }
  }

  /// Guard the target before a worker pages through its older card edits. A stale scan is rejected at write time.
  beginCardEditScan(item: CardOutcome): CardEditScan | null {
    return this.#tryNow(() => {
      const first = this.#one("SELECT CAST(n AS TEXT) AS n FROM entries WHERE thread=? AND ts=? AND kind='message' AND author_kind='agent' AND author=? AND card IS NOT NULL", item.thread, item.ts, item.agent);
      if (first === undefined) return null;
      const checked = ensureCardScanGuard(this.db), token = randomBytes(16).toString("hex"), target = first.n as string;
      const registered = this.#tx(() => {
        if (restateGuardSchema(this.db) !== checked) return false;
        const hasTs = this.#one("SELECT 1 FROM sqlite_master WHERE type='index' AND name='entries_ts'") === undefined ? 0 : 1;
        this.#run(`UPDATE card_scan_meta SET schema_version=?,has_ts_index=? WHERE id=1
          AND (schema_version<>? OR has_ts_index<>?)`, checked, hasTs, checked, hasTs);
        this.#run(`INSERT INTO card_scan_guard(thread,target,token,dirty) VALUES(?,CAST(? AS INTEGER),?,0)
          ON CONFLICT(thread,target) DO UPDATE SET token=excluded.token,dirty=0`, item.thread, target, token);
        return true;
      }, true);
      if (!registered) return null;
      let keep = false;
      try {
        this.db.exec("SAVEPOINT card_edit_scan");
        try {
          const schema = restateGuardSchema(this.db);
          const row = this.#one("SELECT CAST(n AS TEXT) AS n FROM entries WHERE thread=? AND ts=? AND kind='message' AND author_kind='agent' AND author=? AND card IS NOT NULL", item.thread, item.ts, item.agent);
          const guard = this.#one("SELECT token,dirty FROM card_scan_guard WHERE thread=? AND target=CAST(? AS INTEGER)", item.thread, target);
          if (schema !== checked || row === undefined || row.n !== target || guard?.token !== token || guard.dirty !== 0) return null;
          keep = true;
          return { thread: item.thread, ts: item.ts, agent: item.agent, target: row.n, token, schema };
        } finally { this.db.exec("RELEASE card_edit_scan"); }
      } finally {
        if (!keep) this.#run("DELETE FROM card_scan_guard WHERE thread=? AND target=CAST(? AS INTEGER) AND token=?", item.thread, target, token);
      }
    });
  }

  endCardEditScan(scan: CardEditScan): void {
    this.#tryNow(() => this.#run("DELETE FROM card_scan_guard WHERE thread=? AND target=CAST(? AS INTEGER) AND token=?", scan.thread, scan.target, scan.token));
  }

  #restateCard(agent: string, thread: number, ts: string, card: (was: Json) => Json, queued?: CardOutcome,
    prepared?: { scan: CardEditScan; card: string | null; edit?: string | null }): boolean | undefined {
    return this.#with((changes) => {
      const postExists = () => this.#one("SELECT 1 FROM entries WHERE thread=? AND ts=? AND kind='message' AND author_kind='agent' AND author=? AND card IS NOT NULL", thread, ts, agent) !== undefined;
      // A missing post is checked again under the write lock before its queued outcome can be discarded.
      const discard = (): boolean | null => this.#tx(() => {
        if (postExists()) return null;
        return completeCardOutcome(this.db, queued!);
      }, true);
      // A missing or foreign post needs neither a guard nor edit-index preparation.
      if (!postExists()) {
        if (!queued) return false;
        const result = discard();
        if (result !== null) return result;
      }
      type Current = { message: MessageRow; card: Json; broken: boolean };
      const read = (): Current | null | undefined => {
        const r = this.#one("SELECT CAST(n AS TEXT) AS n,card FROM entries WHERE thread = ? AND ts = ? AND kind = 'message' AND author_kind = 'agent' AND author = ? AND card IS NOT NULL", thread, ts, agent);
        if (r === undefined) return null;
        if (prepared && prepared.scan.target !== r.n) return undefined;
        const mode = legacyMergedEditMode(this.db);
        if (queued) {
          let message: MessageRow | null;
          let last: string | null | undefined;
          if (legacyMergedReadReady(this.db)) {
            message = this.#messageAt(thread, ts);
          } else {
            const edit = prepared ? prepared.edit : boundedEditKey(this.db, thread, r.n);
            if (edit === undefined) return undefined;
            const row = this.#one(LAST_MESSAGE_WITH_EDIT, thread, r.n, edit);
            message = row === undefined ? null : toMessage(row);
            // If the latest target entry itself carries a card, it is also the latest eligible card edit. If there
            // is no target entry, there can be no card edit either.
            if (edit === null) last = null;
            else {
              const entry = this.#one("SELECT kind,card FROM entries WHERE thread=? AND n=CAST(? AS INTEGER)", thread, edit);
              if (entry?.kind === "edit" && entry.card !== null) last = entry.card;
            }
          }
          if (message === null) return null;
          if (prepared) last = prepared.card;
          else if (last === undefined) last = boundedCardEdit(this.db, thread, r.n, mode === "native");
          if (last === undefined) return undefined;
          return { message, card: parsed(last ?? r.card), broken: false };
        }
        const broken = mode === "repair";
        const latest = broken ? this.#one("SELECT CAST(MAX(n) AS TEXT) AS n FROM entries WHERE thread=?1 AND target=CAST(?2 AS INTEGER)", thread, r.n)?.n ?? null : null;
        const row = broken ? this.#one(LAST_MESSAGE_WITH_EDIT, thread, r.n, latest) : undefined;
        const message = broken ? (row === undefined ? null : toMessage(row)) : this.#messageAt(thread, ts);
        if (message === null) return null;
        const last = mode === "legacy" || mode === "legacy-old-index"
          ? this.#one(`SELECT x.card FROM entries x WHERE x.thread=?1 AND x.n=(${legacyEditLatest("?1","?2","x.kind='edit' AND x.card IS NOT NULL",mode === "legacy-old-index")})`, thread, r.n)
          : this.#one("SELECT card FROM entries WHERE thread = ? AND kind = 'edit' AND target = ? AND card IS NOT NULL ORDER BY n DESC LIMIT 1", thread, r.n);
        return { message, card: parsed(last?.card ?? r.card), broken };
      };
      const retry = Symbol("restate changed"), repair = Symbol("restate repair"), missing = Symbol("restate missing"), stale = Symbol("restate consumed"), pending = Symbol("restate pending");
      const token = prepared?.scan.token ?? randomBytes(16).toString("hex");
      let retries = 0, registered = prepared !== undefined;
      try {
        for (;;) {
          const checkedSchema = prepared?.scan.schema ?? ensureRestateGuard(this.db);
          if (!prepared) {
            try {
              this.#run(`INSERT INTO restate_guard(thread,token,dirty) VALUES(?,?,0)
                ON CONFLICT(thread) DO UPDATE SET token=excluded.token,dirty=0`, thread, token);
            } catch (error) {
              if (restateGuardSchema(this.db) !== checkedSchema) { retries++; continue; }
              throw error;
            }
            registered = true;
          }
          // A guard follows this thread while the message and card are read in one snapshot. The potentially long
          // old lookup stays outside the write transaction; a write elsewhere does not invalidate it.
          this.db.exec("SAVEPOINT restate_card_read");
          let current: Current | null | undefined, schema: number;
          try {
            schema = restateGuardSchema(this.db);
            const guard = prepared ? this.#one("SELECT token,dirty FROM card_scan_guard WHERE thread=? AND target=CAST(? AS INTEGER)", thread, prepared.scan.target) : null;
            current = prepared && (schema !== checkedSchema || guard?.token !== token || guard.dirty !== 0) ? undefined : read();
          }
          finally { this.db.exec("RELEASE restate_card_read"); }
          if (current === undefined) return undefined;
          if (current === null) {
            if (!queued) return false;
            const result = discard();
            if (result !== null) return result;
            continue;
          }
          if (schema !== checkedSchema) { retries++; continue; }
          if (current.broken || widgetSourceBeforeAddNeedsRepair(this.db)) repairMergedEditLookup(this.db);
          const entry: EntryRow = {
            agentIdentity: undefined, thread, n: 0, kind: "edit", target: current.message.n, ts: null,
            authorKind: current.message.authorKind, author: current.message.author, text: current.message.text,
            attachments: current.message.attachments, quotes: current.message.quotes,
            declared: null, client: null, profile: null, runtime: null, options: undefined, card: undefined, at: this.now(),
          };
          try {
            let closed: number | null = null;
            this.#append(entry, changes, () => {
              if (restateGuardSchema(this.db) !== schema) throw retry;
              if (legacyMergedNeedsRepair(this.db) || widgetSourceBeforeAddNeedsRepair(this.db)) throw repair;
              const guard = prepared
                ? this.#one("SELECT token,dirty FROM card_scan_guard WHERE thread=? AND target=CAST(? AS INTEGER)", thread, prepared.scan.target)
                : this.#one("SELECT token,dirty FROM restate_guard WHERE thread=?", thread);
              if (guard?.token !== token || guard.dirty !== 0) {
                if (prepared) throw retry;
                // Retry outside the lock first; after repeated changes to this thread, reread under the lock so two
                // writers or two restatements cannot keep one another waiting indefinitely.
                if (retries < 1) throw retry;
                current = read();
                if (current === undefined) throw pending;
                if (current === null) throw missing;
                if (current.broken) throw repair;
                entry.target = current.message.n;
                entry.authorKind = current.message.authorKind;
                entry.author = current.message.author;
                entry.text = current.message.text;
                entry.attachments = current.message.attachments;
                entry.quotes = current.message.quotes;
              }
              if (prepared) this.#run("DELETE FROM card_scan_guard WHERE thread=? AND target=CAST(? AS INTEGER) AND token=?", thread, prepared.scan.target, token);
              else this.#run("DELETE FROM restate_guard WHERE thread=? AND token=?", thread, token);
              if (queued) {
                if (!completeCardOutcome(this.db, queued)) throw stale;
                if (queued.close && this.#run("INSERT OR IGNORE INTO closed_cards (thread,n,viewer,at) VALUES (?,?,?,?)",
                  thread, current!.message.n, agent, this.now()) > 0) closed = current!.message.n;
              }
              entry.card = card(current!.card);
            }, queued !== undefined, () => {
              if (closed !== null) changes.push({ type: "thread", id: thread, entries: [], closed });
            });
            registered = false;
            return true;
          } catch (error) {
            if (error === pending) return undefined;
            if (error === stale) return false;
            if (error === missing) {
              if (!queued) return false;
              const result = discard();
              if (result !== null) return result;
              continue;
            }
            if (error === retry) { if (prepared) return undefined; retries++; continue; }
            if (error === repair) { repairMergedEditLookup(this.db); if (prepared) return undefined; retries++; continue; }
            throw error;
          }
        }
      } finally {
        if (registered) {
          try {
            if (prepared) this.#run("DELETE FROM card_scan_guard WHERE thread=? AND target=CAST(? AS INTEGER) AND token=?", thread, prepared.scan.target, token);
            else this.#run("DELETE FROM restate_guard WHERE thread=? AND token=?", thread, token);
          }
          catch (error) { log.warn("store", "a card restatement guard could not be released", { error: (error as Error).message }); }
        }
      }
    });
  }

  /// The login cards of a login (`{"type": "login", "login": <id>}`) still waiting: closed for
  /// everyone as the login ends, as their agent would withdraw them (nobody answered, nobody is woken: the station tells
  /// the agent itself). The sessions whose cards they were.
  closeLoginCards(login: string): string[] {
    return this.#with((changes) => {
      const pattern = `%"login":${JSON.stringify(login)}%`;
      let rows: Json[];
      if (!this.#legacyLoginCards) rows = this.#all(LOGIN_CARDS, pattern);
      else {
        const native = this.#one("SELECT 1 FROM sqlite_master WHERE type='index' AND name='entries_login_cards'") !== undefined;
        const keyed = /^[0-9a-z]{1,40}$/i.test(login);
        const read = (useNative: boolean) => keyed
          ? this.#all(useNative ? LEGACY_LOGIN_CARDS_NATIVE : LEGACY_LOGIN_CARDS, login.toLowerCase(), pattern)
          : this.#all(useNative ? LOGIN_CARDS : LEGACY_LOGIN_CARDS_FALLBACK, pattern);
        try { rows = read(native); }
        catch (error) {
          // Another connection can remove the older index between the check and preparing the statement.
          if (!native || !(error instanceof Error) || !error.message.includes("no such index: entries_login_cards")) throw error;
          rows = read(false);
        }
      }
      for (const r of rows) {
        this.#run("INSERT OR IGNORE INTO closed_cards (thread, n, viewer, at) VALUES (?, ?, ?, ?)", r.thread, r.n, r.author, this.now());
        changes.push({ type: "thread", id: r.thread, entries: [], closed: r.n });
      }
      return [...new Set(rows.map((r) => r.author as string))];
    });
  }

  /// Close this exact pending card for everyone. This writes no message or delivery: the agent stays asleep, and is
  /// told the choice with what it is next handed (card_choices). A stale
  /// click cannot close a newer question or overwrite a newer turn's state. Its agent may still be in the turn that
  /// asked (it goes on after posting, or a notice woke it): the card closes all the same, the choice is kept on that
  /// turn as its need, and the turn ends final when it ends (endTurn). `lang` is lang.rs `spoken()`: the request's.
  /// `option` is the chosen option's label, `optionId` its id (card-choice.ts): the card's own label is what is kept.
  closeCard(viewer: string, thread: number, n: number, option: string, lang: Lang = stationLang(), optionId?: string): boolean {
    return this.#with((changes) => {
      // Told only when it got as far as closing it (one already closed says true and tells nothing, as the Rust).
      let closed: { agent: string; changed: boolean } | null = null;
      const done = this.#tx(() => {
        const offered = this.#one("SELECT author, ts, at, card, options FROM entries WHERE thread = ? AND n = ? AND kind = 'message'", thread, n);
        if (offered === undefined) return false;
        const card = cardOf(offered.card, offered.options);
        if (card === undefined) return false;
        const matched = matchCloseCardOption(card, option, optionId);
        if (matched === null) return false;
        if (this.#one("SELECT 1 FROM closed_cards WHERE thread = ? AND n = ?", thread, n) !== undefined) return true;
        // The offered row exists and has a card. Only a later person, card or legacy options can end its wait;
        // reuse the same indexed checks as closedCard instead of walking the intervening ordinary messages.
        if (this.#cardEndedAfter(thread, n)) return false;
        this.#run("INSERT INTO closed_cards (thread, n, viewer, at) VALUES (?, ?, ?, ?)", thread, n, viewer, this.now());
        // Its agent hears nothing now: it is told the choice with what it is next handed (untoldCardChoices).
        this.#run("INSERT OR REPLACE INTO card_choices (thread, n, session, ts, viewer, option, at) VALUES (?, ?, ?, ?, ?, ?, ?)", thread, n, offered.author, offered.ts ?? null, viewer, matched.label, this.now());
        const chosen = tr(lang, "station.card.chosen", { option: matched.label });
        const changed = this.#run(
          `UPDATE turns SET declared = 'final', need = ?5, wait_seconds = NULL
           WHERE id = (SELECT id FROM turns WHERE session_key = ?1 ORDER BY started_at DESC LIMIT 1)
             AND declared IN ('block', 'need_help', 'need_human', 'need_decision') AND ended_at IS NOT NULL
             AND ((about_thread = ?2 AND about_n = ?3) OR (about_n IS NULL AND thread = ?2 AND started_at <= ?4))`,
          offered.author, thread, n, offered.at, chosen,
        );
        // Still in the turn that asked: the choice is its need once it ends (endTurn makes it final then).
        this.#run(
          `UPDATE turns SET need = ?4
           WHERE id = (SELECT id FROM turns WHERE session_key = ?1 ORDER BY started_at DESC LIMIT 1)
             AND ended_at IS NULL AND about_thread = ?2 AND about_n = ?3`,
          offered.author, thread, n, chosen,
        );
        closed = { agent: offered.author, changed: changed > 0 };
        return true;
      });
      const told = closed as { agent: string; changed: boolean } | null;
      if (told !== null) {
        if (told.changed) changes.push({ type: "session", key: told.agent });
        changes.push({ type: "thread", id: thread, entries: [], closed: n });
      }
      return done;
    });
  }

  /// What people chose on the session's cards with an option that closes them, which it has not been told: the oldest
  /// first, at most `limit` (the rest with what it is handed after).
  untoldCardChoices(session: string, limit = 20): CardChoice[] {
    return this.#all("SELECT thread, n, ts, viewer, option, at FROM card_choices INDEXED BY card_choices_untold WHERE session = ? AND told_at IS NULL ORDER BY at LIMIT ?", session, limit)
      .map((r) => this.#cardChoice(r));
  }

  /// What each moved session's agent is told once of its chat having moved here from a station retired (retire.ts): set,
  /// in one transaction, for each session that is here and was not told one already.
  setMovedNotes(notes: readonly { session: string; text: string }[]): void {
    if (notes.length === 0) return;
    this.#tx(() => {
      for (const n of notes) this.#run("INSERT OR IGNORE INTO moved_notes (session, text, told_at) SELECT ?, ?, NULL WHERE EXISTS (SELECT 1 FROM sessions WHERE key = ?)", n.session, n.text, n.session);
    });
    for (const r of this.#all("SELECT session FROM moved_notes WHERE told_at IS NULL AND session IN (SELECT value FROM json_each(?))", JSON.stringify(notes.map((n) => n.session)))) this.#movedUntold.add(r.session as string);
  }

  /// What it is to be told of its chat having moved here, not told yet (null: nothing). Asked as each turn starts: the
  /// database only for a session that has one (`#movedUntold`).
  untoldMovedNote(session: string): string | null {
    if (!this.#movedUntold.has(session)) return null;
    return (this.#one("SELECT text FROM moved_notes WHERE session = ? AND told_at IS NULL", session)?.text as string | undefined) ?? null;
  }

  /// It was told.
  markMovedNoteTold(session: string): void {
    if (!this.#movedUntold.delete(session)) return;
    this.#run("UPDATE moved_notes SET told_at = ? WHERE session = ? AND told_at IS NULL", this.now(), session);
  }
  /// The sessions with a note of their chat having moved here not told yet, read as the store opens.
  readonly #movedUntold = new Set<string>();

  /// The agent was told these choices.
  markCardChoicesTold(session: string, told: readonly Pick<CardChoice, "thread" | "n">[]): void {
    const now = this.now();
    for (const { thread, n } of told) this.#run("UPDATE card_choices SET told_at = ? WHERE thread = ? AND n = ? AND session = ? AND told_at IS NULL", now, thread, n, session);
  }

  /// The choices that closed these posts' cards of a thread (chat_history), by post.
  cardChoices(thread: number, ns: readonly number[]): Map<number, CardChoice> {
    const out = new Map<number, CardChoice>();
    for (const n of ns) {
      const r = this.#one("SELECT thread, n, ts, viewer, option, at FROM card_choices WHERE thread = ? AND n = ?", thread, n);
      if (r !== undefined) out.set(n, this.#cardChoice(r));
    }
    return out;
  }

  /// Which of these posts of a thread are system cards still waiting (chat_history): each waits until it is closed,
  /// several at once (card-kinds.ts), by pending_system_cards' key.
  systemCardsWaiting(thread: number, ns: readonly number[]): Set<number> {
    const out = new Set<number>();
    for (const n of ns) {
      if (this.#one(SYSTEM_CARD_KEPT, thread, n) === undefined) continue;
      if (this.#one("SELECT 1 FROM closed_cards WHERE thread = ? AND n = ?", thread, n) === undefined) out.add(n);
    }
    return out;
  }

  /// The post's words as first written: an edit of them is not looked for.
  #cardChoice(r: Json): CardChoice {
    const t = this.#one("SELECT channel, thread_ts FROM threads WHERE id = ?", r.thread);
    const post = this.#one("SELECT text FROM entries WHERE thread = ? AND n = ? AND kind = 'message'", r.thread, r.n);
    return { thread: r.thread, n: r.n, ts: r.ts ?? null, where: t ? [t.channel, t.thread_ts] : null, question: post?.text ?? null, by: r.viewer, option: r.option, at: r.at };
  }

  // ── identities ──

  /// The Slack users a viewer said are them: their messages are the viewer's own.
  slackIdentities(viewer: string): string[] {
    return this.#all("SELECT slack_user FROM identities WHERE viewer = ? ORDER BY at", viewer).map((r) => r.slack_user);
  }

  /// Binds a Slack user to a viewer ("这是我"), or unbinds it. Nobody checks: it is the viewer's word.
  setSlackIdentity(viewer: string, user: string, bound: boolean): void {
    this.#with((changes) => {
      if (bound) this.#run("INSERT OR IGNORE INTO identities (viewer, slack_user, at) VALUES (?, ?, ?)", viewer, user, this.now());
      else this.#run("DELETE FROM identities WHERE viewer = ? AND slack_user = ?", viewer, user);
      changes.push({ type: "identities", viewer });
    });
  }

  // ── turns ──

  /// An open in progress and a synthetic queue failure say nothing about where the conversation ran.
  /// Search only this runtime session's interval (turns_by_end). Before turns recorded their own profile,
  /// a completed turn on a transcript known to be this profile's is enough.
  hasRunInContext(row: SessionRow): boolean {
    if (!row.runtimeSessionId) return false;
    return this.#one(HAS_RUN_IN_CONTEXT, row.key, row.runtimeSessionId, row.runtime, row.profile) !== undefined;
  }

  /// Whether the session has had a turn.
  hasTurns(session: string): boolean {
    return this.#one("SELECT EXISTS (SELECT 1 FROM turns WHERE session_key = ?) AS e", session).e !== 0;
  }

  /// Whom session `session`'s latest turn works for (`startTurnFor`), by the index on its turns; none before a turn said.
  latestTurnPerson(session: string): string | null {
    // (a person's: never AUTOMATED_PERSON's, the turns no person started, which open nothing for anyone; nor one from
    // before turns said whom they were for, which says no one)
    return (this.#one("SELECT person FROM turns WHERE session_key = ? AND person IS NOT NULL AND person NOT IN ('', ?) ORDER BY started_at DESC LIMIT 1", session, AUTOMATED_PERSON) as { person: string | null } | undefined)?.person ?? null;
  }

  startTurn(id: string, session: string, kind: string): void {
    this.startTurnFor(id, session, kind, { profile: null, person: null, thread: null });
  }

  /// Starts a turn for someone: the person whose message it answers, in that thread, on that profile. A turn that goes
  /// on with the work of the one before it (resume, nudge, title) is theirs. One nothing a person said started afresh
  /// (a job ending, a watch or notice, another agent's letter: no person and no thread given, AUTOMATED_TURN_KINDS) is
  /// AUTOMATED_PERSON's, never the last person who spoke; it stays in the thread of the turn before.
  startTurnFor(id: string, session: string, kind: string, by: TurnFor): void {
    this.#with((changes) => {
      // The latest turn's alone (by the index on them): each says it, so one with none had none before it to say. Asked
      // for the latest that says it, a session that never had anyone's read back over every turn it had (1.4 s on a station).
      const before = (column: string) => `(SELECT ${column} FROM turns WHERE session_key = ?2 ORDER BY started_at DESC LIMIT 1)`;
      const automated = by.person === null && by.thread === null && (AUTOMATED_TURN_KINDS as readonly string[]).includes(kind);
      this.#run(
        `INSERT INTO turns (id, session_key, kind, started_at, profile, person, thread) VALUES (?1, ?2, ?3, ?4, ?5, COALESCE(?6, ${before("person")}), COALESCE(?7, ${before("thread")}))`,
        id, session, kind, this.now(), by.profile, automated ? AUTOMATED_PERSON : by.person, by.thread,
      );
      changes.push({ type: "session", key: session });
      if (kind !== "title") changes.push({ type: "workload" });
    });
  }

  /// What a turn waits for once it ends as waiting (chat_state waiting `for`), in the agent's words, and whether that is
  /// its session's watch keeping on (`watch`).
  setWaitFor(id: string, what: string, watch: boolean): void {
    this.#run("UPDATE turns SET wait_for = ?, wait_watch = ? WHERE id = ?", what, watch ? 1 : 0, id);
  }

  /// The message a turn's state is about (`about`: thread, entry and ts), or none.
  setAbout(id: string, about: [number, number, string] | null): void {
    const [thread, n, ts] = about ?? [null, null, null];
    this.#run("UPDATE turns SET about_thread = ?, about_n = ?, about_ts = ? WHERE id = ?", thread, n, ts, id);
  }

  /// The last migration note a session was told; 0 for one never told any.
  toldNotes(key: string): number {
    return this.#one("SELECT told_notes FROM sessions WHERE key = ?", key)?.told_notes ?? 0;
  }

  setToldNotes(key: string, n: number): void {
    this.#run("UPDATE sessions SET told_notes = ? WHERE key = ?", n, key);
  }

  /// What a turn needs of a person once it ends as need_help (`need`), in the agent's words.
  setNeed(id: string, what: string): void {
    this.#run("UPDATE turns SET need = ? WHERE id = ?", what, id);
  }

  /// What a running turn says it ends in (`declared`, `waitSeconds` as `endTurn` takes them), on record as it is said: a
  /// station that dies before the turn ends (killed while handing over) leaves it for the next one to end the turn in.
  /// Its session is told changed as a wait is said or left (`#waited`), with no read more on the main thread: what
  /// clients offer (clearing the context of a turn that waits) goes by it, and any other state is told as the turn ends.
  declareTurn(id: string, declared: string | null, waitSeconds: number | null): void {
    this.#with((changes) => {
      const left = this.#waited.delete(id);
      const turn = this.#one("UPDATE turns SET declared = ?, wait_seconds = ? WHERE id = ? AND ended_at IS NULL RETURNING session_key", declared, waitSeconds, id);
      if (turn === undefined) return;
      if (declared === "waiting") this.#waited.add(id);
      if (declared === "waiting" || left || declared === null) changes.push({ type: "session", key: turn.session_key });
    });
  }

  /// Ends a turn; `waitSeconds` is how long a turn ending as waiting waits at most. One that ends needing a person about
  /// a card closed while it ran (closeCard) needs nothing more: it ends final.
  endTurn(id: string, outcome: string, detail: string | null, declared: string | null, waitSeconds: number | null): void {
    this.#with((changes) => {
      this.#waited.delete(id);
      const prev = this.#one("SELECT session_key, kind, ended_at FROM turns WHERE id = ?", id);
      this.#run("UPDATE turns SET ended_at = ?, outcome = ?, detail = ?, declared = ?, wait_seconds = ? WHERE id = ?", this.now(), outcome, detail, declared, waitSeconds, id);
      this.#run(
        `UPDATE turns SET declared = 'final', wait_seconds = NULL
         WHERE id = ? AND declared IN ('block', 'need_help', 'need_human', 'need_decision') AND about_n IS NOT NULL
           AND EXISTS (SELECT 1 FROM closed_cards c WHERE c.thread = turns.about_thread AND c.n = turns.about_n)`,
        id,
      );
      if (prev !== undefined) {
        changes.push({ type: "session", key: prev.session_key });
        if (prev.ended_at === null && prev.kind !== "title") changes.push({ type: "workload" });
      }
    });
  }

  /// The session's turns a restart cut off (no runner kept their process): ended as aborted now, each with the state it
  /// said it ends in where that is not waiting (as `endTurn` ends one, a card closed meanwhile making it final), so none
  /// is left running for ever (`turns.ended_at` NULL: the session shown at work, never idle). How many it ended.
  endCutOff(session: string): number {
    return this.#with((changes) => {
      const now = this.now();
      const hadWork = this.#one("SELECT EXISTS (SELECT 1 FROM turns WHERE session_key = ?1 AND ended_at IS NULL AND kind != 'title') AS e", session)?.e !== 0;
      const n = this.#run(
        `UPDATE turns SET ended_at = ?2, outcome = 'aborted', detail = 'other: cut off by restart',
           declared = CASE WHEN declared = 'waiting' THEN NULL ELSE declared END,
           wait_seconds = CASE WHEN declared = 'waiting' THEN NULL ELSE wait_seconds END
         WHERE session_key = ?1 AND ended_at IS NULL`,
        session, now,
      );
      if (n === 0) return 0;
      this.#run(
        `UPDATE turns SET declared = 'final', wait_seconds = NULL
         WHERE session_key = ?1 AND ended_at = ?2 AND detail = 'other: cut off by restart'
           AND declared IN ('block', 'need_help', 'need_human', 'need_decision') AND about_n IS NOT NULL
           AND EXISTS (SELECT 1 FROM closed_cards c WHERE c.thread = turns.about_thread AND c.n = turns.about_n)`,
        session, now,
      );
      changes.push({ type: "session", key: session });
      if (hadWork) changes.push({ type: "workload" });
      return n;
    });
  }

  /// The session was stopped while it waited (or while paused at its account's concurrency cap): its latest turn, if it
  /// ended waiting or cap-paused, is recorded as stopped instead (aborted, no longer waiting). Whether it was.
  stopWait(session: string, refill = false): boolean {
    return this.#with((changes) => {
      const n = this.#run(
        `UPDATE turns SET outcome = 'aborted', declared = NULL, wait_seconds = NULL, detail = 'other: stopped while waiting'
         WHERE id = (SELECT id FROM turns WHERE session_key = ?1 ORDER BY started_at DESC, rowid DESC LIMIT 1) AND ended_at IS NOT NULL
           AND (declared = 'waiting' OR (outcome = 'failed' AND detail = 'other: session_cap') OR (?2 AND outcome = 'failed' AND detail LIKE 'rate_limit:%'))`,
        session, refill ? 1 : 0,
      );
      if (n > 0) changes.push({ type: "session", key: session });
      return n > 0;
    });
  }

  /// The session's latest turn ended waiting though it did not complete (as stations recorded it before they recorded
  /// only the waits they keep): nothing waits for it, so it is recorded as it ended, not waiting.
  forgetWait(session: string): void {
    this.#with((changes) => {
      const n = this.#run(
        `UPDATE turns SET declared = NULL, wait_seconds = NULL
         WHERE id = (SELECT id FROM turns WHERE session_key = ?1 ORDER BY started_at DESC LIMIT 1) AND declared = 'waiting' AND ended_at IS NOT NULL
           AND outcome <> 'completed'`,
        session,
      );
      if (n > 0) changes.push({ type: "session", key: session });
    });
  }

  /// The session's latest turn with its id (as `listTurns` lists them), by the index of its turns: none before it read.
  latestTurn(session: string): TurnRow | null {
    const turn = this.latestTurnWithProfile(session);
    return turn && { id: turn.id, summary: turn.summary };
  }

  /// A queued turn keeps the profile whose context it is waiting for. Never match an account by its display name.
  latestTurnWithProfile(session: string): (TurnRow & { profile: string | null }) | null {
    const r = this.#one("SELECT * FROM turns WHERE session_key = ? ORDER BY started_at DESC, rowid DESC LIMIT 1", session);
    return r ? { id: r.id, profile: r.profile ?? null, summary: toTurnSummary(r) } : null;
  }

  /// The session's latest turn.
  /// Of some sessions, those whose latest turn said it waits (`declared` 'waiting'), in one statement: looking each up
  /// separately blocks the station's thread while workspaces in use are read.
  lastTurn(session: string): TurnSummary | null {
    const r = this.#one("SELECT * FROM turns WHERE session_key = ? ORDER BY started_at DESC, rowid DESC LIMIT 1", session);
    return r ? toTurnSummary(r) : null;
  }

  /// The latest Slack stop for this session and bot in a thread, and the turn it was aimed at (null if none ran).
  slackStop(session: string, connect: string, channel: string, threadTs: string): { ts: string; turn: string | null } | null {
    const row = this.#one("SELECT event_ts, turn_id FROM slack_stops WHERE session = ? AND connect = ? AND channel = ? AND thread_ts = ?", session, connect, channel, threadTs);
    return row ? { ts: row.event_ts, turn: row.turn_id } : null;
  }

  /// Keep a stop's target before acknowledging Slack, so a retry cannot act on a different turn.
  rememberSlackStop(session: string, connect: string, channel: string, threadTs: string, ts: string, turn: string | null): void {
    this.#run(
      "INSERT INTO slack_stops (session, connect, channel, thread_ts, event_ts, turn_id) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (session, connect, channel, thread_ts) DO UPDATE SET event_ts = excluded.event_ts, turn_id = excluded.turn_id",
      session, connect, channel, threadTs, ts, turn,
    );
  }

  listTurns(session: string): TurnRow[] {
    return this.#all("SELECT * FROM turns WHERE session_key = ? ORDER BY started_at", session).map((r) => ({ id: r.id, summary: toTurnSummary(r) }));
  }

  /// The closest failed turn in a time window, without reading a session's older turns.
  failedTurnsNear(session: string, from: number, to: number, at: number): TurnRow[] {
    return this.#all(FAILED_TURN_NEAR, session, from, to, at).map((r) => ({ id: r.id, summary: toTurnSummary(r) }));
  }

  /// Latest turns for the named sessions: a missing session is omitted, even if an old turn remains for it.
  lastTurnsOf(keys: Iterable<string>): Map<string, TurnSummary | null> {
    const out = new Map<string, TurnSummary | null>();
    for (const key of new Set(keys)) {
      const r = this.#one(LAST_TURN_OF_SESSION, key);
      if (r !== undefined) out.set(key, r.started_at === null ? null : toTurnSummary(r));
    }
    return out;
  }

  /// The sessions waiting for a person now (the local status, api/status.ts): their latest turn ended since `since`
  /// asking for one (need_human, or what it was called before), nothing undelivered to them since, not archived; the
  /// latest first, at most `limit`.
  waitingForPeople(since: number, limit: number): { key: string; title: string | null; need: string | null; endedAt: number }[] {
    return this.#all(WAITING_FOR_PEOPLE, since, limit).map((r) => ({ key: r.key, title: r.title ?? null, need: r.need ?? null, endedAt: r.ended_at }));
  }

  /// Whether one session `key` is waiting for a person right now (O(1) PK seek matching `waitingForPeople`).
  waitingForPersonOf(key: string, since: number): { key: string; title: string | null; need: string | null; endedAt: number } | null {
    const r = this.#one(WAITING_FOR_PERSON_OF, key, since);
    return r === undefined ? null : { key: r.key, title: r.title ?? null, need: r.need ?? null, endedAt: r.ended_at };
  }

  /// A session's latest turn and whether anything is undelivered, including orphaned deliveries, without counting them.
  workOf(key: string): WorkOf | undefined {
    return workOfRow(this.#one(WORK_OF_SESSION, key));
  }

  /// For each of `keys` that is a session: its latest turn and undelivered messages as sessionStats says them (STATS_OF),
  /// for the station's own periodic work over the sessions at hand, not every session ever: a few index lookups each.
  statsOf(keys: Iterable<string>): Map<string, SessionBusy> {
    const out = new Map<string, SessionBusy>();
    for (const key of new Set(keys)) {
      const r = this.#one(STATS_OF, key);
      if (r !== undefined) out.set(key, { pending: r.pending, lastTurn: r.started_at === null ? null : toTurnSummary(r) });
    }
    return out;
  }

  /// Per session (or for one): turn count and how long its ended turns ran (added up from them here, what the readers
  /// have kept: read/store.ts `sessionStats`), the latest turn, undelivered messages and the first one it heard.
  sessionStats(key: string | null): Map<string, SessionStats> {
    const sql = `SELECT s.key,
         (SELECT COUNT(*) FROM turns t WHERE t.session_key = s.key) AS turns,
         (SELECT COALESCE(SUM(t.ended_at - t.started_at), 0) FROM turns t WHERE t.session_key = s.key AND t.ended_at > t.started_at) AS work_ms,
         ((SELECT COUNT(*) FROM deliveries d WHERE d.session = s.key AND d.delivered_at IS NULL) +
         (SELECT COUNT(*) FROM letter_deliveries d WHERE d.session = s.key AND d.delivered_at IS NULL)) AS pending,
         (SELECT substr(m.text, 1, 300) FROM session_first f JOIN merged m ON m.thread = f.thread AND m.n = f.n WHERE f.session = s.key) AS first_text,
         l.kind, l.outcome, l.declared, l.wait_seconds, l.wait_for, l.wait_watch, l.need, l.about_thread, l.about_n, l.about_ts, l.detail, l.started_at, l.ended_at
       FROM sessions s
       LEFT JOIN turns l ON l.id = (SELECT id FROM turns t2 WHERE t2.session_key = s.key ORDER BY t2.started_at DESC LIMIT 1)
       ${key !== null ? "WHERE s.key = ?" : ""}`;
    const rows = key !== null ? this.#all(sql, key) : this.#all(sql);
    return new Map(
      rows
        .map((r): [string, SessionStats] => [
          r.key,
          { turns: r.turns, workMs: r.work_ms, pending: r.pending, firstText: r.first_text, lastTurn: r.started_at === null ? null : toTurnSummary(r) },
        ])
        .sort(([a], [b]) => byBytes(a, b)),
    );
  }

  // ── profile checks and quotas ──

  profileStatus(): Map<string, ProfileStatus> {
    this.#flushProfileStatus();
    return new Map(
      this.#all("SELECT profile, check_json, quota_json FROM profile_status")
        .map((r): [string, ProfileStatus] => [r.profile, { check: parsed(r.check_json) ?? null, quota: parsed(r.quota_json) ?? null }])
        .sort(([a], [b]) => byBytes(a, b)),
    );
  }

  /// Keeps a profile's check (its `checkedAt` says when).
  setProfileCheck(profile: string, check: Json): void {
    this.#run(
      `INSERT INTO profile_status (profile, check_json, checked_at) VALUES (?, ?, ?)
       ON CONFLICT (profile) DO UPDATE SET check_json = excluded.check_json, checked_at = excluded.checked_at`,
      profile, JSON.stringify(check), checkedAt(check),
    );
  }

  /// Keeps a profile's quota (its `checkedAt` says when), and an allowance read as its hour's (profile-hours.ts): the
  /// last reading of each hour, those PACE_HOURS before it let go in the same write. Returns the written hour row, or
  /// null when only `profile_status` was updated.
  setProfileQuota(profile: string, quota: Json): QuotaHour | null {
    const row = profileQuotaHour(profile, quota);
    const status = () => this.#run(
      `INSERT INTO profile_status (profile, quota_json, quota_at) VALUES (?, ?, ?)
       ON CONFLICT (profile) DO UPDATE SET quota_json = excluded.quota_json, quota_at = excluded.quota_at`,
      profile, JSON.stringify(quota), checkedAt(quota),
    );
    if (row === null) {
      status();
      return null;
    }
    // One commit, not three: each autocommit is an fsync on the main thread.
    this.#tx(() => {
      status();
      this.#writeProfileQuotaHour(row);
    });
    return row;
  }

  /// Keeps a batch of profile checks and/or quotas in a single transaction, coalescing background refresh waves so a
  /// busy disk or WAL checkpoint does not amplify dozens of per-profile commits into multi-second main-thread stalls.
  setProfileStatuses(writes: readonly ProfileStatusWrite[]): void {
    if (writes.length === 0) return;
    const hoursFor = (w: ProfileStatusWrite): readonly QuotaHour[] => {
      if (w.quotaHours !== undefined) return w.quotaHours;
      if (w.quota === undefined) return [];
      const row = profileQuotaHour(w.profile, w.quota);
      return row === null ? [] : [row];
    };
    const writeOne = (w: ProfileStatusWrite) => {
      const hasCheck = w.check !== undefined;
      const hasQuota = w.quota !== undefined;
      if (hasCheck && hasQuota) {
        this.#run(
          `INSERT INTO profile_status (profile, check_json, checked_at, quota_json, quota_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (profile) DO UPDATE SET
             check_json = excluded.check_json, checked_at = excluded.checked_at,
             quota_json = excluded.quota_json, quota_at = excluded.quota_at`,
          w.profile, JSON.stringify(w.check), checkedAt(w.check), JSON.stringify(w.quota), checkedAt(w.quota),
        );
      } else if (hasCheck) {
        this.#run(
          `INSERT INTO profile_status (profile, check_json, checked_at) VALUES (?, ?, ?)
           ON CONFLICT (profile) DO UPDATE SET check_json = excluded.check_json, checked_at = excluded.checked_at`,
          w.profile, JSON.stringify(w.check), checkedAt(w.check),
        );
      } else if (hasQuota) {
        this.#run(
          `INSERT INTO profile_status (profile, quota_json, quota_at) VALUES (?, ?, ?)
           ON CONFLICT (profile) DO UPDATE SET quota_json = excluded.quota_json, quota_at = excluded.quota_at`,
          w.profile, JSON.stringify(w.quota), checkedAt(w.quota),
        );
      }
      for (const row of hoursFor(w)) this.#writeProfileQuotaHour(row);
    };
    if (writes.length === 1 && hoursFor(writes[0]!).length === 0) {
      writeOne(writes[0]!);
      return;
    }
    this.#tx(() => {
      for (const w of writes) writeOne(w);
    });
  }

  #writeProfileQuotaHour(row: QuotaHour): void {
    this.#run(
      `INSERT INTO profile_quota_hours (profile, hour, windows_json, at) VALUES (?, ?, ?, ?)
       ON CONFLICT (profile, hour) DO UPDATE SET windows_json = excluded.windows_json, at = excluded.at`,
      row.profile, row.hour, JSON.stringify(row.windows), row.at,
    );
    this.#run("DELETE FROM profile_quota_hours WHERE profile = ? AND hour < ?", row.profile, row.hour - PACE_HOURS);
  }

  /// What the profiles' allowances said and their calls spent in each of the PACE_HOURS hours up to `nowHour` (GET
  /// /profiles/pace): the allowances' each profile's range of profile_quota_hours' key (profile, hour) from `from` on,
  /// the calls' each workspace's range of usage_15m's key (scope, quarter, ...) from `from * 4` (the hour's first
  /// quarter) on, by usage_scope_totals (profile-hours.ts), so a read takes those hours' rows alone.
  profileHours(nowHour: number): { quotas: QuotaHour[]; spend: SpendHour[]; speed: SpeedQuarter[]; cacheHours: CacheBucket[]; cacheQuarters: CacheBucket[] } {
    this.#flushProfileStatus();
    const from = nowHour - PACE_HOURS;
    const quarters = (nowHour - SPEED_QUARTER_HOURS) * 4;
    // (one snapshot: a step the reader's builder commits meanwhile is seen whole or not at all)
    return inSnapshot(this.db, () => ({ quotas: this.profileQuotaHours(from), spend: this.profileSpendHours(from), speed: this.profileSpeedQuarters(quarters),
      cacheHours: this.profileCacheHours(from), cacheQuarters: this.profileCacheQuarters(quarters) }));
  }

  /// The cache statistic from the hour `fromHour` on, by hour, profile, runtime, model and speed (CACHE_HOURS_READ, the
  /// sessions noted made in memory: profile-hours.ts readCacheBuckets).
  profileCacheHours(fromHour: number): CacheBucket[] {
    return readCacheBuckets(this.db, true, fromHour * 4);
  }

  /// The cache statistic from the quarter `fromQuarter` on, by quarter (CACHE_QUARTERS_READ).
  profileCacheQuarters(fromQuarter: number): CacheBucket[] {
    return readCacheBuckets(this.db, false, fromQuarter);
  }

  /// Every profile's allowances' hours from `fromHour` on, by profile and hour.
  profileQuotaHours(fromHour: number): QuotaHour[] {
    this.#flushProfileStatus();
    return sortQuotaHoursIfNeeded(this.#all(QUOTA_HOURS_READ, fromHour).map(quotaHourOf));
  }

  /// One profile's allowances' hours from `fromHour` on, by hour: what an allowance of it kept changed alone.
  profileQuotaHoursFor(profile: string, fromHour: number): QuotaHour[] {
    this.#flushProfileStatus();
    return this.#all(QUOTA_HOURS_FOR_PROFILE_READ, profile, fromHour).map(quotaHourOf);
  }

  /// The calls' spending from the hour `fromHour` on, by profile and hour (SPEND_HOURS_READ).
  profileSpendHours(fromHour: number): SpendHour[] {
    return this.#all(SPEND_HOURS_READ, fromHour * 4).map(spendHourOf);
  }

  /// The calls' times from the quarter `fromQuarter` on, by quarter, profile and model (SPEED_QUARTERS_READ).
  profileSpeedQuarters(fromQuarter: number): SpeedQuarter[] {
    return this.#all(SPEED_QUARTERS_READ, fromQuarter).map(speedQuarterOf);
  }

  /// A profile deleted: its hours go with it.
  forgetProfileHours(profile: string): void {
    this.#run("DELETE FROM profile_quota_hours WHERE profile = ?", profile);
  }

  // ── runtime process groups ──

  recordProcess(pgid: number, startedAt: number, runtime: string, label: string): void {
    this.#with((changes) => {
      this.#run("INSERT OR REPLACE INTO processes (pgid, started_at, runtime, label) VALUES (?, ?, ?, ?)", pgid, startedAt, runtime, label);
      changes.push({ type: "processes" });
    });
  }

  forgetProcess(pgid: number): void {
    this.#with((changes) => {
      if (this.#run("DELETE FROM processes WHERE pgid = ?", pgid) > 0) changes.push({ type: "processes" });
    });
  }

  // ── background jobs ──

  /// A task another station's chat runs here began running (`session` its session's key, `remote:…`), at `at`; those
  /// older than REMOTE_RUNS_MS go.
  noteRemoteRun(job: string, session: string, at: number): void {
    this.#tx(() => {
      this.#run("INSERT OR IGNORE INTO remote_runs (job, at, session) VALUES (?, ?, ?)", job, at, session);
      // Until every legacy row is indexed, retain the old cleanup so an older station sees the same table. Once the
      // backfill is complete, the time lookup avoids inspecting any unexpired task.
      const indexed = this.#one("SELECT done FROM remote_run_progress WHERE id = 1").done === 1;
      this.#run(indexed ? DELETE_EXPIRED_REMOTE_RUNS : "DELETE FROM remote_runs WHERE at < ?", at - REMOTE_RUNS_MS);
    });
  }

  insertJob(job: JobRow): void {
    this.#with((changes) => {
      const ranAt = job.state === "running" && job.queued !== true && job.pgid !== null ? job.startedAt : null;
      this.#run(
        "INSERT INTO jobs (id, session_key, name, command, cwd, port, token, state, pgid, exit_code, started_at, ended_at, restarts, log, watch, queued, screen, size, small, ran_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        job.id, job.sessionKey, job.name, job.command, job.cwd, job.port, job.token, job.state, job.pgid, job.exitCode, job.startedAt,
        job.endedAt, job.restarts, job.log, flag(job.watch), flag(job.queued === true), flag(job.screen === true),
        job.sandbox !== undefined ? JSON.stringify(job.sandbox) : null, flag(job.small === true), ranAt,
      );
      changes.push({ type: "session", key: job.sessionKey });
      changes.push({ type: "job", id: job.id });
      if (job.state === "running") changes.push({ type: "workload" });
    });
  }

  /// A job started (again): running, in this process group. One that waited in the queue (`queued`) starts now: what it
  /// says of when it started was when it was queued. `ran_at` tracks the current run's physical spawn timestamp.
  jobStarted(id: string, pgid: number, restarted: boolean): void {
    this.#with((changes) => {
      this.#run("UPDATE jobs SET state = 'running', pgid = ?1, exit_code = NULL, ended_at = NULL, restarts = restarts + ?2, started_at = CASE WHEN ?2 = 0 AND COALESCE(queued, 0) <> 0 THEN ?4 ELSE started_at END, ran_at = CASE WHEN ?2 = 0 THEN COALESCE(ran_at, ?4) ELSE ?4 END, queued = 0 WHERE id = ?3", pgid, flag(restarted), id, this.now());
      const r = this.#one("SELECT session_key FROM jobs WHERE id = ?", id);
      if (r !== undefined) {
        changes.push({ type: "session", key: r.session_key });
        changes.push({ type: "job", id });
        changes.push({ type: "workload" });
      }
    });
  }

  /// A job ended: `state` exited, stopped or failed.
  jobEnded(id: string, state: string, exitCode: number | null): void {
    this.#with((changes) => {
      const prev = this.#one("SELECT session_key, state FROM jobs WHERE id = ?", id);
      this.#run("UPDATE jobs SET state = ?1, exit_code = ?2, ended_at = ?3, pgid = NULL, queued = 0 WHERE id = ?4", state, exitCode, this.now(), id);
      if (prev !== undefined) {
        changes.push({ type: "session", key: prev.session_key });
        changes.push({ type: "job", id });
        if (prev.state === "running") changes.push({ type: "workload" });
      }
    });
  }

  #jobUpdate(id: string, sql: string, ...args: Arg[]): void {
    this.#with((changes) => {
      this.#run(sql, ...args);
      this.#jobChanged(id, changes);
    });
  }

  /// Its session and the job, when the job is there.
  #jobChanged(id: string, changes: Changes): void {
    const r = this.#one("SELECT session_key FROM jobs WHERE id = ?", id);
    if (r !== undefined) {
      changes.push({ type: "session", key: r.session_key });
      changes.push({ type: "job", id });
    }
  }

  getJob(id: string): JobRow | null {
    const r = this.#one("SELECT * FROM jobs WHERE id = ?", id);
    return r ? toJob(r) : null;
  }

  /// Lightweight batch lookup of job state and end time by id (the readers' `internalJobsEnds` reads the same off the
  /// station's thread for upkeep collect and remote expire: read/pool.ts `jobsEnds`).
  jobsEnds(ids: readonly string[], withNotices = false): Record<string, JobEnd> {
    if (ids.length === 0) return {};
    if (!this.#jobEndsReady) this.#jobEndsReady = jobEndsReady(this.db);
    return readJobsEnds(this.db, ids, this.#jobEndsReady, withNotices);
  }

  jobByToken(token: string): JobRow | null {
    const r = this.#one("SELECT * FROM jobs WHERE token = ?", token);
    return r ? toJob(r) : null;
  }

  /// The jobs running, and the services stopped on their own that hold their port (an exited one with a port), the
  /// latest first: what a session has up.
  jobsUp(): JobRow[] {
    return this.#all(JOBS_UP).map(toJob);
  }

  /// What sessions `keys` have up (as `jobsUp` gives them, the latest first), each session's by its index: what one
  /// chat's hold reads, never every job up on the station.
  jobsUpOf(keys: readonly string[]): JobRow[] {
    return keys.flatMap((k) => this.upJobIds(k).flatMap((id) => this.getJob(id) ?? [])).sort((a, b) => b.startedAt - a.startedAt);
  }

  /// The chats here in sight that run on profile `pid` (not archived, not handed away), at most `most`: whether a login
  /// another station lends this one is in use here (move/station.ts `move.uses`). By the index of those in sight.
  liveSessionsOn(pid: string, most: number): string[] {
    return (this.#all(LIVE_ON_PROFILE, pid, most) as { key: string }[]).map((r) => r.key);
  }

  /// One live, non-handed-over witness session key for each profile in `pids` that is currently in use here, via
  /// `sessions_live_profile` covering-index seeks (move/station.ts `#usesMayEnd` and `move.uses`).
  liveWitnessesOnProfiles(pids: readonly string[]): Map<string, string> {
    const out = new Map<string, string>();
    if (pids.length === 0) return out;
    const unique = [...new Set(pids)];
    for (const r of this.#all(LIVE_WITNESSES_ON_PROFILES, JSON.stringify(unique)) as { profile: string; key: string | null }[]) {
      if (typeof r.key === "string" && r.key !== "") out.set(r.profile, r.key);
    }
    return out;
  }

  /// Profile id of `key` when it is currently live (unarchived and not handed away), or null otherwise (O(1) PK seek).
  liveProfileOf(key: string): string | null {
    const r = this.#one(LIVE_PROFILE_OF_SESSION, key) as { profile: string | null } | undefined;
    return typeof r?.profile === "string" && r.profile !== "" ? r.profile : null;
  }

  /// Of each of sessions `keys` that has had a job, its last job made (by the index) and where that stands (its end, or
  /// its state): what a room's size is kept against (move/sizes.ts), as a job's build writes in it. One statement
  /// whatever the keys.
  jobsMarkOf(keys: readonly string[]): Map<string, string> {
    const out = new Map<string, string>();
    if (keys.length === 0) return out;
    for (const x of this.#all(LAST_JOBS_OF, JSON.stringify(keys)) as { k: string; r: number; e: number | null; state: string }[]) out.set(x.k, `${x.r}/${x.e ?? x.state}`);
    return out;
  }

  /// The service holding a port, including one waiting to restart.
  jobAtPort(port: number): Pick<JobRow, "id" | "name" | "port"> | null {
    const r = this.#one(JOB_AT_PORT, port);
    return r ? { id: r.id, name: r.name, port: r.port } : null;
  }

  /// A session's jobs (all sessions' with null), newest first, bounded by `limit` (default 100) and `offset`.
  /// A session's by its index: asked as one statement for both (`?1 IS NULL OR session_key = ?1`), each read every job
  /// the station ever ran (5 s on a station with its pages put out, 2026-10-25).
  listJobs(session: string | null, limit = SESSION_JOBS_DEFAULT_LIMIT, offset = 0): JobRow[] {
    const boundLimit = Number.isFinite(limit) ? Math.min(Math.max(Math.trunc(limit), 0), SESSION_JOBS_MAX_LIMIT) : SESSION_JOBS_DEFAULT_LIMIT;
    const boundOffset = Number.isFinite(offset) ? Math.max(Math.trunc(offset), 0) : 0;
    if (boundLimit === 0) return [];
    if (session === null) return this.#all(ALL_JOBS_PAGE, boundLimit, boundOffset).map(toJob);
    return (boundOffset === 0 ? this.#all(SESSION_JOBS, session, boundLimit) : this.#all(SESSION_JOBS_PAGE, session, boundLimit, boundOffset)).map(toJob);
  }

  /// The jobs running now, as listJobs gives them, by the index on their state.
  jobsRunning(): JobRow[] {
    return this.#all(JOBS_RUNNING).map(toJob);
  }

  /// The remote queue's running jobs, in the same order, without unrelated running jobs.
  remoteQueueJobs(): Pick<JobRow, "id" | "sessionKey" | "startedAt" | "queued" | "screen" | "small">[] {
    return this.#active(REMOTE_QUEUE_JOBS, REMOTE_QUEUE_BEFORE_UPGRADE).map((r) => ({
      id: r.id, sessionKey: r.session_key, startedAt: r.started_at,
      ...(r.queued === 1 ? { queued: true } : {}), ...(r.screen === 1 ? { screen: true } : {}),
      ...(r.small === 1 ? { small: true } : {}),
    }));
  }

  /// The running commands and watches that can keep the machine awake, without unrelated services on ports.
  awakeJobs(): { sessionKey: string; startedAt: number }[] {
    return this.#active(AWAKE_JOBS, AWAKE_JOBS_BEFORE_UPGRADE).map((r) => ({ sessionKey: r.session_key, startedAt: r.started_at }));
  }

  /// Whether this session has at least `limit` jobs running. The lookup reads at most that many active jobs.
  runningJobsAtLeast(session: string, limit: number): boolean {
    return limit <= 0 || this.#active(RUNNING_LIMIT, RUNNING_LIMIT_BEFORE_UPGRADE, session, limit - 1).length !== 0;
  }

  /// Of these sessions, those with at least one running job. Once prepared, the lookup does not read their history.
  runningJobSessions(sessions: string[]): Set<string> {
    if (sessions.length === 0) return new Set();
    return new Set(this.#active(RUNNING_JOB_SESSIONS, RUNNING_JOB_SESSIONS_BEFORE_UPGRADE, JSON.stringify(sessions)).map((r) => r.session as string));
  }

  /// Running jobs stopped with a wait, newest first; completed jobs and other sessions are not read.
  runningWaitJobIds(session: string): string[] {
    return this.#active(RUNNING_WAIT_JOBS, RUNNING_WAIT_JOBS_BEFORE_UPGRADE, session).map((r) => r.id);
  }

  /// Its running jobs and services waiting to restart: what must stop when it is archived.
  upJobIds(session: string, old = false): string[] {
    const sql = !old && sessionUpJobsReady(this.db, session) ? SESSION_UP_JOBS : UP_JOBS_OF_SESSION;
    return this.#active(sql, UP_JOBS_BEFORE_UPGRADE, session).map((r) => r.id);
  }

  /// Null means this old session's jobs have not been prepared yet.
  sessionHasUpJob(session: string): boolean | null {
    return sessionUpJobsReady(this.db, session) ? this.#one(SESSION_UP_JOB, session) !== undefined : null;
  }

  /// How many jobs are running now: other stations' tasks here (`remote_…`, jobs/remote.ts; not those still in the
  /// queue), web services (a port) and the other jobs, for what other stations are told of this one's load (jobs/load.ts).
  runningJobs(): { remote: number; jobs: number; services: number } {
    const r = this.#one(
      "SELECT COALESCE(SUM(substr(id, 1, 7) = 'remote_'), 0) AS remote, COALESCE(SUM(substr(id, 1, 7) <> 'remote_' AND port IS NOT NULL), 0) AS services, COUNT(*) AS n FROM jobs WHERE state = 'running' AND COALESCE(queued, 0) = 0",
    );
    const remote = Number(r?.remote ?? 0);
    const services = Number(r?.services ?? 0);
    return { remote, services, jobs: Number(r?.n ?? 0) - remote - services };
  }

  /// What a job said (`stillfail-job notify`), kept for the pages: a job's latest words are how people see what it is up to.
  addJobNotice(id: string, text: string): void {
    this.#with((changes) => {
      this.#run("INSERT INTO job_notices (job_id, at, text) VALUES (?, ?, ?)", id, this.now(), text);
      // A job keeps its latest words only.
      this.#run(
        "DELETE FROM job_notices WHERE job_id = ?1 AND rowid NOT IN (SELECT rowid FROM job_notices WHERE job_id = ?1 ORDER BY at DESC, rowid DESC LIMIT ?2)",
        id, JOB_NOTICES,
      );
      this.#jobChanged(id, changes);
    });
  }

  /// A session's jobs that are over (stopped, failed, or ended by themselves; a service waiting to start again is not)
  /// taken off its record, with what they said: their ids and logs.
  clearEndedJobs(session: string): [string, string][] {
    return this.#with((changes) => {
      const gone = this.#tx(() => {
        const gone: [string, string][] = this.#all(
          "SELECT id, log FROM jobs WHERE session_key = ? AND (state IN ('stopped', 'failed') OR (state = 'exited' AND port IS NULL))",
          session,
        ).map((r) => [r.id, r.log]);
        for (const [id] of gone) {
          this.#run("DELETE FROM job_notices WHERE job_id = ?", id);
          this.#run("DELETE FROM jobs WHERE id = ?", id);
        }
        return gone;
      });
      if (gone.length > 0) {
        changes.push({ type: "session", key: session });
        for (const [id] of gone) changes.push({ type: "jobRemoved", id, session });
        changes.push({ type: "workload" });
      }
      return gone;
    });
  }

  /// Bounded background TTL pruning of ended ordinary jobs older than `ttlMs` (default 30 days).
  pruneExpiredJobs(nowMs = this.now(), options?: { ttlMs?: number; limit?: number }): number {
    return pruneExpiredJobs(this.db, nowMs, options);
  }

  /// A job's notices, newest first (at most `limit`).
  jobNotices(id: string, limit: number): JobNotice[] {
    return this.#all("SELECT at, text FROM job_notices WHERE job_id = ? ORDER BY at DESC, rowid DESC LIMIT ?", id, limit).map((r) => ({ at: r.at, text: r.text }));
  }

  listProcesses(): ProcessRow[] {
    return this.#all("SELECT * FROM processes").map((r) => ({ pgid: r.pgid, startedAt: r.started_at, runtime: r.runtime, label: r.label }));
  }

  /// The process group with this id, if recorded by this or an earlier station.
  processByGroup(pgid: number): ProcessRow | null {
    const r = this.#one(PROCESS_BY_GROUP, pgid);
    return r ? { pgid: r.pgid, startedAt: r.started_at, runtime: r.runtime, label: r.label } : null;
  }

  // ── widget states ──

  /// Keeps what a widget in one of the session's messages holds (`state`, JSON) and what of it is for the agent
  /// (`model`). A model other than the one last told is told again.
  putWidgetState(session: string, path: string, state: string, model: string | null): void {
    this.#run(
      `INSERT INTO widget_states (session, path, state, model, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (session, path) DO UPDATE SET state = excluded.state, model = excluded.model, updated_at = excluded.updated_at,
         told_at = CASE WHEN widget_states.model IS excluded.model THEN widget_states.told_at END`,
      session, path, state, model, this.now(),
    );
  }

  widgetState(session: string, path: string): string | null {
    return this.#one("SELECT state FROM widget_states WHERE session = ? AND path = ?", session, path)?.state ?? null;
  }

  /// The session's widget models it has not been told, with where each widget was posted (the latest of its threads'
  /// messages that carry the file).
  untoldWidgetModels(session: string): WidgetModel[] {
    // Membership, readiness and the selected messages must agree while another station writes.
    this.db.exec("SAVEPOINT widget_source_read");
    try {
      const untold = this.#all("SELECT path, model FROM widget_states WHERE session = ? AND model IS NOT NULL AND told_at IS NULL ORDER BY updated_at, rowid", session);
      if (untold.length === 0) return [];
      checkWidgetSources(this.db);
      const missing = this.#all(WIDGET_SOURCE_MISSING, session).map((row) => row.thread as number);
      if (missing.length !== 0) throw new WidgetSourcesUnavailable(missing);
      const unusual = this.#one(WIDGET_SOURCE_UNUSUAL, session) !== undefined;
      return untold.map(({ path, model }) => {
        const found = this.#one(
          unusual ? WIDGET_SOURCE_ORIGINAL : WIDGET_SOURCE,
          session, path,
        );
        const base: string = path.split(/[/\\]/).pop() ?? path;
        if (found === undefined) return { path, name: base, thread: null, model };
        const name = typeof found.name === "string" && found.name !== "" ? found.name : base;
        return { path, name, thread: [found.channel, found.thread_ts], model };
      });
    } finally { this.db.exec("RELEASE widget_source_read"); }
  }

  /// The agent was told these (path, model): each is marked told unless its model changed since.
  markWidgetModelsTold(session: string, told: [string, string][]): void {
    const now = this.now();
    for (const [path, model] of told) {
      this.#run("UPDATE widget_states SET told_at = ? WHERE session = ? AND path = ? AND model = ?", now, session, path, model);
    }
  }

  // ── usage (store/usage.rs) ──

  usageCounter(): { since: number; through: number } {
    return this.#one("SELECT since, through FROM usage_counter WHERE id = 1") as { since: number; through: number };
  }

  advanceUsageCounter(through: number): void {
    this.#run("UPDATE usage_counter SET through = MAX(through, ?) WHERE id = 1", through);
  }

  usageCounterFile(path: string): usage.CounterFile | null {
    return usage.usageCounterFile(this.db, path);
  }

  beginUsageCounterFile(path: string, file: usage.UsageFile, counter: usage.CounterFile, reset = false): usage.CounterFile {
    return this.#tx(() => usage.beginUsageCounterFile(this.db, path, file, counter, reset));
  }

  /// Every transcript read for usage so far, by path.
  usageFiles(): Map<string, usage.UsageFile> {
    return usage.usageFiles(this.db);
  }

  usageFile(path: string): usage.UsageFile | undefined {
    return usage.usageFile(this.db, path);
  }

  /// Records a transcript's calls read up to `file.offset`, each with what it was for; a call recorded before keeps its
  /// row (its output grown, when the transcript wrote it again whole). How many were new.
  /// In a transaction of its own, or in the one under way (`recordUsageAll`'s).
  recordUsage(path: string, file: usage.UsageFile, runtime: string, calls: [usage.UsageCall, usage.UsageFor][], options?: usage.UsageWriteOptions): number {
    if (this.db.isTransaction) return usage.recordUsage(this.db, path, file, runtime, calls, options);
    return this.#tx(() => usage.recordUsage(this.db, path, file, runtime, calls, options));
  }

  /// `recordUsage` of each, in one transaction: what a read of the usage counter found in its transcripts, written at
  /// once (the pages their derived tables share written once, not once a call). How many calls each recorded.
  recordUsageAll(writes: readonly UsageWrite[]): number[] {
    if (writes.length === 0) return [];
    return this.#tx(() => writes.map((w) => this.recordUsage(w.path, w.file, w.runtime, w.calls, w.options)));
  }

  /// A session's last `limit` main-thread calls, oldest first: the context each sent, on what (store/usage.ts).
  lastContexts(session: string, limit: number): usage.ContextCall[] {
    return usage.lastContexts(this.db, session, limit);
  }

  recentlyCompacted(session: string): boolean {
    return hasCompactUsage(this.db) && compactRecentlyCompacted(this.db, session);
  }

  savedCompactContext(session: string) {
    return hasCompactUsage(this.db) ? savedCompactContext(this.db, session) : null;
  }

  /// Where each model's context was compacted on this station since `since` (store/usage.ts).
  compactionPoints(since: number): Map<string, number> {
    return usage.compactionPoints(this.db, since);
  }

  /// Whether the old main-thread calls have all been indexed.
  compactionsReady(): boolean {
    return usageCompactionsReady(this.db);
  }

  /// Tell followers about new calls or completed statistics. The latter do not change a session's saved usage.
  usageChanged(sessions: string[], from?: number, statisticsOnly = false): void {
    this.#send([{ type: "usage", sessions, ...(from !== undefined ? { from } : {}), ...(statisticsOnly ? { statisticsOnly: true } : {}) }]);
  }

  /// Lightweight SQLite change-counter signature for 304 pre-check (detects in-process and external writers).
  usageDbSig(): string | null {
    try {
      const tc = this.db.prepare("SELECT total_changes() AS c").get() as { c?: unknown } | undefined;
      const dv = this.db.prepare("PRAGMA data_version").get() as { data_version?: unknown } | undefined;
      if (tc?.c === undefined || dv?.data_version === undefined) return null;
      return `${tc.c}:${dv.data_version}`;
    } catch {
      return null;
    }
  }

  /// Sessions whose transcripts may have grown since `since`: a turn running, or ended since then.
  usageActiveSessions(since: number): string[] {
    return usage.usageActiveSessions(this.db, since);
  }

  /// The turns of a session calls made from `from` until `until` (ms) were made in, oldest first, each with whom it
  /// worked for (store/usage.ts says how).
  usageTurns(session: string, from: number, until: number): usage.UsageTurn[] {
    return usage.usageTurns(this.db, session, from, until);
  }

  /// The calls from `from` until `to` (ms), added up by day in the asker's time zone and by thread, person, profile and
  /// model.
  usageGroups(from: number, to: number, utcOffsetMin: number): usage.UsageGroup[] {
    return usage.usageGroups(this.db, from, to, utcOffsetMin);
  }

  /// A session's calls, added up by model.
  usageOfSession(session: string): usage.UsageGroup[] {
    return usage.usageOfSession(this.db, session);
  }

  /// A session's calls added up by whom they worked for and model (`session_usage`).
  usageOfSessionByPerson(session: string): usage.UsageGroup[] {
    return usage.usageOfSessionByPerson(this.db, session);
  }

  /// The threads usage names, each with the first thing a person said in it (for its title; none where its archive
  /// cannot be read). Those gone are left out.
  usageThreads(ids: number[]): [ThreadRow, string | null][] {
    const out: [ThreadRow, string | null][] = [];
    for (const id of ids) {
      const thread = this.getThread(id);
      if (thread === null) continue;
      let first: string | null = null;
      if (thread.title === null && thread.autoTitle === null) {
        try {
          first = this.firstText(id);
        } catch {
          // `.ok().flatten()`: an archive that does not read gives none.
        }
      }
      out.push([thread, first]);
    }
    return out;
  }

  /// When the earliest call recorded was made.
  usageSince(): number | null {
    return usage.usageSince(this.db);
  }

  // ── Inner ──

  #unreadCount(viewer: string, thread: number, read: number): number {
    const t = this.getThread(thread);
    const slack = t ? t.surface !== STILLFAIL_SURFACE : true;
    const selves = [viewer];
    if (slack) selves.push(...this.slackIdentities(viewer));
    return this.#one(this.#legacySaid ? LEGACY_UNREAD : UNREAD_COUNT, thread, read, JSON.stringify(selves)).c;
  }

  /// Everyone who wrote in a thread, as creator references (a Slack user through a connect in it), earliest first.
  #threadPeople(thread: number, surface: string): string[] {
    const connect: string | null = this.#one("SELECT MIN(connect) AS c FROM thread_sessions WHERE thread = ?", thread).c;
    const authors: string[] = this.#all("SELECT author FROM thread_people WHERE thread = ? ORDER BY first_n", thread).map((r) => r.author);
    if (surface === STILLFAIL_SURFACE) return authors;
    return connect === null ? [] : authors.map((a) => `slack:${connect}:${a}`);
  }

  /// Whether a file at `path` is attached to an entry or a letter of thread `thread`: what one of another workspace a
  /// share gives that chat may fetch of it (sessions/peer-files.ts).
  threadHasAttachment(thread: number, path: string): boolean {
    // (its `path` field exactly: never a name or another field that reads the same)
    const field = `"path":${JSON.stringify(path)}`;
    return this.#one(
      "SELECT 1 AS x FROM entries WHERE thread = ?1 AND instr(attachments, ?2) > 0 UNION ALL SELECT 1 FROM letters WHERE thread = ?1 AND instr(attachments, ?2) > 0 LIMIT 1",
      thread, field,
    ) !== undefined;
  }

  /// The first thing a person said in it (up to 300 characters).
  firstText(thread: number): string | null {
    return this.#one("SELECT substr(m.text, 1, 300) AS t FROM thread_state s JOIN merged m ON m.thread = s.thread AND m.n = s.person_n WHERE s.thread = ?", thread)?.t ?? null;
  }

  #messageAt(thread: number, ts: string): MessageRow | null {
    const r = this.#one("SELECT * FROM merged WHERE thread = ? AND ts = ?", thread, ts);
    return r ? toMessage(r) : null;
  }

  /// Appends an entry as the thread's next.
  #append(entry: EntryRow, changes: Changes, before?: () => void, tryWrite = before !== undefined, committed?: () => void, inserted?: (n: number) => void): EntryRow {
    if (entry.kind === "message" && entry.authorKind === "agent" && entry.agentIdentity === undefined) {
      const r = this.#one("SELECT s.model, s.effort, CASE WHEN r.session_key IS NULL THEN s.runtime ELSE COALESCE(r.runtime, s.original_runtime, s.runtime) END AS runtime FROM sessions s LEFT JOIN runtime_sessions r ON r.session_key = s.key AND r.id = s.runtime_session_id WHERE s.key = ?", entry.author);
      entry.agentIdentity = r ? { model: r.model, effort: r.effort, runtime: r.runtime } : undefined;
    }
    this.#tx(() => {
      before?.();
      const n: number | null = this.#one("SELECT MAX(n) AS n FROM entries WHERE thread = ?", entry.thread).n;
      entry.n = (n ?? this.#lastKnown(entry.thread)) + 1;
      this.#insertEntry(entry);
      inserted?.(entry.n);
    }, tryWrite);
    committed?.();
    // As a read of it gives it: what is told of it is made from this (api/events.ts), not read back.
    changes.push({ type: "thread", id: entry.thread, entries: [stored(entry)] });
    this.#bringBack(entry, changes);
    return entry;
  }

  /// Mark that `password_requests` has been created on `this.db` so `#setArchived` revokes in the same tx without probing `sqlite_master`.
  notePasswordRequestsTable(): void {
    this.#hasPasswordRequests = true;
  }

  #setArchived(key: string, archived: boolean, by: string, changes: Changes): void {
    const now = this.now();
    const leaders = new Set<string>();
    const settledSessions = new Set<string>();
    const settledThreads = new Set<number>();
    let targets: string[] = [key];
    this.#tx(() => {
      const rows = archived
        ? (this.#all(ARCHIVE_SESSION_SQL, now, by, key) as { key: string; conv: string | null; leaders: string | null }[])
        : (this.#all(UNARCHIVE_SESSION_SQL, by === MANUAL ? now : null, key) as { key: string; conv: string | null; leaders: string | null }[]);
      targets = rows.length > 0 ? rows.map((r) => r.key) : [key];
      const anchor = rows.find((r) => typeof r.conv === "string" && r.conv !== "")?.conv ?? key;
      for (const row of rows) {
        for (const parent of JSON.parse(String(row.leaders ?? "[]")) as string[]) leaders.add(parent);
      }
      this.#run("UPDATE threads SET hidden_at = ?, hidden_by = ? WHERE home = ?", archived ? now : null, archived ? by : null, anchor);
      if (archived && this.#hasPasswordRequests) {
        const nowSec = Math.floor(now / 1000);
        for (const sk of targets) {
          this.#run(
            "UPDATE password_requests SET status = 'withdrawn', body = json_set(body, '$.status', 'withdrawn', '$.decidedAt', ?, '$.archivePendingNotify', 1) WHERE session = ? AND status = 'pending'",
            nowSec,
            sk,
          );
          this.#run(
            "UPDATE password_requests SET body = json_set(body, '$.revokedAt', ?) WHERE session = ? AND status = 'granted' AND json_extract(body, '$.revokedAt') IS NULL",
            nowSec,
            sk,
          );
        }
      }
      if (!archived && by === MANUAL) {
        const birthIds = new Set<number>();
        for (const m of targets) for (const tid of birthThreadsOf(this.db, m)) birthIds.add(tid);
        for (const tid of birthIds) {
          const touched = settleConversationInTx(this.db, tid, now, null);
          for (const s of touched.sessions) settledSessions.add(s);
          for (const id of touched.threads) settledThreads.add(id);
        }
      }
    });
    const touchedThreads = new Set<number>(settledThreads);
    const touchedSessions = new Set<string>(targets);
    for (const s of settledSessions) touchedSessions.add(s);
    for (const m of targets) {
      for (const t of this.sessionThreads(m)) touchedThreads.add(t.thread.id);
    }
    for (const id of touchedThreads) changes.push({ type: "thread", id, entries: [] });
    for (const s of touchedSessions) changes.push({ type: "session", key: s });
    for (const parent of leaders) changes.push({ type: "session", key: parent });
  }

  #setThreadHidden(thread: number, hidden: boolean, by: string, changes: Changes): void {
    const now = this.now();
    if (hidden) {
      this.#run("UPDATE threads SET hidden_at = ?, hidden_by = ? WHERE id = ?", now, by, thread);
    } else {
      const shown = by === MANUAL ? now : null;
      this.#run("UPDATE threads SET hidden_at = NULL, hidden_by = NULL, shown_at = COALESCE(?, shown_at) WHERE id = ?", shown, thread);
    }
    changes.push({ type: "thread", id: thread, entries: [] });
  }

  /// Out of every list: archived itself, or none of its sessions shown.
  #outOfLists(thread: number): boolean {
    const r = this.#one("SELECT hidden_at FROM threads WHERE id = ?", thread);
    if (r === undefined) return false;
    if (r.hidden_at !== null) return true;
    const shown =
      this.#one("SELECT 1 FROM thread_sessions ts JOIN sessions s ON s.key = ts.session WHERE ts.thread = ? AND s.archived_at IS NULL LIMIT 1", thread) !== undefined;
    return !shown;
  }

  /// Something new said in a thread brings what it is about back into lists: the chat, if the station archived it
  /// alone, and the sessions the station archived that hear it (every session of the thread) or said it. What was
  /// archived by hand stays archived: it takes no messages. Where an agent archived by hand shares the thread with ones
  /// the station archived, those still come back.
  #bringBack(entry: EntryRow, changes: Changes): void {
    if (entry.kind !== "message" || entry.authorKind === STATION_AUTHOR) return;
    const thread = this.getThread(entry.thread);
    if (thread === null || thread.hiddenBy === MANUAL) return;
    const archived: string[] = this.#all(
      "SELECT key FROM sessions WHERE archived_at IS NOT NULL AND archived_by IS NOT ?1 AND (key IN (SELECT session FROM thread_sessions WHERE thread = ?2) OR key = ?3)",
      MANUAL,
      entry.thread,
      entry.authorKind === "agent" ? entry.author : null,
    ).map((r) => r.key);
    for (const key of archived) this.#setArchived(key, false, AUTO, changes);
    if (thread.hiddenAt !== null && thread.home === null && (archived.length > 0 || !this.manuallyArchived(thread.id))) this.#setThreadHidden(thread.id, false, AUTO, changes);
  }

  /// The last entry number known of a thread with no entries: 0 for a new one. One whose archive file was lost is
  /// counted on from what was read and delivered of it, so that what clients keep of it is not numbered again.
  #lastKnown(thread: number): number {
    const r = this.#one(LAST_KNOWN, thread);
    return r.n ?? 0;
  }

  // ── the database's version ──
  //
  // Version 12 is the Rust station's, which this one kept so either could open the other's data. Those stations wrote
  // an archived chat's entries out to `archive/threads/<id>.jsonl.zst` and took them out of the database
  // (`threads.archived_at`). Going to 13, every such file is brought back in at once (one lost with the disk it was on:
  // a chat with no entries, numbered on from what was read and delivered of it, `#lastKnown`), and what only the Rust
  // station used goes. A station from before 13 refuses the database then (Store.open).

  #upgradeFrom12(): void {
    const lost: number[] = [];
    let brought = 0;
    for (const r of this.#all("SELECT id FROM threads WHERE archived_at IS NOT NULL ORDER BY id")) {
      const thread = r.id as number;
      const file = threadFile(this.#archiveDir, thread);
      const entries = readArchive(file);
      if (entries.length === 0) lost.push(thread);
      brought++;
      let oldCards = false;
      let lastPerson: number | null = null;
      for (const e of entries) {
        if (e.kind === "message" && e.authorKind === "agent") {
          const card = e.card ?? (Array.isArray(e.options) ? { type: "options", options: e.options } : null);
          if (card?.type === "options" && Array.isArray(card.options)) oldCards = true;
        }
        if (e.kind === "message" && e.authorKind === "person") lastPerson = Math.max(lastPerson ?? e.n, e.n);
      }
      this.#tx(() => {
        // Restoring old messages is required for the chat, but it must not rebuild historical usage statistics. Drop
        // and restore the affected triggers inside this write transaction, so another writer never sees them missing.
        // Keep their installed definitions rather than replacing another station's version.
        const mayAnswer = lastPerson !== null && this.#one("SELECT 1 FROM card_outcomes WHERE thread = ? AND n < ? LIMIT 1", thread, lastPerson) !== undefined;
        const outcomes = oldCards || mayAnswer ? (this.#all(`SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name IN
          ('card_outcomes_asked', 'card_outcomes_answered') ORDER BY name`) as { name: string; sql: string }[])
          .filter((t) => t.name === "card_outcomes_asked" ? oldCards : mayAnswer) : [];
        if (oldCards) this.db.exec("DROP TRIGGER IF EXISTS card_outcomes_asked");
        if (mayAnswer) this.db.exec("DROP TRIGGER IF EXISTS card_outcomes_answered");
        for (const e of entries) this.#insertEntry(e);
        if (entries.length === 0 || oldCards || mayAnswer) this.db.exec("CREATE TABLE IF NOT EXISTS card_outcomes_incomplete (id INTEGER PRIMARY KEY)");
        for (const trigger of outcomes) this.db.exec(trigger.sql);
        this.#run("UPDATE threads SET archived_at = NULL WHERE id = ?", thread);
      });
      rmSync(file, { force: true }); // sync: once, as a database of version 12 is brought up
    }
    this.db.exec("DROP INDEX IF EXISTS threads_archived; DROP TABLE IF EXISTS items;");
    if (brought > 0) log.info("store", "the threads archived to files are back in the database", { n: brought, lost: lost.join(" ") });
  }

  #insertEntry(e: EntryRow): void {
    const c = entryColumns(e);
    this.#run(
      "INSERT INTO entries (thread, n, kind, target, ts, author_kind, author, text, attachments, quotes, declared, client, profile, runtime, options, card, at, agent_identity, letter, change, notice, proposal, from_bot) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      c.thread, c.n, c.kind, c.target, c.ts, c.author_kind, c.author, c.text, c.attachments, c.quotes, c.declared, c.client, c.profile, c.runtime,
      c.options, c.card, c.at, c.agent_identity, c.letter, c.change, c.notice, c.proposal, c.from_bot,
    );
  }

  /// Sets a thread's `project`, `project_locked` and/or `tags` in one BEGIN IMMEDIATE transaction.
  /// When `force` is false (agent call) and `project_locked = 1`, changing `project` or `tags` throws.
  setThreadClassification(
    threadId: number,
    change: { project?: string | null; tags?: readonly string[] | null; lock?: boolean; force?: boolean },
  ): { thread: ThreadRow; changed: boolean } {
    return this.#with((changes) => {
      const pending: StoreChange[] = [];
      const result = this.#tx(() => {
        const row = this.#one("SELECT * FROM threads WHERE id = ?", threadId);
        if (row == null) throw new Error(`unknown thread ${threadId}`);
        const curProject = typeof row.project === "string" ? row.project : null;
        const curLocked = row.project_locked === 1;
        const curTags = parseThreadTags(row.tags) ?? [];

        let nextProject = curProject;
        if (change.project !== undefined) {
          nextProject = change.project === null ? null : normalizeProject(change.project);
          if (!change.force && curLocked && nextProject !== curProject) {
            throw new Error("this chat's classification is locked by a member: agents cannot overwrite it (ask the member to change it in the header, or propose a new project)");
          }
        }
        const nextLocked = change.lock === true ? 1 : (curLocked ? 1 : 0);
        let nextTags = curTags;
        if (change.tags !== undefined) {
          nextTags = change.tags === null ? [] : normalizeTags(change.tags, true);
        }
        const nextTagsJson = nextTags.length > 0 ? JSON.stringify(nextTags) : null;
        const curTagsJson = curTags.length > 0 ? JSON.stringify(curTags) : null;
        if (!change.force && curLocked && change.tags !== undefined && nextTagsJson !== curTagsJson) {
          throw new Error("this chat's classification is locked by a member: agents cannot overwrite tags");
        }

        const changed = nextProject !== curProject || nextLocked !== (curLocked ? 1 : 0) || nextTagsJson !== curTagsJson;
        if (changed) {
          this.#run(
            "UPDATE threads SET project = ?, project_locked = ?, tags = ? WHERE id = ?",
            nextProject, nextLocked, nextTagsJson, threadId,
          );
          pending.push({ type: "thread", id: threadId, entries: [] });
        }
        const updated = this.#one("SELECT * FROM threads WHERE id = ?", threadId);
        return { thread: toThread(updated!), changed };
      });
      changes.push(...pending);
      return result;
    });
  }

  /// Resolves a project-creation proposal on `(threadId, entryN)` in one idempotent BEGIN IMMEDIATE transaction.
  /// Records the outcome and PROJECTS.jsonl persistence intent in `proposal_outcomes` without mutating `entries`.
  /// If already resolved, returns the existing terminal proposal and its persisted `infoSync` state.
  resolveProposal(
    threadId: number,
    entryN: number,
    input: {
      action: "accept" | "reassign" | "dismiss";
      name?: string;
      target?: string;
      note?: string | null;
      refs?: string[] | null;
      markCross?: boolean;
      resolvedBy: string;
    },
  ): {
    proposal: ProjectProposal;
    thread: ThreadRow;
    entry: EntryRow;
    alreadyResolved: boolean;
    infoSync: { needed: boolean; note?: string | null; refs?: string[] | null; opId?: string };
  } {
    // Tri-state decoding for proposal_outcomes:
    // - info_note: NULL -> undefined (omitted), "" -> null (explicit clear), non-empty -> string
    // - info_refs: NULL -> undefined (omitted), "[]" -> null (explicit clear), non-empty JSON array -> string[]
    const decodeInfoNote = (raw: unknown): string | null | undefined => {
      if (raw === null || raw === undefined) return undefined;
      if (typeof raw !== "string") return undefined;
      return raw === "" ? null : raw;
    };
    const decodeInfoRefs = (raw: unknown): string[] | null | undefined => {
      if (raw === null || raw === undefined) return undefined;
      if (typeof raw !== "string") return undefined;
      try {
        const v = JSON.parse(raw);
        if (!Array.isArray(v)) return undefined;
        const out = v.filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.trim());
        return out.length === 0 ? null : out;
      } catch {
        return undefined;
      }
    };
    return this.#with((changes) => {
      const pending: StoreChange[] = [];
      const result = this.#tx(() => {
        const threadRow = this.#one("SELECT * FROM threads WHERE id = ?", threadId);
        if (threadRow == null) throw new Error(`unknown thread ${threadId}`);
        const entryRow = this.#one(
          "SELECT e.*, COALESCE(e.proposal, ep.proposal) AS eff_proposal FROM entries e LEFT JOIN entry_proposals ep ON ep.thread = e.thread AND ep.n = e.n WHERE e.thread = ? AND e.n = ?",
          threadId, entryN,
        );
        if (entryRow == null) throw new Error(`unknown entry ${threadId}:${entryN}`);
        const cur = proposalOf(entryRow.eff_proposal);
        if (cur === undefined) throw new Error(`entry ${threadId}:${entryN} has no project proposal`);

        const normalizeAcceptFields = () => normalizeAcceptProposalFields(cur, input);

        const existingOutcome = this.#one(
          "SELECT status, project, resolved_by, resolved_at, info_note, info_refs, info_synced, info_op_id FROM proposal_outcomes WHERE thread = ? AND n = ?",
          threadId, entryN,
        );
        let replacingUnsynced = false;
        if (existingOutcome != null) {
          // Only unsynced accepts created with a persisted `info_op_id` are replaceable (their thread was never mutated).
          // Legacy pre-upgrade rows (`info_synced = 0` with `info_op_id IS NULL`) already assigned & locked the thread
          // on first accept, so they are immutable decisions pending metadata replay only.
          const hasReplaceableOpId = typeof existingOutcome.info_op_id === "string" && existingOutcome.info_op_id !== "";
          const isReplaceableUnsyncedAccept =
            existingOutcome.status === "accepted" && Number(existingOutcome.info_synced ?? 1) === 0 && hasReplaceableOpId;
          let isSameAcceptReplay = false;
          if (isReplaceableUnsyncedAccept && input.action === "accept") {
            const incoming = normalizeAcceptFields();
            isSameAcceptReplay =
              incoming.finalName === existingOutcome.project &&
              incoming.dbNote === (existingOutcome.info_note ?? null) &&
              incoming.dbRefs === (existingOutcome.info_refs ?? null);
          }
          if (!isReplaceableUnsyncedAccept || isSameAcceptReplay) {
            const merged = mergeProposalOutcome(cur, existingOutcome);
            const needed = Number(existingOutcome.info_synced ?? 1) === 0 && typeof merged.resolvedProject === "string" && merged.resolvedProject !== "";
            const savedNote = decodeInfoNote(existingOutcome.info_note);
            const savedRefs = decodeInfoRefs(existingOutcome.info_refs);
            const savedOpId = hasReplaceableOpId ? (existingOutcome.info_op_id as string) : undefined;
            return {
              proposal: merged,
              thread: toThread(threadRow),
              entry: { ...toEntry(entryRow), proposal: merged },
              alreadyResolved: true,
              infoSync: {
                needed,
                ...(savedNote !== undefined ? { note: savedNote } : {}),
                ...(savedRefs !== undefined ? { refs: savedRefs } : {}),
                ...(savedOpId !== undefined ? { opId: savedOpId } : {}),
              },
            };
          }
          // Previous `accept` failed to register in PROJECTS.jsonl (`info_synced = 0`), so the UI still shows the
          // proposal as pending and the thread was never mutated. Allow a new decision (rename/reassign/dismiss) to replace it.
          replacingUnsynced = true;
        }
        if (cur.status !== "pending") {
          return {
            proposal: cur,
            thread: toThread(threadRow),
            entry: { ...toEntry(entryRow), proposal: cur },
            alreadyResolved: true,
            infoSync: { needed: false },
          };
        }

        let status: "accepted" | "reassigned" | "dismissed";
        let resolvedProject: string | null = null;
        // Tri-state DB storage: NULL = omitted, "" / "[]" = explicit clear, non-empty = value
        let dbInfoNote: string | null = null;
        let dbInfoRefs: string | null = null;
        let outInfoNote: string | null | undefined = undefined;
        let outInfoRefs: string[] | null | undefined = undefined;
        if (input.action === "accept") {
          const normalized = normalizeAcceptFields();
          status = "accepted";
          resolvedProject = normalized.finalName;
          dbInfoNote = normalized.dbNote;
          outInfoNote = normalized.outNote;
          dbInfoRefs = normalized.dbRefs;
          outInfoRefs = normalized.outRefs;
          // Accepting a proposal creates/registers the project without forcibly reassigning or locking the current thread.
        } else if (input.action === "reassign") {
          const target = normalizeProject(input.target ?? input.name ?? "");
          if (target === "") throw new CodedRefusal("target project name is required to reassign", { errorCode: code("station.refused.project.nameNeeded") });
          status = "reassigned";
          resolvedProject = target;
          if (input.note !== undefined) {
            if (input.note === null || input.note.trim() === "") {
              dbInfoNote = "";
              outInfoNote = null;
            } else {
              dbInfoNote = input.note.trim();
              outInfoNote = dbInfoNote;
            }
          }
          if (input.refs !== undefined) {
            if (input.refs === null || input.refs.length === 0) {
              dbInfoRefs = "[]";
              outInfoRefs = null;
            } else {
              const clean = input.refs.map((r) => r.trim()).filter((r) => r !== "");
              dbInfoRefs = JSON.stringify(clean);
              outInfoRefs = clean.length > 0 ? clean : null;
            }
          }
          this.#run("UPDATE threads SET project = ?, project_locked = 1 WHERE id = ?", target, threadId);
        } else {
          status = "dismissed";
          if (input.markCross === true) {
            // Unified unclassified: record outcome as unclassified without locking `threads.project_locked = 1`,
            // so agents or people can still classify this chat later.
            resolvedProject = "";
          }
        }

        const resolvedAt = this.now();
        const infoSynced = status === "dismissed" ? 1 : 0;
        const infoOpId = status === "accepted" ? `proposal:${randomUUID()}` : null;
        if (replacingUnsynced) {
          this.#run(
            "UPDATE proposal_outcomes SET status = ?, project = ?, resolved_by = ?, resolved_at = ?, info_note = ?, info_refs = ?, info_synced = ?, info_op_id = ? WHERE thread = ? AND n = ?",
            status, resolvedProject, input.resolvedBy, resolvedAt, dbInfoNote, dbInfoRefs, infoSynced, infoOpId, threadId, entryN,
          );
        } else {
          this.#run(
            "INSERT INTO proposal_outcomes (thread, n, status, project, resolved_by, resolved_at, info_note, info_refs, info_synced, info_op_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            threadId, entryN, status, resolvedProject, input.resolvedBy, resolvedAt, dbInfoNote, dbInfoRefs, infoSynced, infoOpId,
          );
        }
        const resolved = mergeProposalOutcome(cur, {
          status,
          project: resolvedProject,
          resolved_by: input.resolvedBy,
          resolved_at: resolvedAt,
        });
        const updatedEntry: EntryRow = { ...toEntry(entryRow), proposal: resolved };
        const updatedThread = toThread(this.#one("SELECT * FROM threads WHERE id = ?", threadId)!);
        // For `accept`, the project isn't registered until PROJECTS.jsonl sync succeeds (`markProposalInfoSynced`),
        // so defer emitting `proposalResolved` until `info_synced = 1` to avoid collapsing the UI on `infoError`.
        if (status !== "accepted" || infoSynced === 1) {
          pending.push({ type: "thread", id: threadId, entries: [], proposalResolved: updatedEntry });
        }
        return {
          proposal: resolved,
          thread: updatedThread,
          entry: updatedEntry,
          alreadyResolved: false,
          infoSync: {
            needed: infoSynced === 0,
            ...(outInfoNote !== undefined ? { note: outInfoNote } : {}),
            ...(outInfoRefs !== undefined ? { refs: outInfoRefs } : {}),
            ...(infoOpId !== null ? { opId: infoOpId } : {}),
          },
        };
      });
      for (const c of pending) changes.push(c);
      return result;
    });
  }

  /// Returns a replaceable unsynced `accepted` outcome (`info_synced = 0` with a persisted `info_op_id`)
  /// for `(threadId, entryN)` if present, used to reconcile crash-interrupted registrations against `PROJECTS.jsonl`
  /// before allowing replacement. Legacy pre-upgrade rows (`info_op_id IS NULL`) are excluded because they are
  /// immutable decisions that only need metadata replay.
  getUnsyncedAcceptOutcome(threadId: number, entryN: number): { project: string; resolvedAt: number; opId: string } | null {
    const row = this.#one(
      "SELECT project, resolved_at, info_op_id FROM proposal_outcomes WHERE thread = ? AND n = ? AND status = 'accepted' AND info_synced = 0 AND info_op_id IS NOT NULL AND info_op_id != ''",
      threadId, entryN,
    );
    if (!row || typeof row.project !== "string" || row.project === "" || typeof row.info_op_id !== "string" || row.info_op_id === "") return null;
    return { project: row.project, resolvedAt: Number(row.resolved_at), opId: row.info_op_id };
  }

  /// Returns true when the incoming resolve request matches the exact normalized `(project, info_note, info_refs)`
  /// of an existing unsynced `accepted` outcome (`info_synced = 0`), allowing idempotent replay even when
  /// unrelated corrupt lines exist in `PROJECTS.jsonl`.
  isSameUnsyncedAcceptIntent(
    threadId: number,
    entryN: number,
    input: { action: "accept" | "reassign" | "dismiss"; name?: string; note?: string | null; refs?: string[] | null },
  ): boolean {
    if (input.action !== "accept") return false;
    const existingOutcome = this.#one(
      "SELECT status, project, info_note, info_refs, info_synced, info_op_id FROM proposal_outcomes WHERE thread = ? AND n = ?",
      threadId, entryN,
    );
    if (!existingOutcome || existingOutcome.status !== "accepted" || Number(existingOutcome.info_synced ?? 1) !== 0) return false;
    const entryRow = this.#one(
      "SELECT COALESCE(e.proposal, ep.proposal) AS eff_proposal FROM entries e LEFT JOIN entry_proposals ep ON ep.thread = e.thread AND ep.n = e.n WHERE e.thread = ? AND e.n = ?",
      threadId, entryN,
    );
    const cur = entryRow ? proposalOf(entryRow.eff_proposal) : undefined;
    if (cur === undefined) return false;
    try {
      const incoming = normalizeAcceptProposalFields(cur, input);
      return (
        incoming.finalName === existingOutcome.project &&
        incoming.dbNote === (existingOutcome.info_note ?? null) &&
        incoming.dbRefs === (existingOutcome.info_refs ?? null)
      );
    } catch {
      return false;
    }
  }

  /// Marks a resolved proposal's `PROJECTS.jsonl` sync intent as completed (`info_synced = 1`)
  /// and publishes the deferred `proposalResolved` thread change for `accepted` proposals only
  /// (`reassigned` and `dismissed` already emitted `proposalResolved` inside `resolveProposal`).
  /// When `expected` is provided, verifies `(status, project, resolved_at, info_op_id)` still match so a stale
  /// write completion can never mark a replacement decision as synced.
  markProposalInfoSynced(
    threadId: number,
    entryN: number,
    expected?: { status?: string; project?: string | null; resolvedAt?: number; opId?: string | null },
  ): boolean {
    return this.#with((changes) => {
      let updated = false;
      const shouldEmit = this.#tx(() => {
        const row = this.#one(
          "SELECT status, project, resolved_at, info_synced, info_op_id FROM proposal_outcomes WHERE thread = ? AND n = ?",
          threadId, entryN,
        );
        if (!row || Number(row.info_synced ?? 1) !== 0) return false;
        if (expected !== undefined) {
          if (expected.status !== undefined && row.status !== expected.status) return false;
          if (expected.project !== undefined && (row.project ?? null) !== expected.project) return false;
          if (expected.resolvedAt !== undefined && Number(row.resolved_at) !== expected.resolvedAt) return false;
          if (expected.opId !== undefined && (row.info_op_id ?? null) !== expected.opId) return false;
        }
        const changed = this.#run(
          "UPDATE proposal_outcomes SET info_synced = 1 WHERE thread = ? AND n = ? AND info_synced = 0",
          threadId, entryN,
        );
        updated = changed > 0;
        return updated && row.status === "accepted";
      });
      if (shouldEmit) {
        const entry = this.getEntry(threadId, entryN);
        if (entry !== null && entry.proposal !== undefined) {
          changes.push({ type: "thread", id: threadId, entries: [], proposalResolved: entry });
        }
      }
      return updated;
    });
  }

  /// Returns the thread most recently delivered to `sessionKey` (via `deliveries`), if the session is still a member.
  latestDeliveredThread(sessionKey: string): ThreadRow | null {
    const row = this.#one(
      `SELECT t.*
       FROM deliveries d
       JOIN thread_sessions m ON m.thread = d.thread AND m.session = d.session AND m.left_at IS NULL
       JOIN threads t ON t.id = d.thread
       WHERE d.session = ? AND d.delivered_at IS NOT NULL
       ORDER BY d.delivered_at DESC, d.n DESC
       LIMIT 1`,
      sessionKey,
    );
    return row ? toThread(row) : null;
  }

  /// Attaches a proposal onto an existing message entry via the append-only `entry_proposals` sidecar table
  /// (never mutates `entries`). Emits a thread change so live clients see the attached proposal bar.
  attachEntryProposal(threadId: number, entryN: number, proposal: ProjectProposal): boolean {
    return this.#with((changes) => {
      const inserted = this.#tx(() => {
        const res = this.#run(
          "INSERT OR IGNORE INTO entry_proposals (thread, n, proposal) VALUES (?, ?, ?)",
          threadId, entryN, JSON.stringify(proposal),
        );
        return res > 0;
      });
      if (inserted) {
        const entry = this.getEntry(threadId, entryN);
        if (entry !== null) changes.push({ type: "thread", id: threadId, entries: [], proposalResolved: entry });
      }
      return inserted;
    });
  }

  /// Finds an existing unresolved pending proposal by `proposer` for project `name` in `threadId`
  /// in O(log N) via the local derived `open_proposals` table (`LIMIT 1`, zero `entries` scan).
  findPendingProposal(threadId: number, proposer: string, name: string): { n: number; ts: string; proposal: ProjectProposal } | null {
    const r = this.#one(
      `SELECT o.n, e.ts, COALESCE(e.proposal, ep.proposal) AS proposal
       FROM open_proposals o
       JOIN entries e ON e.thread = o.thread AND e.n = o.n
       LEFT JOIN entry_proposals ep ON ep.thread = o.thread AND ep.n = o.n
       LEFT JOIN proposal_outcomes po ON po.thread = o.thread AND po.n = o.n
       WHERE o.thread = ? AND o.proposer = ? AND o.name = ? AND po.thread IS NULL
       ORDER BY o.n DESC
       LIMIT 1`,
      threadId, proposer, name,
    );
    if (!r) return null;
    const p = proposalOf(r.proposal);
    if (!p || p.name !== name || p.status !== "pending") return null;
    return { n: Number(r.n), ts: String(r.ts ?? ""), proposal: p };
  }

  /// Scans recent entries after `baseN` (bounded LIMIT 50) to reconcile an external proposal echo whose `posted_ts` wasn't saved before crash.
  /// Never matches plain messages without trailing `NOTICE_MARK` (`\u2063`), person-authored messages, or entries without this proposal's marker.
  findEchoEntryAfter(threadId: number, baseN: number, _expectedText: string, proposalId: string): { n: number; ts: string } | null {
    const rows = this.#all(
      `SELECT e.n, e.ts, e.author_kind, e.text, COALESCE(e.proposal, ep.proposal) AS eff_proposal
       FROM entries e
       LEFT JOIN entry_proposals ep ON ep.thread = e.thread AND ep.n = e.n
       WHERE e.thread = ? AND e.n > ? AND e.kind = 'message'
       ORDER BY e.n DESC
       LIMIT 50`,
      threadId, baseN,
    );
    const linkMarker = `#proposal=${encodeURIComponent(proposalId)}`;
    const plainMarker = `[#${proposalId}]`;
    for (const r of rows) {
      const p = proposalOf(r.eff_proposal);
      if (p?.id === proposalId) return { n: Number(r.n), ts: String(r.ts ?? "") };
      if (p !== undefined) continue;
      if (r.author_kind === "person") continue;
      if (typeof r.text !== "string") continue;
      const trimmedEnd = r.text.trimEnd();
      if (!trimmedEnd.endsWith("\u2063")) continue;
      if (trimmedEnd.includes(linkMarker) || trimmedEnd.includes(plainMarker)) {
        return { n: Number(r.n), ts: String(r.ts ?? "") };
      }
    }
    return null;
  }

  /// Persistent local outbox helpers for external proposal delivery (`pending_proposals`).
  getPendingProposalOutbox(
    threadId: number,
    author: string,
    name: string,
  ): { id: string; payload: ProjectProposal; postedTs: string | null; baseN: number; sending: boolean; connect: string; historyCursor: string | null; createdAt: number } | null {
    const row = this.#one(
      "SELECT id, payload, posted_ts, base_n, sending, connect, history_cursor, created_at FROM pending_proposals WHERE thread = ? AND author = ? AND name = ?",
      threadId, author, name,
    );
    if (!row) return null;
    const payload = proposalOf(row.payload);
    if (!payload) return null;
    return {
      id: String(row.id),
      payload,
      postedTs: typeof row.posted_ts === "string" && row.posted_ts !== "" ? row.posted_ts : null,
      baseN: Number(row.base_n ?? 0),
      sending: Number(row.sending ?? 0) === 1,
      connect: String(row.connect ?? ""),
      historyCursor: typeof row.history_cursor === "string" && row.history_cursor !== "" ? row.history_cursor : null,
      createdAt: Number(row.created_at ?? 0),
    };
  }

  sendingOutboxesForThread(threadId: number): { author: string; name: string; id: string; connect: string; baseN: number; payload: ProjectProposal }[] {
    const rows = this.#all(
      "SELECT author, name, id, connect, base_n, payload FROM pending_proposals WHERE thread = ? AND sending = 1 AND posted_ts IS NULL",
      threadId,
    );
    const out: { author: string; name: string; id: string; connect: string; baseN: number; payload: ProjectProposal }[] = [];
    for (const row of rows) {
      const payload = proposalOf(row.payload);
      if (!payload) continue;
      out.push({
        author: String(row.author ?? ""),
        name: String(row.name ?? ""),
        id: String(row.id ?? ""),
        connect: String(row.connect ?? ""),
        baseN: Number(row.base_n ?? 0),
        payload,
      });
    }
    return out;
  }

  putPendingProposalOutbox(threadId: number, author: string, name: string, proposal: ProjectProposal, baseN = 0, connect = ""): void {
    this.#tx(() => {
      this.#run(
        "INSERT OR IGNORE INTO pending_proposals (thread, author, name, id, payload, posted_ts, base_n, sending, connect, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?, 0, ?, ?)",
        threadId, author, name, proposal.id, JSON.stringify(proposal), baseN, connect, this.now(),
      );
    });
  }

  markPendingProposalSending(threadId: number, author: string, name: string): void {
    this.#tx(() => {
      this.#run(
        "UPDATE pending_proposals SET sending = 1 WHERE thread = ? AND author = ? AND name = ?",
        threadId, author, name,
      );
    });
  }

  setPendingProposalHistoryCursor(threadId: number, author: string, name: string, cursor: string | null): void {
    this.#tx(() => {
      this.#run(
        "UPDATE pending_proposals SET history_cursor = ? WHERE thread = ? AND author = ? AND name = ?",
        cursor !== null && cursor !== "" ? cursor : null, threadId, author, name,
      );
    });
  }

  setPendingProposalPostedTs(threadId: number, author: string, name: string, postedTs: string): void {
    this.#tx(() => {
      this.#run(
        "UPDATE pending_proposals SET posted_ts = ?, sending = 1, history_cursor = NULL WHERE thread = ? AND author = ? AND name = ?",
        postedTs, threadId, author, name,
      );
    });
  }

  deletePendingProposalOutbox(threadId: number, author: string, name: string): void {
    this.#tx(() => {
      this.#run(
        "DELETE FROM pending_proposals WHERE thread = ? AND author = ? AND name = ?",
        threadId, author, name,
      );
    });
  }

  /// Workspace key values in `active_thread_index` / `active_thread_tags` (home workspace matches both "" and `home`).
  #wsValues(ws: string | null, home: string | null): string[] {
    const isHome = ws === null || home === null || ws === home;
    if (isHome) return home !== null && home !== "" ? ["", home] : [""];
    return [ws!];
  }

  /// O(log N) single index seek on `active_thread_index_project`: zero archived scan, zero cross-workspace false negatives.
  hasActiveProjectInWorkspace(ws: string | null, home: string | null, name: string): boolean {
    if (name === "") return false;
    for (const w of this.#wsValues(ws, home)) {
      if (this.#one(
        "SELECT 1 AS x FROM active_thread_index INDEXED BY active_thread_index_project WHERE ws = ? AND project = ? LIMIT 1",
        w, name,
      ) !== undefined) {
        return true;
      }
    }
    return false;
  }

  /// Bounded O(log N)-per-item aggregation of active project names and tags in workspace `ws` via derived tables
  /// `active_thread_index_project` and `active_thread_tags` (exact counts up to 10,000; capped with `countCapped: true` above).
  workspaceProjectNames(
    ws: string | null,
    home: string | null,
    limit = 200,
  ): {
    projects: { name: string; count: number; countCapped?: boolean }[];
    tags: { name: string; count: number; countCapped?: boolean }[];
  } {
    const cap = Math.max(1, Math.min(limit, 500));
    const wsVals = this.#wsValues(ws, home);
    const wsPh = wsVals.map(() => "?").join(", ");

    const projectSet = new Set<string>();
    for (const w of wsVals) {
      let cursor = "";
      for (let step = 0; step < cap; step++) {
        const next = this.#one(
          "SELECT project FROM active_thread_index INDEXED BY active_thread_index_project WHERE ws = ? AND project > ? ORDER BY project LIMIT 1",
          w, cursor,
        );
        if (next == null || typeof next.project !== "string") break;
        cursor = next.project;
        projectSet.add(cursor);
      }
    }
    const projects: { name: string; count: number; countCapped?: boolean }[] = [];
    for (const name of projectSet) {
      const cntRow = this.#one(
        `SELECT COUNT(*) AS c FROM (
           SELECT DISTINCT thread
           FROM active_thread_index INDEXED BY active_thread_index_project
           WHERE ws IN (${wsPh}) AND project = ?
           LIMIT 10001
         )`,
        ...wsVals, name,
      );
      const raw = Number(cntRow?.c ?? 0);
      if (raw > 10000) projects.push({ name, count: 10000, countCapped: true });
      else if (raw > 0) projects.push({ name, count: raw });
    }

    const tagSet = new Set<string>();
    for (const w of wsVals) {
      let cursor = "";
      for (let step = 0; step < cap; step++) {
        const next = this.#one(
          "SELECT tag FROM active_thread_tags WHERE ws = ? AND tag > ? ORDER BY tag LIMIT 1",
          w, cursor,
        );
        if (next == null || typeof next.tag !== "string") break;
        cursor = next.tag;
        tagSet.add(cursor);
      }
    }
    const tags: { name: string; count: number; countCapped?: boolean }[] = [];
    for (const tag of tagSet) {
      const cntRow = this.#one(
        `SELECT COUNT(*) AS c FROM (
           SELECT DISTINCT thread
           FROM active_thread_tags
           WHERE ws IN (${wsPh}) AND tag = ?
           LIMIT 10001
         )`,
        ...wsVals, tag,
      );
      const raw = Number(cntRow?.c ?? 0);
      if (raw > 10000) tags.push({ name: tag, count: 10000, countCapped: true });
      else if (raw > 0) tags.push({ name: tag, count: raw });
    }

    projects.sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    tags.sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return { projects: projects.slice(0, cap), tags: tags.slice(0, cap) };
  }

  /// Bulk renames/merges `threads.project = from` -> `to` within workspace `ws` in one BEGIN IMMEDIATE transaction.
  /// Updates `project_locked = 1` threads as well while preserving their lock so no dangling project names remain.
  renameProjectInWorkspace(
    ws: string | null,
    home: string | null,
    fromRaw: string,
    toRaw: string,
    batchLimit = 500,
  ): { updated: number; skippedLocked: number } {
    const from = normalizeProject(fromRaw);
    const to = normalizeProject(toRaw);
    if (from === "") throw new Error("source project name is required");
    if (from === to) return { updated: 0, skippedLocked: 0 };
    const page = Math.max(1, Math.min(batchLimit, 1000));
    const isHome = ws === null || home === null || ws === home;
    const wsCond = isHome
      ? (home !== null ? "(s.ws IS NULL OR s.ws = ?)" : "s.ws IS NULL")
      : "s.ws = ?";
    const wsArgs: (string | number)[] = isHome ? (home !== null ? [home] : []) : [ws!];

    return this.#with((changes) => {
      const pending: StoreChange[] = [];
      const result = this.#tx(() => {
        let updated = 0;
        let lastId = 0;
        for (;;) {
          const rows = this.#all(
            `SELECT t.id
             FROM threads t INDEXED BY threads_project
             WHERE t.project = ? AND t.project IS NOT NULL AND t.project != '' AND t.id > ?
               AND EXISTS (
                 SELECT 1 FROM thread_sessions m JOIN sessions s ON s.key = m.session
                 WHERE m.thread = t.id AND ${wsCond}
               )
             ORDER BY t.id
             LIMIT ?`,
            from, lastId, ...wsArgs, page,
          );
          if (rows.length === 0) break;
          for (const r of rows) {
            const id = Number(r.id);
            lastId = id;
            this.#run("UPDATE threads SET project = ? WHERE id = ?", to, id);
            pending.push({ type: "thread", id, entries: [] });
            updated++;
          }
          if (rows.length < page) break;
        }
        return { updated, skippedLocked: 0 };
      });
      for (const c of pending) changes.push(c);
      return result;
    });
  }

  /// Bulk renames (`toRaw !== null`) or deletes (`toRaw === null`) a tag across all threads in workspace `ws`
  /// (including archived and `project_locked = 1` threads) in one BEGIN IMMEDIATE transaction.
  /// Preserves tag order and deduplicates when renaming into an existing tag.
  renameOrDeleteTagInWorkspace(
    ws: string | null,
    home: string | null,
    fromRaw: string,
    toRaw: string | null,
    opts?: { batchLimit?: number; viewerHome?: boolean },
  ): { changed: number; failed: number } {
    const normFrom = normalizeTags([fromRaw], true);
    if (normFrom.length === 0) throw new Error("from tag is required");
    const from = normFrom[0]!;
    let to: string | null = null;
    if (toRaw !== null) {
      const normTo = normalizeTags([toRaw], true);
      if (normTo.length === 0) throw new Error("to tag is required");
      to = normTo[0]!;
      if (to === from) throw new Error("from and to tags must differ");
    }
    const page = Math.max(1, Math.min(opts?.batchLimit ?? 500, 1000));
    const viewerHome = opts?.viewerHome ?? true;
    const isHome = home !== null && home !== ""
      ? (ws === null || ws === "" || ws === home)
      : viewerHome;
    if (!isHome && (ws === null || ws === "")) {
      return { changed: 0, failed: 0 };
    }
    const homeKey = ws !== null && ws !== "" ? ws : home;
    const wsCond = !isHome
      ? "s.ws = ?"
      : (homeKey !== null && homeKey !== "" ? "(s.ws IS NULL OR s.ws = ?)" : "s.ws IS NULL");
    const wsArgs: (string | number)[] = !isHome
      ? [ws!]
      : (homeKey !== null && homeKey !== "" ? [homeKey] : []);

    return this.#with((changes) => {
      const pending: StoreChange[] = [];
      const result = this.#tx(() => {
        let changed = 0;
        let lastId = 0;
        for (;;) {
          const rows = this.#all(
            `SELECT t.id, t.tags
             FROM threads t INDEXED BY threads_tags
             WHERE t.tags IS NOT NULL AND t.id > ?
               AND EXISTS (
                 SELECT 1 FROM thread_sessions m JOIN sessions s ON s.key = m.session
                 WHERE m.thread = t.id AND ${wsCond}
               )
             ORDER BY t.id
             LIMIT ?`,
            lastId, ...wsArgs, page,
          );
          if (rows.length === 0) break;
          for (const r of rows) {
            const id = Number(r.id);
            lastId = id;
            const cur = parseThreadTags(r.tags) ?? [];
            if (!cur.includes(from)) continue;
            const next: string[] = [];
            for (const tag of cur) {
              const mapped = tag === from ? to : tag;
              if (mapped !== null && !next.includes(mapped)) next.push(mapped);
            }
            const nextJson = next.length > 0 ? JSON.stringify(next) : null;
            this.#run("UPDATE threads SET tags = ? WHERE id = ?", nextJson, id);
            pending.push({ type: "thread", id, entries: [] });
            changed++;
          }
          if (rows.length < page) break;
        }
        return { changed, failed: 0 };
      });
      for (const c of pending) changes.push(c);
      return result;
    });
  }
}

/// Normalizes accept-proposal fields (`name`, tri-state `note`, tri-state `refs`) consistently between
/// `Store.resolveProposal` and `Store.isSameUnsyncedAcceptIntent`.
function normalizeAcceptProposalFields(
  cur: ProjectProposal,
  input: { name?: string; note?: string | null; refs?: string[] | null },
): {
  finalName: string;
  dbNote: string | null;
  outNote: string | null | undefined;
  dbRefs: string | null;
  outRefs: string[] | null | undefined;
} {
  const finalName = normalizeProject(input.name ?? cur.name);
  if (finalName === "") throw new CodedRefusal("project name is required to accept a proposal", { errorCode: code("station.refused.project.nameNeeded") });
  let dbNote: string | null = null;
  let outNote: string | null | undefined = undefined;
  if (input.note === undefined) {
    if (cur.note !== undefined && cur.note.trim() !== "") {
      dbNote = cur.note.trim();
      outNote = dbNote;
    }
  } else if (input.note === null || input.note.trim() === "") {
    dbNote = "";
    outNote = null;
  } else {
    dbNote = input.note.trim();
    outNote = dbNote;
  }
  let dbRefs: string | null = null;
  let outRefs: string[] | null | undefined = undefined;
  if (input.refs === undefined) {
    if (Array.isArray(cur.refs) && cur.refs.length > 0) {
      const clean = cur.refs.map((r) => r.trim()).filter((r) => r !== "");
      if (clean.length > 0) {
        dbRefs = JSON.stringify(clean);
        outRefs = clean;
      }
    }
  } else if (input.refs === null || input.refs.length === 0) {
    dbRefs = "[]";
    outRefs = null;
  } else {
    const clean = input.refs.map((r) => r.trim()).filter((r) => r !== "");
    dbRefs = JSON.stringify(clean);
    outRefs = clean.length > 0 ? clean : null;
  }
  return { finalName, dbNote, outNote, dbRefs, outRefs };
}

/// A batched write to `profile_status` (and `profile_quota_hours` when `quotaHours` or `quota` carries hour windows).
export type ProfileStatusWrite = { profile: string; check?: Json; quota?: Json; quotaHours?: readonly QuotaHour[] };

/// Computes the `profile_quota_hours` row that `setProfileQuota` / `setProfileStatuses` writes for `quota`, or null.
export function profileQuotaHour(profile: string, quota: Json): QuotaHour | null {
  const at = checkedAt(quota);
  const windows = typeof quota === "object" && quota !== null && quota.state === "ok" && at !== null && at > 0 ? hourWindows(quota) : [];
  if (windows.length === 0 || at === null) return null;
  return { profile, hour: Math.floor(at / HOUR_MS), at, windows };
}

/// `value.get("checkedAt").and_then(Value::as_i64)`.
function checkedAt(value: Json): number | null {
  const at = value !== null && typeof value === "object" && !Array.isArray(value) ? value.checkedAt : undefined;
  return typeof at === "number" && Number.isInteger(at) ? at : null;
}

/// A page of sessions as `Store.sessionPage` and `Store.sessionPageOfWs` read it.
export class SessionPage {
  readonly #store: Store;
  /// Its sessions, in order.
  readonly keys: readonly string[];
  readonly #keys: ReadonlySet<string>;
  readonly #rows = new Map<string, SessionRow | null>();
  #rowsRead = false;
  #homes: Map<string, string[]> | null = null;
  /// Each session's accounts, of those read (`#ranOf`).
  #ran = new Map<string, string[]>();
  #ranOf: Set<string> | null = null;

  constructor(store: Store, keys: readonly string[], rows?: readonly SessionRow[], ran?: Map<string, string[]>) {
    this.#store = store;
    this.keys = keys;
    this.#keys = new Set(keys);
    if (rows !== undefined) this.#take(keys, rows);
    if (ran !== undefined) {
      this.#ran = ran;
      this.#ranOf = new Set(keys);
    }
  }

  #take(keys: Iterable<string>, rows: readonly SessionRow[]): void {
    for (const k of keys) this.#rows.set(k, null);
    for (const r of rows) this.#rows.set(r.key, r);
    this.#rowsRead = true;
  }

  /// Its sessions' rows, in order (those that are).
  rows(): SessionRow[] {
    return this.keys.flatMap((k) => this.session(k) ?? []);
  }

  session(key: string): SessionRow | null {
    if (!this.#rowsRead && this.#keys.has(key)) this.#take(this.#keys, this.#store.sessionsOf([...this.#keys]));
    if (this.#rows.has(key)) return this.#rows.get(key) ?? null;
    return this.#store.getSession(key);
  }

  /// The sessions of `key`'s still.fail home chat (null: it is the home of none).
  homeMembers(key: string): string[] | null {
    if (!this.#keys.has(key)) return this.#store.stillfailHomes([key]).get(key) ?? null;
    if (this.#homes === null) {
      this.#homes = this.#store.stillfailHomes([...this.#keys]);
      // (those a home chat brings that the page lacks: their rows and accounts read with the page's)
      const more = [...new Set([...this.#homes.values()].flat())].filter((k) => !this.#keys.has(k) && !this.#rows.has(k));
      if (more.length > 0) {
        if (!this.#rowsRead) this.#take(this.#keys, this.#store.sessionsOf([...this.#keys]));
        const got = this.#store.sessionsOf(more);
        for (const k of more) this.#rows.set(k, null);
        for (const r of got) this.#rows.set(r.key, r);
        if (this.#ranOf !== null) {
          for (const [k, list] of this.#store.ranOnOf(more)) this.#ran.set(k, list);
          for (const k of more) this.#ranOf.add(k);
        }
      }
    }
    return this.#homes.get(key) ?? null;
  }

  /// The accounts `key`'s runtime sessions ran on, in order.
  ranOn(key: string): string[] {
    if (this.#ranOf === null && (this.#keys.has(key) || this.#rows.has(key))) {
      this.#ranOf = new Set([...this.#keys, ...this.#rows.keys()]);
      this.#ran = this.#store.ranOnOf([...this.#ranOf]);
    }
    if (this.#ranOf !== null && this.#ranOf.has(key)) return this.#ran.get(key) ?? [];
    return this.#store.ranOnOf([key]).get(key) ?? [];
  }
}
