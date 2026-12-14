// The readers: processes of the reader (read/mb-reader.ts, `--data`), each with its own read-only connection,
// in lines that share none of them: the store's log written into the database (`log`), the pages of sessions'
// histories (`pages`), and every other read (`moved`), what devices ask and what the station tells alike. Among them,
// three-tier isolation leaves room for interactive reads (`bulk` capped at `size - 2` and `bulk + bounded` at
// `size - 1` when `size >= 3`; `bulk` capped at 1 when `size === 2`). None of these reads holds up writes. They are
// started when reads come and let
// go once none has come for a while, but for the first of `moved`. One that dies fails what it held and is replaced by
// the next read. There is no reader thread in TypeScript to fall back to: how one answered the reads before the
// program took them is the tests' (test/reference-worker.ts, given a test's Readers by test/reference.ts as
// `reference`, which answers on the lines of before: `told` for what the station tells, `asked` for what devices ask).
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { catalog } from "../accounts/catalog.ts";
import { installerLang, langOf, tr } from "../ops/i18n.ts";
import { log } from "../ops/log.ts";
import type { JobEnd } from "../store/job-ends.ts";
import type { ProfileHoursReadRequest, ProfileHoursReadResult } from "../store/profile-hours.ts";
import type { InWorkspace } from "../store/rows.ts";
import { MinuteReader } from "../usage/minute-reader.ts";
import { OutflowChatIndex } from "./chat-index-builder.ts";
import { SaidBuilder } from "./said-builder.ts";
import { RequestedBuilder } from "./requested-builder.ts";
import { TurnBuilder } from "./turn-builder.ts";
import { RecentChatBuilder } from "./recent-chat-builder.ts";
import { RECENT_CHAT_PENDING } from "./recent-chat.ts";
import { SessionListBuilder } from "./session-list-builder.ts";
import { SESSION_LIST_PENDING } from "../store/session-list-index.ts";
import { JOB_ENDED_TIME_PENDING } from "../store/job-ended-time.ts";
import { SessionBindingsBuilder } from "./session-bindings-builder.ts";
import { ArchiveMarkBuilder } from "./archive-mark-builder.ts";
import { JobNameFirstBuilder, SessionUpJobsBuilder } from "./session-up-jobs-builder.ts";
import { WorkspaceUpJobsBuilder } from "./workspace-up-jobs-builder.ts";
import { WidgetSourcesBuilder } from "./widget-sources-builder.ts";
import { CcIndexBuilder } from "./cc-index-builder.ts";
import { CardPostsBuilder, ClosedCardsBuilder, PeopleSinceBuilder } from "./card-posts-builder.ts";
import { CC_SESSIONS_PENDING } from "../store/cc-thread-index.ts";
import { JOB_NAME_FIRST_PENDING } from "../store/job-name-first.ts";
import { CARD_POSTS_PENDING } from "../store/card-post-index.ts";
import { CLOSED_CARDS_PENDING } from "../store/legacy-closed-cards.ts";
import { PEOPLE_TIME_PENDING } from "../store/legacy-people-since.ts";
import { SESSION_BINDINGS_PENDING } from "../store/session-bindings-index.ts";
import { OUTFLOW_CHATS_PENDING } from "./outflow.ts";
import { CLOUD_CHAT_PENDING, CLOUD_TRANSCRIPTS_PENDING, LAST_MESSAGE_PENDING, LEGACY_EDITS_PENDING, LEGACY_SAID_PENDING, PAGE_LETTER_PENDING, REMOTE_RUNS_PENDING, SAID_PENDING, TURN_COUNT_PENDING, USAGE_CHATS_PENDING } from "./store.ts";
import { HttpError } from "./views.ts";
import { code, validCode } from "../ops/notice-code.ts";
import { genericRefusal } from "../api/request.ts";
import { repairMergedEditLookup } from "../store/schema.ts";
import { type Answer, type Ask, type BackfillOptions, MbReader, readerBinary, type ReaderLike, type Ready } from "./mb-reader.ts";
import { type TelemetryEngine, readerTelemetry } from "./reader-telemetry.ts";
import { wall } from "../ops/fibers.ts";
import { roots as machineRoots } from "./machine.ts";
import { platform } from "../platform/index.ts";
import type { CardEditPage, CardMessagePage } from "../store/card-outbox.ts";

/// How long a reader with nothing to do is kept.
const IDLE_MS = 60_000;
/// What a read is refused with while what it needs is prepared first (`answer` prepares it and asks again): each the
/// start of such a refusal's words. What answers a read elsewhere (mesh/served.ts) gives such a one back to be read here.
export const READS_PENDING = [LEGACY_EDITS_PENDING, LEGACY_SAID_PENDING, PAGE_LETTER_PENDING, LAST_MESSAGE_PENDING, SESSION_BINDINGS_PENDING,
  CC_SESSIONS_PENDING, JOB_NAME_FIRST_PENDING, CARD_POSTS_PENDING, CLOSED_CARDS_PENDING, PEOPLE_TIME_PENDING, TURN_COUNT_PENDING,
  SAID_PENDING, USAGE_CHATS_PENDING, REMOTE_RUNS_PENDING, OUTFLOW_CHATS_PENDING, RECENT_CHAT_PENDING,
  SESSION_LIST_PENDING, JOB_ENDED_TIME_PENDING, CLOUD_CHAT_PENDING, CLOUD_TRANSCRIPTS_PENDING];

/// What brings back what a cloud archive holds before a read refused for it is asked again (replica/cloud-archive.ts):
/// chats by thread id, histories by session key. Unset: such a read is refused as it came.
export type CloudBack = {
  chats: (threads: number[], signal?: AbortSignal) => Promise<void>;
  transcripts: (sessions: string[], signal?: AbortSignal) => Promise<void>;
};

/// A read that waited or took longer than this is logged, with what it was.
const SLOW_MS = 2_000;

/// `held`: the read it is answering, if any.
/// `known`: Node's maps (`Readers.names`, `processes`, `clientKeys`) as this reader holds them, none before it is first
/// given them (or after a read of it failed, when what it holds is not known): `give` sends each whole then, and after
/// only what changed.
type Slot = { worker: ReaderLike; held: Asked | null; idle?: () => void; retiring?: boolean; catalogVersion: number; known?: Known; engine?: TelemetryEngine; spawnedAt?: number; ready?: boolean; slowUs?: number };
type Known = { names: Map<string, string>; processes: Map<string, string>; clientKeys: Map<string, string> };
const KNOWN_FIELDS = ["names", "processes", "clientKeys"] as const;

/// What changed of `held` to make it `now` (`[key, null]`: gone), `held` made `now` with it; `null` where giving `now`
/// whole is no longer.
function changesTo(held: Map<string, string>, now: ReadonlyMap<string, string>): [string, string | null][] | null {
  const out: [string, string | null][] = [];
  for (const [k, v] of now) if (held.get(k) !== v) out.push([k, v]);
  for (const k of held.keys()) if (!now.has(k)) out.push([k, null]);
  if (out.length >= now.size && out.length > 0) return null;
  for (const [k, v] of out) {
    if (v === null) held.delete(k);
    else held.set(k, v);
  }
  return out;
}

/// A read in line or being answered: when it was asked and when a reader took it, and the reader it is best read in (a
/// session's history, where its reading stands in memory).
type Asked = {
  ask: Ask;
  priority: "interactive" | "bounded" | "bulk";
  session: string | null;
  home: Slot | null;
  /// After every other read waiting, one at a time (`read`).
  background: boolean;
  at: number;
  took: number;
  givenMono?: number;
  giveToPostMs?: number;
  giveToReadyMs?: number;
  onTag?: (tag: string) => void;
  resolve: (text: Text) => void;
  reject: (error: Error) => void;
};

// Durations are nested intervals on two different clocks. Only the --data handshake declares
// that a well-formed answer with no timing ended below the threshold.
const DATA_SLOW_US = 200_000;
function wholeDuration(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

const answerFields = new Set(["id", "body", "status", "error", "errorCode", "etag", "prepareUpJobs",
  "prepareWorkspaceUpJobs", "sql", "readerUs", "readerCpuUs", "attachUs"]);
function readerTimes(answer: Answer, slowUs: number | undefined, elapsedMs: number) {
  if (slowUs !== DATA_SLOW_US) return {};
  const success = Buffer.isBuffer(answer.body) && answer.text === undefined && answer.error === undefined &&
    answer.status === undefined && answer.errorCode === undefined &&
    (answer.etag === undefined || typeof answer.etag === "string") &&
    (answer.prepareUpJobs === undefined || typeof answer.prepareUpJobs === "string") &&
    (answer.prepareWorkspaceUpJobs === undefined || answer.prepareWorkspaceUpJobs === true);
  const failure = answer.body === undefined && answer.text === undefined && typeof answer.error === "string" &&
    typeof answer.status === "number" && Number.isInteger(answer.status) && answer.status >= 400 && answer.status <= 599 &&
    answer.etag === undefined && answer.prepareUpJobs === undefined && answer.prepareWorkspaceUpJobs === undefined &&
    (answer.errorCode === undefined || validCode(answer.errorCode));
  if ((!success && !failure) || Object.keys(answer).some(key => !answerFields.has(key)) ||
      (answer.sql !== undefined && typeof answer.sql !== "string")) return {};
  if (!("readerUs" in answer) && !("readerCpuUs" in answer) && !("attachUs" in answer)) {
    return answer.sql === undefined ? { readerUnderUs: slowUs } : {};
  }
  const { readerUs, readerCpuUs, attachUs } = answer;
  // Allow one millisecond for differences in the clocks' resolution.
  if (!wholeDuration(readerUs) || readerUs < slowUs || readerUs > elapsedMs * 1000 + 1000 ||
      ("attachUs" in answer && (!wholeDuration(attachUs) || attachUs > readerUs))) return {};
  return { readerUs, ...(wholeDuration(readerCpuUs) && readerCpuUs <= readerUs + 1000 ? { readerCpuUs } : {}), ...(attachUs !== undefined ? { attachUs } : {}) };
}

/// A read's answer: its text, or its bytes as the reader gave them (never decoded where they are only passed on:
/// `readBytes`).
type Text = string | Buffer;
type InFlightRead = { promise: Promise<Text>; controller: AbortController; waiters: number };

/// A line of reads and the readers that answer it, at most `size` of them, the first read first. `room`: bulk reads leave
/// one of them for a chat read (what devices ask).
/// `rested`: when a background read may be taken again (one just read rests as long as it took).
/// `wake`: the line looked at again once it has rested (one at a time).
type Line = { told: boolean; size: number; room: boolean; slots: Slot[]; waiting: Asked[]; rested?: number; wake?: () => void };

/// How many sessions' readers are remembered (the most recently read).
const HOMES = 4096;
/// How long after the store changes its log is written into the database (`checkpointSoon`): at most this often.
/// Kept at 30 s rather than a few seconds: once a passive checkpoint backfills all frames (`nBackfill == mxFrame`),
/// SQLite's next writer restarts the WAL (`iFrame == 0`) and calls `fsync(stillfail.db-wal)` on the main thread
/// even under `PRAGMA synchronous = NORMAL`. On Linux Btrfs under concurrent disk writes, frequent resets turn
/// ordinary main-thread commits into multi-second stalls while 30 s of WAL growth stays far below `WAL_PAGES`
/// (`store.ts`, 10,000 pages).
const CHECKPOINT_MS = 30_000;
/// Writing the store's log into the database (stillfail-pion `checkpoint`) is no read and waits for no one: it has a reader
/// of its own (`log`). In line behind reads, a checkpoint may wait as the log grows until the main connection writes it
/// at its next commit (store.ts WAL_PAGES); on a device reader it can hold up interactive reads while reaching disk.
const CHECKPOINT = "checkpoint";
/// Live transcript tail reads (`sessions/live.ts`, stateless ~1–7 ms reads): kept on their own line (`tail`) so slow
/// `timeline` pages and cold `transcriptState` scans on `pages` never head-of-line block them.
const TAIL_READ = "tailRead";
/// Heavy disk-walk and subprocess reads (`git ls-files`, `/sbin/mount`, `~/.claude`/`~/.codex` scans, `MEMORY.md`/skills
/// walks): kept on their own lazy line (`places`) so multi-second filesystem/subprocess work never starves SQLite reads
/// on `moved`.
const PLACE_OPS = new Set(["sessionPlace", "machineSessions", "machineSession", "memory"]);
const cancelled = () => genericRefusal(503, "read cancelled");
/// What a read is refused with once the station stops (a person can wait for it): its own key, the text unchanged
/// (`covered` matches messages).
const stopping = () => new HttpError(502, "station stopping", { errorCode: code("station.refused.station.stopping") });
/// The scoped reads on the path to showing a chat, and those a device's lists are made of, each of a few rows and the
/// statistics kept of them (the sidebar, a session's detail and summary, a chat's latest messages). Other page reads,
/// including new kinds not yet classified, leave room for these, and these go before them: a slow transcript or resource
/// snapshot can block just as a slow aggregate can. A machine sample (api/host.ts), one job, the jobs up without
/// their chats, live sidebar delta pushes (`sharedOf`), push notification lookups (`turnNotices`, `saidNotices`),
/// bounded chat-list pages and search (`recentChatList`, `searchChatList`), and a session's messages waiting for it (`pendingDeliveries`, on the
/// way of a message to its agent) are interactive too; jobs with their chats (an older device's, the sidebar made for
/// it) and workload/usage aggregates (`usage`, `usageWorkload`) are bulk reads. So is the mesh's scope directory
/// (`internalMeshControl`, small and on the way of every other station's exchange): behind a 24 s statistics read it
/// held ten stations' `meshScopes.exchange` 22–24 s (2026-11-28). On the `places` line (`room: true`), `sessionPlace`
/// (file preview) and `machineSession` (single-session preview/resume) are interactive so full-disk `machineSessions`
/// and `memory` walks always leave one slot for them.
const INTERACTIVE = new Set(["thread", "chats", "sharedChats", "sharedOf", "chatMarks", "session", "summary", "latestMessages", "openedChatSaid", "chatHistoryMessages", "historyPendingCard", "stateQuestion", "statePendingCard", "deliveryCardState", "pendingDeliveries", "turnNotices", "saidNotices", "recentChatList", "searchChatList", "job", "internalMeshControl", "sessionPlace", "machineSession"]);

/// Match readops_views/entries.pion. Only a string limit bounds an after query.
/// A range uses both ends of the (thread, n) key and ignores the limit.
function pagePriority(op: "entries" | "letters", params: unknown): Asked["priority"] {
  if (params == null) return "interactive";
  if (typeof params !== "object") return "bulk";
  const pairs = Array.isArray(params) ? params : Object.entries(params);
  // Keep the existing treatment of latest and before pages.
  if (!pairs.some((p) => Array.isArray(p) && (p[0] === "after" || p[0] === "from" || p[0] === "to"))) return "interactive";
  if (pairs.length < 2 || pairs.length > 3) return "bulk";
  const page = new Map<string, number>();
  let around = false;
  for (const pair of pairs) {
    if (!Array.isArray(pair) || pair.length !== 2) return "bulk";
    const [key, value] = pair;
    // The timestamp selects one entries window. Older readers still need a bounded page without it.
    if (key === "aroundTs") {
      if (op !== "entries" || around || typeof value !== "string" || value === "") return "bulk";
      around = true;
      continue;
    }
    if (key !== "after" && key !== "limit" && key !== "from" && key !== "to") return "bulk";
    if (page.has(key) || typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value)) return "bulk";
    const n = Number(value);
    if (!Number.isSafeInteger(n)) return "bulk";
    page.set(key, n);
  }
  const limit = page.get("limit");
  if (limit !== undefined && (limit < 1 || limit > 500)) return "bulk";
  if (page.has("after")) return limit !== undefined && page.size === 2 ? "bounded" : "bulk";
  const from = page.get("from"), to = page.get("to");
  return from !== undefined && to !== undefined && from <= to && to - from < 500 ? "bounded" : "bulk";
}

function priority(ask: Ask): Asked["priority"] {
  if (INTERACTIVE.has(ask.op) || ask.op === CHECKPOINT) return "interactive";
  if (ask.op === "changed" && (ask.args as { op?: unknown } | null)?.op === "sharedChats") return "interactive";
  if (ask.op === "openJobs" && ask.args?.chats === false) return "interactive";
  if (ask.op === "sessions" || ask.op === "threads") return "bounded";
  if (ask.op === "entries" || ask.op === "letters") return pagePriority(ask.op, ask.args?.params);
  return "bulk";
}

/// A stretch of a session's history in brief (`from` and `to`): what a client fills in of it in the background, where its
/// stream left a hole or it holds less than there is (client/core-ts/src/station/channel-kinds.ts TRANSCRIPT). Up to
/// 1,000 items a read, 16 MB of a Codex transcript and 6 s on a station (2026-11-03), the sidebar waiting 9 s behind them.
/// One read whole (a step opened) is someone's waiting on it.
function filling(op: string, args: unknown): boolean {
  const a = args as { from?: unknown; to?: unknown; brief?: unknown } | null;
  return op === "timeline" && a !== null && typeof a.from === "string" && typeof a.to === "string" && a.brief === "1";
}

/// Reads by the pages' readers (`pages`) in reference mode: a history's pages, read from files on disk rather than
/// the database (`machineSessions` now runs on `places`).
const PAGES = new Set(["timeline"]);
/// A session's history, read by the reader (stillfail-pion) where its program is
/// there, on the pages' readers still: both its pages and where its reading stands (`transcriptState`, its live view's
/// start), so that each reads on from what the reader it was read in last keeps (`homes`). Live tail reads (`tailRead`)
/// run on their own `tail` line so they are never queued behind slow history scans.
const HISTORY = new Set(["timeline", "transcriptState"]);
/// Reader::answer_in_result and answer_in (reader_data/src/lib.pion) pass only args from the request to these reads.
/// Keep new reads in MOVED with the full ask until we know they need none of its maps.
const MOVED_ARGS_ONLY = [
  "job", "jobLog", "historyPendingCard", "statePendingCard", "deliveryCardState", "reviewPendingCard", "stateQuestion",
  "pendingDeliveries", "latestMessages", "chatHistoryMessages", "openedChatSaid", "widgetState", "transcriptFile",
  "sessionsAtWork", "policyChecks", "recentConnectPeople", "usageTurns", "usageCalls", "usageWorkload", "outflowMessages",
  "archiveLook", "recentChatList", "searchChatList", "threadList", "internalCardEditPage", "internalCardMessagePage",
  "internalMeshControl", "internalJobsEnds", "internalProfileHours",
];
export const ARGS_ONLY: ReadonlySet<string> = new Set([...MOVED_ARGS_ONLY, "memory", "machineSessions", "machineSession", "transcriptState", TAIL_READ]);
/// The reads the reader answers itself (stillfail-pion) on the shared DB line (`moved`): with
/// `HISTORY`, `PLACE_OPS`, `TAIL_READ`, and the checkpoint, every read there is.
const MOVED = new Set([
  ...MOVED_ARGS_ONLY, "sharedOf", "sharedChats", "chatMarks", "entries", "letters", "summary", "sessions", "session", "threads",
  "thread", "turnNotices", "saidNotices", "chats", "chatRows", "outflowChats", "openJobs", "resourceChats", "usage",
  "outflowUsage", "changed",
]);
/// Every read the reader answers, by its name: what the scale gate's coverage is counted of (test/scale-reads.test.ts).
export const READ_OPS: readonly string[] = [...MOVED, ...HISTORY, ...PLACE_OPS, TAIL_READ];
/// The reads of this machine's own Claude Code and Codex sessions: the reader is told where they are kept, from
/// this process's environment (read/machine.ts `roots`).
const MACHINE = new Set(["machineSessions", "machineSession"]);
/// A file a session's message names (read/sessions.ts `sessionPlace`): the program is given what only this process
/// knows (its HOME, its home directory, whether macOS's folder permissions apply) and the time (the git listings it
/// keeps a minute, macOS's mounts two seconds). It refuses by the key of its words, which the client says.
const placeOf = (args: unknown) => {
  return {
    ...(args as object),
    env: { home: process.env.HOME ?? "", homedir: homedir(), mac: platform.hasFolderPermissions },
    now: wall.now(),
  };
};
/// The reads that go by the time of day (a share used lately, a card answered lately): the reader's clock is no
/// wall's, so it is given the time as the read is asked. A device's reads are given no words: what a station would
/// say there (a chat with no name, the local page and its admin, a refusal) the client says in its own language (the
/// owner, 2026-11-09; core-ts chat-row.ts `worded`, entries.ts `authorNameOf`). Only what the station says itself is
/// worded: its notices (a file's, an unnamed chat's) and what it sends Comma (`SAID`).
const WORDED = new Set(["sharedOf", "sharedChats", "chatMarks", "entries", "letters", "summary", "sessions", "session", "threads", "thread", "turnNotices", "saidNotices", "chats", "chatRows", "outflowChats", "openJobs", "resourceChats", "usage"]);
/// The reads whose words the station says itself, in the language asked.
const SAID = new Set(["turnNotices", "saidNotices", "outflowChats"]);
const wordsIn = (op: string, lang: Ask["lang"]) => !SAID.has(op) ? {} : {
  localPage: tr(lang, "station.creator.localPage"), admin: tr(lang, "station.author.admin"),
  ...(op === "turnNotices" || op === "saidNotices" ? { file: tr(lang, "station.notice.file"), untitled: tr(lang, "station.chat.untitled") } : {}),
  ...(op === "outflowChats" ? { untitled: tr(lang, "station.chat.untitled"), directMessage: tr(lang, "station.chat.directMessage") } : {}),
};

/// `changed`'s list's own args, given the words and the time its read is given (`WORDED`).
const changedOf = (args: unknown, lang: Ask["lang"]) => {
  const a = args as { op: string; args?: unknown };
  return { ...a, args: { ...(a.args as object), words: wordsIn(a.op, lang), now: wall.now() } };
};

export class Readers {
  /// What devices ask, and what the station tells (`told`), each answered by readers of its own.
  private asked: Line;
  /// The pages of sessions' histories (`timeline`), by a reader of their own: a page is read from the mark before it
  /// (read/transcripts.ts), megabytes of a long transcript, seconds from a disk short of memory; in line with what
  /// devices ask, the sidebar and a chat opened waited 20 s and more behind them on a station (2026-11-03).
  private pages: Line;
  /// Live transcript tail reads (`TAIL_READ`), isolated from `pages` so slow `timeline`/`transcriptState` never block them.
  private readonly tail: Line;
  /// Heavy disk-walk and subprocess reads (`PLACE_OPS`), isolated from `moved` so slow `git ls-files`/project scans never starve DB reads.
  private readonly places: Line;
  private told: Line;
  /// The store's log written into the database (CHECKPOINT), by a reader of its own.
  private log: Line;
  /// The reads the reader answers (MOVED), for devices and streams alike.
  private moved: Line;
  /// The reader each session's history was last read in (`timeline`).
  private homes = new Map<string, Slot>();
  private next = 0;
  /// Waiters for `waitWarm` on the kept `moved` slots (`0..<warmMovedTarget()`) becoming ready (or exiting/trimming/closing).
  private warmWaiters: (() => void)[] = [];
  private closed = false;
  private minutes: MinuteReader | null = null;
  /// What else lets go of what answers nothing when the station is short of memory (`onTrim`, `trimIdle`).
  private trims: (() => number)[] = [];
  private outflowChats: OutflowChatIndex | null = null;
  private said: SaidBuilder | null = null;
  private archiveLast: RequestedBuilder<number> | null = null;
  private legacyEdits: RequestedBuilder<number> | null = null;
  private legacySaid: RequestedBuilder<number> | null = null;
  private jobEndedTime: RequestedBuilder<number> | null = null;
  private pageLetters: RequestedBuilder<number> | null = null;
  private turns: TurnBuilder | null = null;
  private recentChats: RecentChatBuilder | null = null;
  private sessionList: SessionListBuilder | null = null;
  private sessionBindings: SessionBindingsBuilder | null = null;
  private archiveMarks: ArchiveMarkBuilder | null = null;
  private sessionUpJobs: SessionUpJobsBuilder | null = null;
  private workspaceUpJobs: WorkspaceUpJobsBuilder | null = null;
  private jobNameFirst: JobNameFirstBuilder | null = null;
  private preparingWorkspaceUpJobs = false;
  /// Reads of the same old session share one unattended preparation, including during handover.
  private preparingUpJobs = new Set<string>();
  private widgetSources: WidgetSourcesBuilder | null = null;
  private cardPosts: CardPostsBuilder | null = null;
  private closedCards: ClosedCardsBuilder | null = null;
  private peopleSince: PeopleSinceBuilder | null = null;
  private ccIndex: CcIndexBuilder | null = null;
  /// A checkpoint is armed or running (`checkpointSoon`), and the store changed again since it was armed.
  private checkpointing = false;
  private again = false;
  /// Concurrent `openJobs` reads for the same `(workspace, home, chats, lang)` share one reader execution; cleared on
  /// every store write (`checkpointSoon`) so reads after a write never join an earlier snapshot.
  private inFlightOpenJobs = new Map<string, InFlightRead>();
  private inFlightThreads = new Map<string, InFlightRead>();
  /// Concurrent `timeline` reads for the same `(background, key, before, limit, from, to, after, brief, lang)` share
  /// one reader execution; not cleared on `checkpointSoon()` because transcripts live on disk and entries are removed
  /// once settled.
  private inFlightTimeline = new Map<string, InFlightRead>();
  /// Concurrent `sessionPlace` reads for the same `(key, path, lang)` share one reader execution; not cleared on
  /// `checkpointSoon()` because workspace files live on disk and entries are removed once settled.
  private inFlightSessionPlace = new Map<string, InFlightRead>();
  /// The station's data directory, whose database they read.
  readonly data: string;
  /// What a cloud archive brings back (`CloudBack`), set by the copies' part as it starts.
  cloudBack: CloudBack | null = null;
  /// What answers in a program's place: a test's reference (test/reference.ts).
  private readonly reference: ((data: string) => ReaderLike) | undefined;
  private readonly backfill: BackfillOptions;
  /// People's names as their credentials say them (the admin API's `deps.names`), given to reads that use them.
  readonly names = new Map<string, string>();
  /// Explicit `mbReader` binary override set by tests (`Object.assign(new Readers(...), { mbReader: mb })`).
  /// When set, `start()` ALWAYS spawns `#explicitBinary` and never auto-selects.
  #explicitOverride = false;
  #explicitBinary: string | null = null;
  /// The reader's program (read/mb-reader.ts); `null` where a test's reference answers instead (`reference`).
  /// In auto-selection mode, returns a stable non-null identity `"auto"` with zero disk probes on the main thread.
  get mbReader(): string | null {
    if (this.#explicitOverride) return this.#explicitBinary;
    if (this.reference !== undefined) return null;
    return "auto";
  }
  set mbReader(v: string | null) {
    this.#explicitOverride = true;
    this.#explicitBinary = v;
  }
  /// Non-null ONLY when an explicit `mbReader` override was assigned (distinguishes explicit test overrides
  /// from auto-selection mode in `mesh.ts`).
  get explicitMbReader(): string | null {
    return this.#explicitOverride ? this.#explicitBinary : null;
  }
  /// The store's schema repaired by the station's writer, where a builder leaves it to it (`prepareLegacyEdits`: the
  /// merged view, an index under it dropped by an older station): store/schema.ts `repairMergedEditLookup` on the main
  /// connection, waiting for no lock (services.ts); one found busy is tried again after a pause. None given: on a
  /// connection of its own, made for it.
  repairEdits: (() => void) | null = null;
  /// What only the hub knows: sessions' process states and client keys (the hub sets these).
  processes: () => Map<string, string> = () => new Map();
  clientKeys: () => Map<string, string> = () => new Map();

  /// For what devices ask, at most three by default in production (`STILLFAIL_READERS` says otherwise; reference test
  /// mode defaults to two): bulk, bounded, and a third slot strictly reserved for interactive reads (`mbReader` pre-warms
  /// and keeps `Math.min(2, size)` `moved` slots warm; `slots[2]` is lazy-started and idle-reclaimed after `IDLE_MS`,
  /// while `trimIdle()` still reclaims all idle slots under memory pressure). For what is told, `tellers`.
  constructor(data: string, size?: number, reference?: (data: string) => ReaderLike, tellers = 1, backfill: BackfillOptions = {}) {
    const resolvedSize = size ?? (Number(process.env.STILLFAIL_READERS) || (reference !== undefined ? 2 : 3));
    this.data = data;
    this.reference = reference;
    this.backfill = backfill;
    this.asked = { told: false, size: resolvedSize, room: true, slots: [], waiting: [] };
    // Two: one a background page (a history brought on, a stretch filled) may hold, one left for a page someone waits on.
    this.pages = { told: false, size: 2, room: false, slots: [], waiting: [] };
    // Two lazy, idle-reclaimed slots: an occasional slow tailRead must not stall other active live streams.
    this.tail = { told: true, size: 2, room: false, slots: [], waiting: [] };
    // Two lazy, idle-reclaimed slots with room reserved so slow `machineSessions` walks leave 1 slot
    // for interactive `sessionPlace` and `machineSession` reads.
    this.places = { told: false, size: 2, room: true, slots: [], waiting: [] };
    this.told = { told: true, size: tellers, room: false, slots: [], waiting: [] };
    this.log = { told: true, size: 1, room: false, slots: [], waiting: [] };
    this.moved = { told: false, size: resolvedSize, room: true, slots: [], waiting: [] };
  }

  /// The statement kernel's sums of every reader running now, each its own (stillfail-pion `meter`: a process's
  /// connections summed by fingerprint), for a test's scale gate alone (station/test/scale-reads.test.ts): asked of each
  /// reader as it is free, on its own stdin, never a device's (`--serve` reads by route). `take`: each begun again;
  /// `cold`: each reader's page cache let go first, held large enough that a read lets none go.
  async meterAll(o: { take?: boolean; cold?: boolean } = {}): Promise<unknown[]> {
    const out: unknown[] = [];
    for (const line of [this.asked, this.pages, this.tail, this.places, this.told, this.log, this.moved]) {
      for (const slot of line.slots) {
        if (slot.held !== null) throw new Error("meterAll: a reader is reading");
        const text = await new Promise<Text>((resolve, reject) => {
          const ask: Ask = { id: this.next++, op: "meter", args: { take: o.take === true, cold: o.cold === true }, lang: "en" };
          this.give(slot, { ask, priority: "bulk", session: null, home: null, background: false, at: wall.now(), took: 0, resolve, reject });
        });
        out.push(JSON.parse(typeof text === "string" ? text : String(text)));
      }
    }
    return out;
  }

  /// Check statistical coverage without occupying a device reader or writing old history.
  startUsageIndex() {
    if (this.closed) return;
    if (this.minutes === null) this.minutes = new MinuteReader(join(this.data, "stillfail.db"), this.backfill);
    this.minutes.start();
  }

  private start(line: Line): { slot: Slot } | { error: Error } {
    let worker: ReaderLike;
    let spawnedEngine: TelemetryEngine | undefined;
    let spawnedAt: number | undefined;
    if (this.#explicitOverride) {
      if (this.#explicitBinary !== null) {
        spawnedAt = wall.now();
        const reader = new MbReader(this.#explicitBinary, this.data);
        spawnedEngine = reader.engine;
        worker = reader;
      } else if (this.reference !== undefined) {
        worker = this.reference(this.data);
      } else {
        return { error: new Error("reader binary is disabled") };
      }
    } else if (this.reference !== undefined) {
      worker = this.reference(this.data);
    } else {
      try {
        const sel = readerBinary();
        spawnedAt = wall.now();
        const reader = new MbReader(sel, this.data);
        spawnedEngine = reader.engine;
        worker = reader;
      } catch (err) {
        return { error: err instanceof Error ? err : new Error(String(err)) };
      }
    }
    const slot: Slot = { worker, held: null, catalogVersion: 0, engine: spawnedEngine, spawnedAt };
    const slotEngine = (): TelemetryEngine | null => slot.engine ?? (slot.worker instanceof MbReader ? slot.worker.engine : null);
    const begun = wall.now();
    worker.on("message", (answer: Answer | Ready) => {
      // How long a reader took to start: a read given it as it starts waits on that (one read of 1.9 s took 18 s on
      // a station short of memory, 2026-11-03, a reader started for it).
      if (answer !== null && typeof answer === "object" && "ready" in answer) {
        const ms = wall.now() - (slot.spawnedAt ?? begun);
        const engine = slotEngine();
        const ready = answer.ready !== null && typeof answer.ready === "object" ? (answer.ready as Record<string, unknown>) : null;
        const loadedMs = ready?.loadedMs, openedMs = ready?.openedMs;
        if (slot.ready) slot.slowUs = undefined;
        if (!slot.retiring && !slot.ready) {
          slot.ready = true;
          if (Object.keys(answer).length === 1 && !Array.isArray(ready) && wholeDuration(loadedMs) &&
              wholeDuration(openedMs) && ready?.slowUs === DATA_SLOW_US) slot.slowUs = DATA_SLOW_US;
          if (slot.held?.givenMono !== undefined) slot.held.giveToReadyMs = wall.mono() - slot.held.givenMono;
          if (line === this.moved && this.warmSlotsReady()) this.settleWarmWaiters();
        }
        if (ms >= 1_000) log.warn("readers", "a reader started slowly", { ...(engine !== null ? { engine } : {}), mode: "data", ms, line: line === this.asked ? "asked" : line === this.pages ? "pages" : line === this.tail ? "tail" : line === this.places ? "places" : line === this.log ? "log" : line === this.moved ? "moved" : "told", ...(wholeDuration(loadedMs) ? { loadedMs } : {}), ...(wholeDuration(openedMs) ? { openedMs } : {}) });
        return;
      }
      // An abandoned read may finish while its reader is being stopped. Do not give that reader another read until it exits.
      if (slot.retiring) return;
      const asked = slot.held;
      slot.held = null;
      // (a read refused may not have reached where the program learns what it is given: all of it given whole again)
      if (asked === null || asked.ask.id !== answer.id || (answer.body === undefined && answer.text === undefined)) slot.known = undefined;
      if (asked !== null && asked.ask.id === answer.id) {
        const callbackMono = wall.mono();
        const now = wall.now();
        const execMs = now - asked.took;
        const engine = slotEngine();
        const text = answer.body ?? answer.text;
        if (engine !== null) readerTelemetry.recordCall(engine, "data", execMs, text !== undefined);
        // A background read yields to foreground reads and rests its line (`line.rested`) for as long as the previous
        // background read took. That wait is throttling, not a stall. Warn only when execution exceeds `SLOW_MS`, and
        // tag `background: true` so telemetry tells sweeps apart from foreground reads.
        const slow = asked.background ? execMs > SLOW_MS : now - asked.at > SLOW_MS;
        const changedList = asked.ask.op === "changed" && asked.ask.args !== null && typeof asked.ask.args === "object" && typeof (asked.ask.args as { op?: unknown }).op === "string" ? (asked.ask.args as { op: string }).op : null;
        if (slow) {
          const giveToAnswerMs = callbackMono - asked.givenMono!;
          log.warn("readers", "a read went slowly", { ...(engine !== null ? { engine } : {}), mode: "data", op: asked.ask.op, ...(changedList !== null ? { list: changedList } : {}), ...(asked.session !== null ? { session: asked.session, home: asked.home === slot } : {}), ...(asked.background ? { background: true } : {}), told: line.told,
            waitedMs: asked.took - asked.at, ms: execMs,
            giveToAnswerMs, ...(asked.giveToPostMs !== undefined ? { giveToPostMs: asked.giveToPostMs } : {}),
            ...(asked.giveToReadyMs !== undefined ? { giveToReadyMs: asked.giveToReadyMs } : {}),
            ...readerTimes(answer, slot.slowUs, giveToAnswerMs),
            ...(typeof answer.sql === "string" && answer.sql !== "" ? { sql: answer.sql } : {}),
          });
        }
        // A background read rests its line as long as it took before the next: one after another, a history brought on
        // read 40 MB of a transcript in 10 s on a station short of memory (2026-11-03), every write and read waiting on the
        // disk meanwhile.
        if (asked.background) line.rested = now + execMs;
        if (text !== undefined) {
          const session = answer.prepareUpJobs;
          if (session !== undefined && !this.preparingUpJobs.has(session)) {
            this.preparingUpJobs.add(session);
            void this.prepareSessionUpJobs([session]).catch((error) => {
              if (!this.closed) log.warn("readers", "preparing a session's up jobs failed", { error: (error as Error).message });
            }).finally(() => this.preparingUpJobs.delete(session));
          }
          if (answer.prepareWorkspaceUpJobs && !this.preparingWorkspaceUpJobs) {
            this.preparingWorkspaceUpJobs = true;
            void this.prepareWorkspaceUpJobs().catch((error) => {
              if (!this.closed) log.warn("readers", "preparing workspace up jobs failed", { error: (error as Error).message });
            }).finally(() => { this.preparingWorkspaceUpJobs = false; });
          }
          if (answer.etag !== undefined) asked.onTag?.(answer.etag);
          asked.resolve(text);
        }
        // (with the reader's code of it, when one a client takes; none otherwise, as before codes: passed on as `errorCode`,
        // api/admin.ts `read`)
        else asked.reject(new HttpError(answer.status ?? 500, answer.error ?? "read failed", { errorCode: validCode(answer.errorCode) ? answer.errorCode : undefined }));
      }
      this.pump(line);
    });
    worker.on("error", (error) => {
      const engine = slotEngine();
      log.error("readers", "a reader failed", { ...(engine !== null ? { engine } : {}), mode: "data", error: error.message, reading: slot.held?.ask.op ?? null });
    });
    worker.on("exit", (code) => {
      slot.idle?.();
      const idx = line.slots.indexOf(slot);
      const wasWarmSlot = line === this.moved && idx >= 0 && idx < this.warmMovedTarget();
      line.slots = line.slots.filter((s) => s !== slot);
      if (slot.held !== null) {
        if (!slot.retiring && !this.closed) {
          const engine = slotEngine();
          if (engine !== null) readerTelemetry.recordCall(engine, "data", wall.now() - slot.held.took, false);
        }
        slot.held.reject(new HttpError(500, `the reader stopped (exit ${code})`));
        slot.held = null;
      }
      if (wasWarmSlot) this.settleWarmWaiters();
      this.pump(line);
    });
    line.slots.push(slot);
    return { slot };
  }

  /// A reader with nothing to do goes after IDLE_MS, but not the one someone waits on first (`kept`): one started for a
  /// read took 3 s on a station short of memory (2026-11-03, its code read in again), the read itself 40 ms; the second
  /// of what devices ask, started as the first was busy, 16 s.
  private letGoLater(slot: Slot, line: Line) {
    if (slot.idle) return;
    // A thread's resources: the machine's time.
    slot.idle = wall.after(IDLE_MS, () => {
      slot.idle = undefined;
      if (slot.held !== null) return;
      if (this.kept(slot, line)) return;
      void slot.worker.terminate();
    });
  }

  private warmMovedTarget(): number {
    return Math.min(2, this.moved.size);
  }

  private warmSlotsReady(): boolean {
    if (this.moved.slots.length === 0) return true;
    const limit = Math.min(this.warmMovedTarget(), this.moved.slots.length);
    for (let i = 0; i < limit; i++) {
      if (this.moved.slots[i]!.ready !== true) return false;
    }
    return true;
  }

  /// Whether an idle reader stays: `mbReader` keeps `Math.min(2, size)` `moved` readers warm (~11 MB RSS each) so two
  /// concurrent steady-state reads never block the Node event loop on synchronous `spawn()`, while `slots[2]` stays lazy
  /// and idle-reclaimed after `IDLE_MS` (a test's reference: those of what devices ask and what streams tell, threads
  /// each a V8 of its own). `trimIdle` still lets all idle slots go when the station is short of memory.
  private kept(slot: Slot, line: Line): boolean {
    if (this.mbReader !== null) {
      const idx = line.slots.indexOf(slot);
      return line === this.moved && idx >= 0 && idx < this.warmMovedTarget();
    }
    return line === this.asked || line === this.told;
  }

  /// The readers kept (`kept`), started before anything is asked: `mbReader` pre-warms `Math.min(2, size)` `moved` slots
  /// so the first reads after start and two concurrent steady-state reads never wait on synchronous `spawn()` (while
  /// `slots[2]` stays lazy and `trimIdle()` still reclaims all idle slots under memory pressure).
  warm() {
    if (this.closed) return;
    if (this.mbReader !== null) {
      const target = this.warmMovedTarget();
      while (!this.closed && this.moved.slots.length < target) {
        const started = this.start(this.moved);
        if ("error" in started) {
          log.warn("readers", "warm reader start failed", { mode: "data", error: started.error.message });
          break;
        }
      }
      return;
    }
    for (const line of [this.asked, this.told]) {
      while (!this.closed && line.slots.length < line.size) {
        const started = this.start(line);
        if ("error" in started) {
          log.warn("readers", "warm reader start failed", { mode: "data", error: started.error.message });
          break;
        }
      }
    }
  }

  /// Wait until all kept `moved` readers (`Math.min(2, size)`) complete their startup `ready` handshake (or any exits,
  /// is trimmed by `trimIdle`, closes, or times out). Fail-open: never rejects and always clears its deadline timer.
  waitWarm(timeoutMs = 2_000): Promise<void> {
    if (this.closed || this.mbReader === null) return Promise.resolve();
    if (this.moved.slots.length < this.warmMovedTarget()) {
      try {
        this.warm();
      } catch {
        return Promise.resolve();
      }
    }
    if (this.moved.slots.length === 0 || this.warmSlotsReady()) return Promise.resolve();
    if (timeoutMs <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      let cancel: (() => void) | undefined;
      const finish = () => {
        if (settled) return;
        settled = true;
        const idx = this.warmWaiters.indexOf(finish);
        if (idx >= 0) this.warmWaiters.splice(idx, 1);
        cancel?.();
        cancel = undefined;
        resolve();
      };
      this.warmWaiters.push(finish);
      cancel = wall.after(timeoutMs, finish); // timer: warm-start deadline before handover
    });
  }

  private settleWarmWaiters() {
    for (const finish of this.warmWaiters.splice(0)) finish();
  }

  /// `trim` called by `trimIdle` too: what it let go of that answers nothing, a count.
  onTrim(trim: () => number) {
    this.trims.push(trim);
  }

  /// The answer, as JSON text. `told`: what an event stream or a notice tells, read by the station's own reader.
  /// `background`: what a client brings onto its device in the background (POST /batch: a session's history page after
  /// page): after every other read waiting, and one at a time. In line with the rest, a sweep's pages (1 to 4 s each on
  /// a station, 2 to 7 MB of a Codex transcript read: 2026-11-03) held the sidebar, a session opened and the rest 10 s and
  /// more behind them, four at once from each device.
  read(op: string, args: unknown, lang: Ask["lang"], options: { told?: boolean; background?: boolean; signal?: AbortSignal; onTag?: (tag: string) => void } = {}): Promise<string> {
    return this.answer(op, args, lang, options).then((text) => typeof text === "string" ? text : text.toString());
  }

  /// A read's answer as bytes, for what only passes it on (a device's request): the reader's as it gave them.
  readBytes(op: string, args: unknown, lang: Ask["lang"], options: { told?: boolean; background?: boolean; signal?: AbortSignal; onTag?: (tag: string) => void } = {}): Promise<Buffer> {
    return this.answer(op, args, lang, options).then((text) => typeof text === "string" ? Buffer.from(text) : text);
  }

  private answer(op: string, args: unknown, lang: Ask["lang"], { told = false, background = false, signal, onTag }: { told?: boolean; background?: boolean; signal?: AbortSignal; onTag?: (tag: string) => void } = {}): Promise<Text> {
    if (op === "usage") return this.usageRead(args, lang, told, signal);
    if (op === "outflowUsage") return this.outflowUsageRead(args, lang, told, background, signal);
    if (op === "outflowChats") return this.outflowChatsRead(args, lang, told, background, signal);
    if (op === "recentChatList") return this.recentChatRead(args, lang, told, signal);
    if (op === "sessions") return this.sessionListRead(args, lang, told, background, signal);
    if (op === "threads" && !told && !background && onTag === undefined) return this.threadsRead(args, lang, signal);
    if (op === "openJobs" && !told && !background) return this.openJobsRead(args, lang, signal);
    const bg = background || filling(op, args);
    if (op === "timeline" && !told) return this.timelineRead(args, lang, bg, signal);
    if (op === "sessionPlace" && !told && !bg) return this.sessionPlaceRead(args, lang, signal);
    return this.saidRead(op, args, lang, told, bg, signal, onTag);
  }

  private coalesce(inFlight: Map<string, InFlightRead>, key: string, run: (signal: AbortSignal) => Promise<Text>, signal?: AbortSignal): Promise<Text> {
    if (this.closed) return Promise.reject(stopping());
    if (signal?.aborted) return Promise.reject(cancelled());
    let entry = inFlight.get(key);
    if (entry === undefined) {
      const controller = new AbortController();
      const created: InFlightRead = {
        promise: null!,
        controller,
        waiters: 0,
      };
      const promise = run(controller.signal).finally(() => {
        if (inFlight.get(key) === created) inFlight.delete(key);
      });
      promise.catch(() => {});
      created.promise = promise;
      inFlight.set(key, created);
      entry = created;
    }
    entry.waiters++;
    const shared = entry;
    return new Promise<Text>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        shared.waiters--;
        if (shared.waiters === 0) {
          if (inFlight.get(key) === shared) inFlight.delete(key);
          shared.controller.abort();
        }
        reject(cancelled());
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      shared.promise.then(
        (text) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          shared.waiters--;
          resolve(text);
        },
        (err) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          shared.waiters--;
          reject(err);
        },
      );
    });
  }

  private openJobsRead(args: unknown, lang: Ask["lang"], signal?: AbortSignal): Promise<Text> {
    if (this.closed) return Promise.reject(stopping());
    if (signal?.aborted) return Promise.reject(cancelled());
    const a = args !== null && typeof args === "object" ? (args as { viewer?: unknown; chats?: unknown }) : null;
    const rawViewer = a?.viewer;
    if (rawViewer === null || rawViewer === undefined || typeof rawViewer !== "object" || Array.isArray(rawViewer)) {
      return this.saidRead("openJobs", args, lang, false, false, signal);
    }
    const viewer = rawViewer as { workspace?: unknown; home?: unknown };
    if (viewer.workspace !== undefined && viewer.workspace !== null && typeof viewer.workspace !== "string") {
      return this.saidRead("openJobs", args, lang, false, false, signal);
    }
    if (viewer.home !== undefined && typeof viewer.home !== "boolean") {
      return this.saidRead("openJobs", args, lang, false, false, signal);
    }
    const chats = a!.chats !== false;
    const wsKey = typeof viewer.workspace === "string" ? `s:${viewer.workspace}` : "n";
    const home = viewer.home !== false;
    const key = `${chats ? "1" : "0"}\0${home ? "1" : "0"}\0${chats ? installerLang(lang) : ""}\0${wsKey}`;
    return this.coalesce(this.inFlightOpenJobs, key, (sharedSignal) => this.saidRead("openJobs", args, lang, false, false, sharedSignal), signal);
  }

  private threadsRead(args: unknown, lang: Ask["lang"], signal?: AbortSignal): Promise<Text> {
    if (this.closed) return Promise.reject(stopping());
    if (signal?.aborted) return Promise.reject(cancelled());
    if (args === null || typeof args !== "object" || Array.isArray(args)) {
      return this.saidRead("threads", args, lang, false, false, signal);
    }
    for (const k of Object.keys(args)) {
      if (k !== "viewer" && k !== "session" && k !== "lang" && k !== "archived") {
        return this.saidRead("threads", args, lang, false, false, signal);
      }
    }
    const a = args as { viewer?: unknown; session?: unknown; lang?: unknown; archived?: unknown };
    const rawViewer = a.viewer;
    if (rawViewer === null || rawViewer === undefined || typeof rawViewer !== "object" || Array.isArray(rawViewer)) {
      return this.saidRead("threads", args, lang, false, false, signal);
    }
    for (const k of Object.keys(rawViewer)) {
      if (
        k !== "sub" &&
        k !== "email" &&
        k !== "name" &&
        k !== "role" &&
        k !== "workspace" &&
        k !== "device" &&
        k !== "lockDevice" &&
        k !== "home" &&
        k !== "lockId"
      ) {
        return this.saidRead("threads", args, lang, false, false, signal);
      }
    }
    const viewer = rawViewer as {
      sub?: unknown;
      email?: unknown;
      name?: unknown;
      role?: unknown;
      workspace?: unknown;
      device?: unknown;
      lockDevice?: unknown;
      home?: unknown;
      lockId?: unknown;
    };
    const isOptStr = (v: unknown): v is string | null | undefined => v === undefined || v === null || typeof v === "string";
    const isValidLockDevice = (v: unknown): boolean => {
      if (v === undefined) return true;
      if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
      for (const k of Object.keys(v)) {
        if (k !== "base" && k !== "proof") return false;
      }
      const ld = v as { base?: unknown; proof?: unknown };
      return typeof ld.base === "string" && typeof ld.proof === "string";
    };
    if (
      !isOptStr(viewer.sub) ||
      !isOptStr(viewer.email) ||
      !isOptStr(viewer.name) ||
      !isOptStr(viewer.role) ||
      !isOptStr(viewer.workspace) ||
      !isOptStr(viewer.device) ||
      !isOptStr(viewer.lockId) ||
      !isValidLockDevice(viewer.lockDevice) ||
      (viewer.home !== undefined && typeof viewer.home !== "boolean") ||
      !isOptStr(a.session) ||
      (a.archived !== undefined && typeof a.archived !== "boolean") ||
      (a.lang !== undefined && typeof a.lang !== "string")
    ) {
      return this.saidRead("threads", args, lang, false, false, signal);
    }
    const resolvedLang = typeof a.lang === "string" ? installerLang(langOf(a.lang)) : installerLang(lang);
    const optStr = (v: string | null | undefined) => (typeof v === "string" ? `s:${v}` : v === null ? "n" : "u");
    // Coalesce key matches `Viewer` (`credential.ts`) and `viewer_scope_of` (`s1a_etag.pion`), excluding device-only
    // fields (`device`, `lockId`, `lockDevice`) so the same user on multiple devices still coalesces while different
    // users never share a response.
    const key = JSON.stringify([
      optStr(viewer.workspace),
      viewer.home !== false ? "1" : "0",
      optStr(viewer.sub),
      optStr(viewer.email),
      optStr(viewer.name),
      optStr(viewer.role),
      optStr(a.session),
      resolvedLang,
      a.archived === false ? "0" : "a",
    ]);
    return this.coalesce(this.inFlightThreads, key, (sharedSignal) => this.saidRead("threads", args, lang, false, false, sharedSignal), signal);
  }

  private timelineRead(args: unknown, lang: Ask["lang"], background: boolean, signal?: AbortSignal): Promise<Text> {
    if (this.closed) return Promise.reject(stopping());
    if (signal?.aborted) return Promise.reject(cancelled());
    if (args === null || typeof args !== "object" || Array.isArray(args)) {
      return this.saidRead("timeline", args, lang, false, background, signal);
    }
    const a = args as { key?: unknown; before?: unknown; limit?: unknown; from?: unknown; to?: unknown; after?: unknown; brief?: unknown; lang?: unknown };
    const isOptStr = (v: unknown): v is string | undefined => v === undefined || typeof v === "string";
    if (
      typeof a.key !== "string" ||
      !isOptStr(a.before) ||
      !isOptStr(a.limit) ||
      !isOptStr(a.from) ||
      !isOptStr(a.to) ||
      !isOptStr(a.after) ||
      !isOptStr(a.brief) ||
      !isOptStr(a.lang)
    ) {
      return this.saidRead("timeline", args, lang, false, background, signal);
    }
    const opt = (v: string | undefined) => (v === undefined ? "u" : `s:${v}`);
    const resolvedLang = typeof a.lang === "string" ? installerLang(langOf(a.lang)) : installerLang(lang);
    const key = JSON.stringify([
      background ? "1" : "0",
      a.key,
      opt(a.before),
      opt(a.limit),
      opt(a.from),
      opt(a.to),
      opt(a.after),
      opt(a.brief),
      resolvedLang,
    ]);
    return this.coalesce(this.inFlightTimeline, key, (sharedSignal) => this.saidRead("timeline", args, lang, false, background, sharedSignal), signal);
  }

  private sessionPlaceRead(args: unknown, lang: Ask["lang"], signal?: AbortSignal): Promise<Text> {
    if (this.closed) return Promise.reject(stopping());
    if (signal?.aborted) return Promise.reject(cancelled());
    if (args === null || typeof args !== "object" || Array.isArray(args)) {
      return this.saidRead("sessionPlace", args, lang, false, false, signal);
    }
    const a = args as { key?: unknown; path?: unknown; lang?: unknown };
    if (
      typeof a.key !== "string" ||
      typeof a.path !== "string" ||
      (a.lang !== undefined && typeof a.lang !== "string")
    ) {
      return this.saidRead("sessionPlace", args, lang, false, false, signal);
    }
    const resolvedLang = typeof a.lang === "string" ? installerLang(langOf(a.lang)) : installerLang(lang);
    const key = JSON.stringify([a.key, a.path, resolvedLang]);
    return this.coalesce(this.inFlightSessionPlace, key, (sharedSignal) => this.saidRead("sessionPlace", args, lang, false, false, sharedSignal), signal);
  }

  /// Prepare the same old-chat boundary for a sidebar read or the auto-archive check; concurrent requests share work.
  prepareSaid(threads: readonly number[], signal?: AbortSignal): Promise<void> {
    if (this.closed) return Promise.reject(stopping());
    this.said ??= new SaidBuilder(join(this.data, "stillfail.db"), this.backfill);
    return this.covered(this.said.ready(threads, signal), signal);
  }

  /// Prepare only the requested chats' last messages in bounded slices for the archive and notices.
  prepareArchiveLast(threads: readonly number[], signal?: AbortSignal): Promise<void> {
    if (this.closed) return Promise.reject(stopping());
    // (by the reader's builder, stillfail-pion)
    const path = join(this.data, "stillfail.db");
    this.archiveLast ??= new RequestedBuilder(this.backfill, { args: ["--builder", "archive-last", "--db", path] },
      "thread", "archive last message", (thread, cancel) => ({ thread, archiveLast: true, cancel }));
    return this.covered(this.archiveLast.ready(threads, signal), signal);
  }

  /// Share the bounded old-edit preparation between notices, and leave a cancelled request unattended.
  prepareLegacyEdits(signal?: AbortSignal): Promise<void> {
    if (this.closed) return Promise.reject(stopping());
    // (by the reader's builder, stillfail-pion; a store whose merged view must be switched first repaired by
    // the station's writer, `repairEdits`, and asked again)
    const path = join(this.data, "stillfail.db");
    this.legacyEdits ??= new RequestedBuilder(this.backfill, { args: ["--builder", "legacy-edits", "--db", path],
      repair: () => {
        if (this.repairEdits !== null) return this.repairEdits();
        // (readers given no writer, a test's: a connection of its own for the repair, waiting for no lock)
        const db = new DatabaseSync(path, { timeout: 0 });
        try { db.exec("PRAGMA synchronous = NORMAL"); repairMergedEditLookup(db); } finally { db.close(); }
      } }, "thread", "legacy edits", (thread, cancel) => ({ thread, legacyEdits: true, cancel }));
    return this.covered(this.legacyEdits.ready([0], signal), signal);
  }

  /// Read only one page for a guarded card outcome, behind interactive work and without a long-lived snapshot.
  async cardEditPage(thread: number, target: string, before: string | null, signal?: AbortSignal): Promise<CardEditPage> {
    return JSON.parse(await this.read("internalCardEditPage", { thread, target, before }, "zh", { background: true, signal })) as CardEditPage;
  }

  async cardMessagePage(thread: number, target: string, before: string | null, signal?: AbortSignal): Promise<CardMessagePage> {
    return JSON.parse(await this.read("internalCardMessagePage", { thread, target, before }, "zh", { background: true, signal })) as CardMessagePage;
  }

  /// The state and end time of each of `ids` the store has (store/job-ends.ts `readJobsEnds`): background maintenance
  /// (`background: true`, default) yields to interactive work, while interactive task prepare/slot checks pass
  /// `background: false` so foreground room lanes are not delayed behind reader rest or background throttling.
  async jobsEnds(ids: readonly string[], signal?: AbortSignal, opts?: { background?: boolean; withNotices?: boolean }): Promise<Record<string, JobEnd>> {
    if (ids.length === 0) return {};
    const args = opts?.withNotices ? { ids, withNotices: true } : { ids };
    return JSON.parse(await this.read("internalJobsEnds", args, "zh", { background: opts?.background ?? true, signal })) as Record<string, JobEnd>;
  }

  /// Profile quota hours, 15m spend rollups, and generation speed quarters for `GET /profiles/pace`
  /// (`store/profile-hours.ts` `readProfileHours`), read off the station's main thread so fragmented cold pages
  /// never stall interactive traffic after a restart or periodic refresh.
  async profileHours(req: ProfileHoursReadRequest, signal?: AbortSignal): Promise<ProfileHoursReadResult> {
    if (req.quotaFromHour === undefined && req.spendFromHour === undefined && req.speedFromQuarter === undefined
      && req.cacheFromHour === undefined && req.cacheFromQuarter === undefined) return {};
    return JSON.parse(await this.read("internalProfileHours", req, "zh", { signal })) as ProfileHoursReadResult;
  }

  /// Share the initial old-message scan between pages waiting for it.
  prepareLegacySaid(signal?: AbortSignal): Promise<void> {
    if (this.closed) return Promise.reject(stopping());
    // (by the reader's builder, stillfail-pion)
    const path = join(this.data, "stillfail.db");
    this.legacySaid ??= new RequestedBuilder(this.backfill, { args: ["--builder", "legacy-said", "--db", path] },
      "thread", "legacy said", (thread, cancel) => ({ thread, legacySaid: true, cancel }));
    return this.covered(this.legacySaid.ready([0], signal), signal);
  }

  prepareJobEndedTime(signal?: AbortSignal): Promise<void> {
    if (this.closed) return Promise.reject(stopping());
    const path = join(this.data, "stillfail.db");
    this.jobEndedTime ??= new RequestedBuilder(this.backfill, { args: ["--builder", "session-backfill", "--db", path] },
      "thread", "job ended time", (_thread, cancel) => ({ kind: "job-ended-time", cancel }));
    return this.covered(this.jobEndedTime.ready([0], signal), signal);
  }

  /// Prepare only the requested old chats' letter-message keys, sharing progress and handover with other readers.
  preparePageLetters(threads: readonly number[], signal?: AbortSignal): Promise<void> {
    if (this.closed) return Promise.reject(stopping());
    // (by the reader's builder, stillfail-pion)
    const path = join(this.data, "stillfail.db");
    this.pageLetters ??= new RequestedBuilder(this.backfill, { args: ["--builder", "page-letters", "--db", path] },
      "thread", "old page letters", (thread, cancel) => ({ thread, pageLetters: true, cancel }));
    return this.covered(this.pageLetters.ready(threads, signal), signal);
  }

  /// Prepare the old connection bindings for session reads and auto-archiving together.
  prepareSessionBindings(signal?: AbortSignal): Promise<void> {
    if (this.closed) return Promise.reject(stopping());
    this.sessionBindings ??= new SessionBindingsBuilder(join(this.data, "stillfail.db"), this.backfill);
    return this.covered(this.sessionBindings.readyIndex(signal), signal);
  }

  /// Prepare old pin and keep marks before automatic archiving.
  prepareArchiveMarks(signal?: AbortSignal): Promise<void> {
    if (this.closed) return Promise.reject(stopping());
    this.archiveMarks ??= new ArchiveMarkBuilder(join(this.data, "stillfail.db"), this.backfill);
    return this.covered(this.archiveMarks.readyIndex(signal), signal);
  }

  /// Prepare the jobs of the sessions an archive check is waiting on.
  prepareSessionUpJobs(sessions: readonly string[], signal?: AbortSignal): Promise<void> {
    if (this.closed) return Promise.reject(stopping());
    this.sessionUpJobs ??= new SessionUpJobsBuilder(join(this.data, "stillfail.db"), this.backfill);
    return this.covered(this.sessionUpJobs.ready(sessions, signal), signal);
  }

  /// Prepare old up jobs without holding the reader whose answer asked for it.
  prepareWorkspaceUpJobs(signal?: AbortSignal): Promise<void> {
    if (this.closed) return Promise.reject(stopping());
    this.workspaceUpJobs ??= new WorkspaceUpJobsBuilder(join(this.data, "stillfail.db"), this.backfill);
    return this.covered(this.workspaceUpJobs.ready(["all"], signal), signal);
  }

  /// Prepare a requested own chat's first member after handover, sharing and cancelling its bounded batches.
  prepareJobNameFirst(owner: string, thread: number, signal?: AbortSignal): Promise<void> {
    if (this.closed) return Promise.reject(stopping());
    this.jobNameFirst ??= new JobNameFirstBuilder(join(this.data, "stillfail.db"), this.backfill);
    return this.covered(this.jobNameFirst.ready([JSON.stringify([owner, thread])], signal), signal);
  }

  /// Prepare only old threads whose widget sources a delivery needs.
  prepareWidgetSources(threads: readonly number[], signal?: AbortSignal): Promise<void> {
    if (this.closed) return Promise.reject(stopping());
    this.widgetSources ??= new WidgetSourcesBuilder(join(this.data, "stillfail.db"), this.backfill);
    return this.covered(this.widgetSources.ready(threads, signal), signal);
  }

  /// Prepare old card posts requested by a read; concurrent reads share this work.
  prepareCardPosts(threads: readonly number[], signal?: AbortSignal): Promise<void> {
    if (this.closed) return Promise.reject(stopping());
    this.cardPosts ??= new CardPostsBuilder(join(this.data, "stillfail.db"), this.backfill);
    return this.covered(this.cardPosts.ready(threads, signal), signal);
  }

  /// Prepare only the old closed cards requested by the read.
  prepareClosedCards(threads: readonly number[], signal?: AbortSignal): Promise<void> {
    if (this.closed) return Promise.reject(stopping());
    this.closedCards ??= new ClosedCardsBuilder(join(this.data, "stillfail.db"), this.backfill);
    return this.covered(this.closedCards.ready(threads, signal), signal);
  }

  /// Prepare only the old people-time lookups requested by the read.
  preparePeopleSince(threads: readonly number[], signal?: AbortSignal): Promise<void> {
    if (this.closed) return Promise.reject(stopping());
    this.peopleSince ??= new PeopleSinceBuilder(join(this.data,"stillfail.db"),this.backfill);
    return this.covered(this.peopleSince.ready(threads,signal),signal);
  }

  /// Prepare the sessions needed to choose a chat's copy destinations.
  prepareCcSessions(sessions: readonly string[], signal?: AbortSignal): Promise<void> {
    if (this.closed) return Promise.reject(stopping());
    this.ccIndex ??= new CcIndexBuilder(join(this.data, "stillfail.db"), this.backfill);
    return this.covered(this.ccIndex.ready(sessions, signal), signal);
  }

  /// Prepare the ordered chat names for only the sessions a caller needs.
  prepareSessionChatNames(sessions: readonly string[], signal?: AbortSignal): Promise<void> {
    if (this.closed) return Promise.reject(stopping());
    this.ccIndex ??= new CcIndexBuilder(join(this.data, "stillfail.db"), this.backfill);
    return this.covered(this.ccIndex.readyNames(sessions, signal), signal);
  }

  /// Prepare the latest conversation for only the old sessions a caller needs.
  prepareLatestThreads(sessions: readonly string[], signal?: AbortSignal): Promise<void> {
    if (this.closed) return Promise.reject(stopping());
    this.ccIndex ??= new CcIndexBuilder(join(this.data, "stillfail.db"), this.backfill);
    return this.covered(this.ccIndex.readyLatest(sessions, signal), signal);
  }

  private async saidRead(op: string, args: unknown, lang: Ask["lang"], told: boolean, background: boolean, signal?: AbortSignal, onTag?: (tag: string) => void): Promise<Text> {
    while (!this.closed) {
      try { return await this.enqueue(op, args, lang, told, op === CHECKPOINT, background, signal, onTag); }
      catch (error) {
        if (!(error instanceof HttpError)) throw error;
        if (error.message === LEGACY_EDITS_PENDING) {
          await this.prepareLegacyEdits(signal);
          continue;
        }
        if (error.message === LEGACY_SAID_PENDING) {
          await this.prepareLegacySaid(signal);
          continue;
        }
        if (error.message === JOB_ENDED_TIME_PENDING) {
          await this.prepareJobEndedTime(signal);
          continue;
        }
        if (error.message.startsWith(CLOUD_CHAT_PENDING) && this.cloudBack !== null) {
          let threads: unknown;
          try { threads = JSON.parse(error.message.slice(CLOUD_CHAT_PENDING.length)); } catch { throw error; }
          if (!Array.isArray(threads) || threads.length === 0 || !threads.every((t) => Number.isSafeInteger(t))) throw error;
          await this.cloudBack.chats(threads as number[], signal);
          continue;
        }
        if (error.message.startsWith(CLOUD_TRANSCRIPTS_PENDING) && this.cloudBack !== null) {
          let sessions: unknown;
          try { sessions = JSON.parse(error.message.slice(CLOUD_TRANSCRIPTS_PENDING.length)); } catch { throw error; }
          if (!Array.isArray(sessions) || sessions.length === 0 || !sessions.every((key) => typeof key === "string")) throw error;
          await this.cloudBack.transcripts(sessions as string[], signal);
          continue;
        }
        if (error.message.startsWith(PAGE_LETTER_PENDING)) {
          let threads: unknown;
          try { threads = JSON.parse(error.message.slice(PAGE_LETTER_PENDING.length)); } catch { throw error; }
          if (!Array.isArray(threads) || threads.length === 0 || !threads.every(Number.isSafeInteger)) throw error;
          await this.preparePageLetters(threads, signal);
          continue;
        }
        if (error.message.startsWith(LAST_MESSAGE_PENDING)) {
          let threads: unknown;
          try { threads = JSON.parse(error.message.slice(LAST_MESSAGE_PENDING.length)); } catch { throw error; }
          if (!Array.isArray(threads) || threads.length === 0 || !threads.every(Number.isSafeInteger)) throw error;
          await this.prepareArchiveLast(threads, signal);
          continue;
        }
        if (error.message === SESSION_BINDINGS_PENDING) {
          await this.prepareSessionBindings(signal);
          continue;
        }
        if (error.message.startsWith(CC_SESSIONS_PENDING)) {
          let sessions: unknown;
          try { sessions = JSON.parse(error.message.slice(CC_SESSIONS_PENDING.length)); } catch { throw error; }
          if (!Array.isArray(sessions) || sessions.length === 0 || !sessions.every((key) => typeof key === "string")) throw error;
          await this.prepareCcSessions(sessions, signal);
          continue;
        }
        if (error.message.startsWith(JOB_NAME_FIRST_PENDING)) {
          let key: unknown;
          try { key = JSON.parse(error.message.slice(JOB_NAME_FIRST_PENDING.length)); } catch { throw error; }
          if (!Array.isArray(key) || key.length !== 2 || typeof key[0] !== "string" || !Number.isSafeInteger(key[1])) throw error;
          await this.prepareJobNameFirst(key[0], key[1], signal);
          continue;
        }
        if (error.message.startsWith(CARD_POSTS_PENDING)) {
          let threads: unknown;
          try { threads = JSON.parse(error.message.slice(CARD_POSTS_PENDING.length)); } catch { throw error; }
          if (!Array.isArray(threads) || threads.length === 0 || !threads.every(Number.isSafeInteger)) throw error;
          await this.prepareCardPosts(threads, signal);
          continue;
        }
        if (error.message.startsWith(CLOSED_CARDS_PENDING)) {
          let threads: unknown;
          try { threads = JSON.parse(error.message.slice(CLOSED_CARDS_PENDING.length)); } catch { throw error; }
          if (!Array.isArray(threads) || threads.length === 0 || !threads.every(Number.isSafeInteger)) throw error;
          await this.prepareClosedCards(threads, signal);
          continue;
        }
        if (error.message.startsWith(PEOPLE_TIME_PENDING)) {
          let threads: unknown;
          try { threads = JSON.parse(error.message.slice(PEOPLE_TIME_PENDING.length)); } catch { throw error; }
          if (!Array.isArray(threads) || threads.length === 0 || !threads.every(Number.isSafeInteger)) throw error;
          await this.preparePeopleSince(threads,signal);
          continue;
        }
        if (error.message.startsWith(TURN_COUNT_PENDING)) {
          let sessions: unknown;
          try { sessions = JSON.parse(error.message.slice(TURN_COUNT_PENDING.length)); } catch { throw error; }
          if (!Array.isArray(sessions) || sessions.length === 0 || !sessions.every((key) => typeof key === "string")) throw error;
          this.turns ??= new TurnBuilder(join(this.data, "stillfail.db"), this.backfill);
          await this.covered(this.turns.ready(sessions, signal), signal);
          continue;
        }
        if (!error.message.startsWith(SAID_PENDING)) throw error;
        let threads: unknown;
        try { threads = JSON.parse(error.message.slice(SAID_PENDING.length)); } catch { throw error; }
        if (!Array.isArray(threads) || threads.length === 0 || !threads.every(Number.isSafeInteger)) throw error;
        await this.prepareSaid(threads, signal);
      }
    }
    throw stopping();
  }

  private async covered(check: Promise<void>, signal?: AbortSignal): Promise<void> {
    try {
      if (!signal) await check;
      else await new Promise<void>((resolve, reject) => {
        const abort = () => { signal.removeEventListener("abort", abort); reject(cancelled()); };
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
        check.then(() => { signal.removeEventListener("abort", abort); resolve(); }, (error) => { signal.removeEventListener("abort", abort); reject(error); });
      });
    }
    catch (error) {
      if (error instanceof HttpError && error.message === "read cancelled") throw error;
      if (this.closed) throw stopping();
      throw new HttpError(503, (error as Error).message);
    }
  }

  private async usageRead(args: unknown, lang: Ask["lang"], told: boolean, signal?: AbortSignal): Promise<Text> {
    const viewer = (args as { viewer?: InWorkspace | null } | null)?.viewer ?? null;
    const history = (args as { history?: unknown } | null)?.history === true;
    while (!this.closed) {
      try {
        return await this.enqueue("usage", args, lang, told, false, false, signal);
      } catch (error) {
        if (error instanceof HttpError && error.message === USAGE_CHATS_PENDING && history) {
          this.startUsageIndex();
          await this.covered(this.minutes!.readyChats(viewer), signal);
          continue;
        }
        if (!(error instanceof HttpError) || error.message !== REMOTE_RUNS_PENDING) throw error;
        this.startUsageIndex();
        await this.covered(this.minutes!.readyRemote(), signal);
      }
    }
    throw stopping();
  }

  /// What the program reads of usage is kept as it is written (store/usage-15m.ts): nothing to wait for.
  private async outflowUsageRead(args: unknown, lang: Ask["lang"], told: boolean, background: boolean, signal?: AbortSignal): Promise<Text> {
    return await this.enqueue("outflowUsage", args, lang, told, false, background, signal);
  }

  private async outflowChatsRead(args: unknown, lang: Ask["lang"], told: boolean, background: boolean, signal?: AbortSignal): Promise<Text> {
    const ws = (args as { ws?: InWorkspace } | null)?.ws;
    const viewer: InWorkspace = ws !== null && typeof ws === "object" && typeof ws.workspace === "string"
      ? { workspace: ws.workspace, home: ws.home === true } : { workspace: "\u0000home", home: true };
    while (!this.closed) {
      try { return await this.enqueue("outflowChats", args, lang, told, false, background, signal); }
      catch (error) {
        if (!(error instanceof HttpError) || error.message !== OUTFLOW_CHATS_PENDING) throw error;
        this.outflowChats ??= new OutflowChatIndex(join(this.data, "stillfail.db"), this.backfill);
        await this.covered(this.outflowChats.ready(viewer, signal), signal);
      }
    }
    throw stopping();
  }

  private async recentChatRead(args: unknown, lang: Ask["lang"], told: boolean, signal?: AbortSignal): Promise<Text> {
    const a = args as { ws?: unknown; home?: unknown } | null;
    const ws = a?.ws, home = a?.home;
    if ((ws !== null && typeof ws !== "string") || (home !== null && typeof home !== "string"))
      throw new HttpError(400, "invalid recent chat scope");
    while (!this.closed) {
      try { return await this.saidRead("recentChatList", args, lang, told, false, signal); }
      catch (error) {
        if (!(error instanceof HttpError) || error.message !== RECENT_CHAT_PENDING) throw error;
        this.recentChats ??= new RecentChatBuilder(join(this.data, "stillfail.db"), this.backfill);
        await this.covered(this.recentChats.readyScope({ ws, home }, signal), signal);
      }
    }
    throw stopping();
  }

  private async sessionListRead(args: unknown, lang: Ask["lang"], told: boolean, background: boolean, signal?: AbortSignal): Promise<Text> {
    while (!this.closed) {
      try { return await this.saidRead("sessions", args, lang, told, background, signal); }
      catch (error) {
        if (!(error instanceof HttpError) || error.message !== SESSION_LIST_PENDING) throw error;
        this.sessionList ??= new SessionListBuilder(join(this.data, "stillfail.db"), this.backfill);
        await this.covered(this.sessionList.readyIndex(signal), signal);
      }
    }
    throw stopping();
  }

  /// `first`: before the reads waiting (CHECKPOINT).
  private enqueue(op: string, args: unknown, lang: Ask["lang"], told: boolean, first = false, background = false, signal?: AbortSignal, onTag?: (tag: string) => void): Promise<Text> {
    if (this.closed) return Promise.reject(stopping());
    if (signal?.aborted) return Promise.reject(cancelled());
    const tail = op === TAIL_READ;
    const place = PLACE_OPS.has(op);
    const history = this.mbReader !== null && HISTORY.has(op);
    if (this.mbReader !== null && op !== CHECKPOINT && !tail && !place && !history && !MOVED.has(op)) return Promise.reject(new HttpError(500, `no read ${op}`));
    // (a test's reference: on the lines of before, what is told on its own, the pages', the tail's, the places', the rest)
    const line = op === CHECKPOINT ? this.log : tail ? this.tail : place ? this.places : history ? this.pages : this.mbReader !== null ? this.moved : told ? this.told : PAGES.has(op) ? this.pages : this.asked;
    // A session's history read where it was read before: that reader keeps where its reading stands in memory, another
    // reads it from disk (read/transcripts.ts).
    const session = (op === "timeline" || op === "transcriptState") && typeof (args as { key?: unknown })?.key === "string" ? (args as { key: string }).key : null;
    const home = session !== null ? this.homes.get(session) : undefined;
    const argLang = (args as { lang?: unknown })?.lang;
    const given = history || tail || op === CHECKPOINT || this.mbReader === null ? args
      : MACHINE.has(op) ? { ...(args as object), ...(typeof argLang === "string" ? { lang: installerLang(langOf(argLang)) } : {}), roots: machineRoots() }
      : op === "sessionPlace" ? placeOf(args)
      // (what of a list changed: the list read as its own read is, given its words; test/reference/digest.ts `changedOf`)
      : op === "changed" && WORDED.has((args as { op?: string }).op ?? "") ? changedOf(args, lang)
      : WORDED.has(op) ? { ...(args as object), words: wordsIn(op, lang), now: wall.now() }
      : args;
    const ask: Ask = { id: this.next++, op, args: given, lang: this.mbReader !== null ? installerLang(lang) : lang };
    return new Promise((resolve, reject) => {
      let finished = false;
      const done = () => { finished = true; signal?.removeEventListener("abort", abort); };
      const asked: Asked = {
        ask, priority: background ? "bulk" : priority(ask), session, home: home !== undefined && line.slots.includes(home) ? home : null, background, at: wall.now(), took: 0,
        ...(onTag ? { onTag } : {}),
        resolve: (text) => { if (!finished) { done(); resolve(text); } },
        reject: (error) => { if (!finished) { done(); reject(error); } },
      };
      const abort = () => {
        if (finished) return;
        const at = line.waiting.indexOf(asked);
        if (at >= 0) line.waiting.splice(at, 1);
        else {
          const slot = line.slots.find((s) => s.held === asked);
          if (slot) { slot.retiring = true; void slot.worker.terminate(); }
        }
        asked.reject(cancelled());
        if (at >= 0) this.pump(line);
      };
      signal?.addEventListener("abort", abort, { once: true });
      if (first) line.waiting.unshift(asked);
      else line.waiting.push(asked);
      this.pump(line);
    });
  }

  /// Reads in line go to its readers free, the first first (a session's history to its home reader when that one is
  /// free). Where room is reserved (`room`): with three readers or more, three-tier isolation caps `bulk` at `size - 2`
  /// and `bulk + bounded` at `size - 1`, leaving one slot strictly for `interactive` reads; with two readers, `bulk` is
  /// capped at 1 while `bounded` may borrow the second slot and `interactive` always preempts queued reads.
  private pump(line: Line) {
    if (this.closed) return;
    while (line.waiting.length > 0) {
      const bulkHeld = line.slots.filter((s) => s.held?.priority === "bulk" && !s.held.background).length;
      const nonInteractiveHeld = line.slots.filter((s) => s.held !== null && s.held.priority !== "interactive").length;
      const bulkCap = !line.room || line.size <= 1 ? line.size : line.size >= 3 ? line.size - 2 : line.size - 1;
      const boundedCap = !line.room || line.size <= 2 ? line.size : line.size - 1;
      const allowBulk = bulkHeld < bulkCap && nonInteractiveHeld < boundedCap;
      const allowBounded = nonInteractiveHeld < boundedCap;
      // A background read only when no other waits, none of its kind is being read, and a reader is left beside it.
      const anyForeground = line.waiting.some((a) => !a.background);
      const free = line.slots.filter((s) => s.held === null).length + (line.size - line.slots.length);
      const resting = line.rested !== undefined && wall.now() < line.rested;
      const behind = anyForeground || resting || line.slots.some((s) => s.held?.background === true) || (free < 2 && line.size > 1) ? -1 : line.waiting.findIndex((a) => a.background);
      // (a background read of a kind someone waits on, a batch's chat, is a background read: one at a time, after a rest)
      const first = line.waiting.findIndex((a) => !a.background && a.priority === "interactive");
      // When size >= 3, bulk is capped at size - 2 and bulk+bounded at size - 1, keeping one slot strictly for
      // interactive reads. When size === 2, bulk is capped at 1 while bounded may still borrow the second slot.
      const foreground = line.waiting.findIndex((a) => !a.background && (
        a.priority === "interactive"
        || (a.priority === "bounded" && allowBounded)
        || (a.priority === "bulk" && allowBulk)
      ));
      const at = first >= 0 ? first : foreground >= 0 ? foreground : behind;
      if (at < 0) {
        // A background read waiting while the line rests: looked at again once it has, however early a timer fires
        // (one armed for as long as the read took woke a moment before it was over, the read left waiting for good).
        if (resting && line.wake === undefined && line.waiting.some((a) => a.background)) {
          line.wake = wall.after(Math.max(1, line.rested! - wall.now()), () => {
            line.wake = undefined;
            this.pump(line);
          });
        }
        break;
      }
      const asked = line.waiting[at]!;
      const home = asked.home !== null && asked.home.held === null && line.slots.includes(asked.home) ? asked.home : null;
      let slot: Slot | null = home ?? line.slots.find((s) => s.held === null) ?? null;
      if (slot === null && line.slots.length < line.size) {
        const started = this.start(line);
        if ("error" in started) {
          // Never throw uncaught inside exit/timer/pump callbacks.
          // If any non-retiring busy slot exists on this line, leave queued waiters in the queue so the busy
          // slot can take them once free (or retire on mismatch and reject cleanly then).
          if (line.slots.some((s) => !s.retiring)) break;
          line.waiting.splice(at, 1);
          asked.reject(new HttpError(500, started.error.message));
          for (const w of line.waiting.splice(0)) w.reject(new HttpError(500, started.error.message));
          break;
        }
        slot = started.slot;
      }
      if (slot === null) break;
      line.waiting.splice(at, 1);
      this.give(slot, asked);
    }
    for (const slot of line.slots) if (slot.held === null) this.letGoLater(slot, line);
  }

  private give(slot: Slot, asked: Asked) {
    slot.idle?.();
    slot.idle = undefined;
    slot.held = asked;
    asked.took = wall.now();
    asked.givenMono = wall.mono();
    if (asked.session !== null) {
      // Where its reading will stand.
      this.homes.delete(asked.session);
      this.homes.set(asked.session, slot);
      while (this.homes.size > HOMES) this.homes.delete(this.homes.keys().next().value!);
    }
    if (!(slot.worker instanceof MbReader)) {
      asked.ask.names = [...this.names];
      asked.ask.processes = [...this.processes()];
      asked.ask.clientKeys = [...this.clientKeys()];
    } else if (!ARGS_ONLY.has(asked.ask.op) && asked.ask.op !== CHECKPOINT && asked.ask.op !== "meter") {
      // (the program keeps what it was given: each map whole the first time, then only what changed, none if nothing did)
      const now: Known = { names: this.names, processes: this.processes(), clientKeys: this.clientKeys() };
      const held = slot.known;
      if (held === undefined) {
        slot.known = { names: new Map(now.names), processes: new Map(now.processes), clientKeys: new Map(now.clientKeys) };
        for (const k of KNOWN_FIELDS) asked.ask[k] = [...now[k]];
      } else {
        for (const k of KNOWN_FIELDS) {
          const delta = changesTo(held[k], now[k]);
          if (delta === null) {
            held[k] = new Map(now[k]);
            asked.ask[k] = [...now[k]];
          } else if (delta.length > 0) asked.ask[`${k}Delta`] = delta;
        }
      }
    }
    // (the reader's prices are the catalog's as well: read/usage.ts `price`)
    const current = catalog();
    if (slot.catalogVersion !== current.version) {
      asked.ask.catalog = current.models;
      slot.catalogVersion = current.version;
    }
    this.onGive?.(asked.ask);
    slot.worker.postMessage(asked.ask);
    // A synchronous reference reader may already have answered and been given the next ask.
    if (slot.held === asked) asked.giveToPostMs = wall.mono() - asked.givenMono;
  }

  /// Told each ask as it goes to a reader, for a test's scale gate alone (test/scale-reads.test.ts: what crosses to the
  /// reader for one read, which grows with the station where it carries what Node keeps of every session).
  onGive?: (ask: Ask) => void;

  /// The store changed: what its log (the WAL) holds is written into the database shortly, by a reader (stillfail-pion
  /// `checkpoint`), one at a time, at most once a CHECKPOINT_MS. The main thread does not (store.ts): there it held
  /// every device while it reached the disk.
  checkpointSoon() {
    if (this.closed) return;
    this.inFlightOpenJobs.clear();
    this.inFlightThreads.clear();
    if (this.checkpointing) return void (this.again = true);
    this.checkpointing = true;
    this.again = false;
    wall.after(CHECKPOINT_MS, () => {
      if (this.closed) return;
      this.read(CHECKPOINT, {}, "en")
        .catch((error) => log.warn("readers", "the database's log not written into it", { error: (error as Error).message }))
        .finally(() => {
          this.checkpointing = false;
          if (this.again) this.checkpointSoon();
        });
    });
  }

  /// What answers nothing now let go at once, not after IDLE_MS (the station short of memory: ops/self-memory.ts): each
  /// reader with no read held or waiting (but for a test's reference threads `kept`: those a read waits seconds for to
  /// start, where the program's start takes milliseconds), each builder of old state nobody waits
  /// on (RequestedBuilder `trimIdle`), the usage checker, and what `onTrim` gave. A read under way is never stopped. How
  /// many were let go.
  trimIdle(): number {
    if (this.closed) return 0;
    let trimmed = 0;
    let trimmedMoved = false;
    for (const line of this.mbReader !== null ? [this.asked, this.told, this.pages, this.tail, this.places, this.log, this.moved] : [this.pages, this.tail, this.places, this.log, this.moved]) {
      if (line.waiting.length > 0) continue;
      for (const slot of line.slots.filter((s) => s.held === null && !s.retiring)) {
        slot.idle?.();
        slot.idle = undefined;
        slot.retiring = true;
        // (out of its line at once: no read is given it as it ends)
        line.slots = line.slots.filter((s) => s !== slot);
        void slot.worker.terminate();
        trimmed++;
        if (line === this.moved) trimmedMoved = true;
      }
    }
    if (trimmedMoved) this.settleWarmWaiters();
    const builders = [this.said, this.archiveLast, this.legacyEdits, this.legacySaid, this.jobEndedTime, this.pageLetters, this.turns, this.recentChats, this.sessionList,
      this.sessionBindings, this.archiveMarks, this.sessionUpJobs, this.workspaceUpJobs, this.jobNameFirst, this.widgetSources, this.cardPosts,
      this.closedCards, this.peopleSince, this.ccIndex];
    for (const b of builders) if (b?.trimIdle()) trimmed++;
    trimmed += this.minutes?.trimIdle() ?? 0;
    for (const trim of this.trims) {
      try { trimmed += trim(); }
      catch (error) { log.warn("readers", "letting go of what answers nothing failed", { error: (error as Error).message }); }
    }
    return trimmed;
  }

  /// The log written into the database waiting a while for the readers, and its file cut (stillfail-pion `checkpoint`'s
  /// `hard`): it grew past its bound (ops/storage.ts `walCheckpoint`). What SQLite answered.
  async checkpointHard(): Promise<unknown> {
    return JSON.parse(await this.read(CHECKPOINT, { hard: true }, "en"));
  }

  /// Each running reader's JS heap in use, in bytes (for the memory log).
  heaps(): Promise<number[]> {
    return Promise.all([...this.asked.slots, ...this.told.slots, ...this.log.slots, ...this.pages.slots, ...this.tail.slots, ...this.places.slots, ...this.moved.slots].map((s) => s.worker.getHeapStatistics().then((h) => h.used_heap_size, () => 0)));
  }

  close() {
    this.closed = true;
    this.settleWarmWaiters();
    this.inFlightOpenJobs.clear();
    this.inFlightThreads.clear();
    this.inFlightTimeline.clear();
    this.inFlightSessionPlace.clear();
    if (this.minutes !== null) void this.minutes.close();
    if (this.outflowChats !== null) void this.outflowChats.close();
    if (this.said !== null) void this.said.close();
    if (this.archiveLast !== null) void this.archiveLast.close();
    if (this.legacyEdits !== null) void this.legacyEdits.close();
    if (this.legacySaid !== null) void this.legacySaid.close();
    if (this.jobEndedTime !== null) void this.jobEndedTime.close();
    if (this.pageLetters !== null) void this.pageLetters.close();
    if (this.turns !== null) void this.turns.close();
    if (this.recentChats !== null) void this.recentChats.close();
    if (this.sessionList !== null) void this.sessionList.close();
    if (this.sessionBindings !== null) void this.sessionBindings.close();
    if (this.archiveMarks !== null) void this.archiveMarks.close();
    if (this.sessionUpJobs !== null) void this.sessionUpJobs.close();
    if (this.workspaceUpJobs !== null) void this.workspaceUpJobs.close();
    if (this.jobNameFirst !== null) void this.jobNameFirst.close();
    if (this.widgetSources !== null) void this.widgetSources.close();
    if (this.cardPosts !== null) void this.cardPosts.close();
    if (this.closedCards !== null) void this.closedCards.close();
    if (this.peopleSince !== null) void this.peopleSince.close();
    if (this.ccIndex !== null) void this.ccIndex.close();
    for (const line of [this.asked, this.told, this.log, this.pages, this.tail, this.places, this.moved]) {
      for (const asked of line.waiting.splice(0)) asked.reject(stopping());
      for (const { worker } of line.slots) void worker.terminate();
    }
  }
}
