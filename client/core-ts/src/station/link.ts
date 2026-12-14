// A station's link: its `/admin/api/events` stream, held open for as long as the station is reached, and opened again
// with backoff when it drops (rule 6). Every station of every workspace an account reaches has one.
//
// This is the way to a station only: when its stream is opened, tried again, or taken over by another that follows
// something else. What comes on it and what is read as it opens is the sync's (sync.ts), told here as `Told`: a stream
// opens either afresh (nothing says what the device missed: the station is read again) or going on from where the
// device was in the station's log of events (cursor.ts: what changed meanwhile is told first).
import { type OwnHeld, type RowsMemo, rowsMemo } from "./rows-made.ts";
import type { SharedMarkKind } from "../db/chats.ts";
import { record, recordInbound, recording, said, stationTag } from "../record.ts";
import { Deferred, Effect, type Fiber } from "effect";
import type { Inner } from "../core.ts";
import { HEARD_FLUSH_MS } from "../data.ts";
import { CoreError, asCoreError } from "../error.ts";
import { t } from "../i18n.ts";
import { encode } from "../ops.ts";
import { Kind, type SpanContext } from "../trace.ts";
import { laterSleep, type Scoped } from "../runtime.ts";
import { equal, get, isObject, parseJson } from "../util.ts";
import { GONE, NETWORK, type Wake } from "../wake.ts";
import { ofAddress } from "../workspace.ts";
import { StationAddr } from "./addr.ts";
import { Back, BACK_AWAY_MS, BACK_WATCH_MS } from "./back.ts";
import { coalesced } from "./burst.ts";
import { Cursor, upTo } from "./cursor.ts";
import { type Keeper, Memory } from "./memory.ts";
import { LIVE_RATES, HEAD, REPLAY_END, RESUMED, type Requests } from "./requests.ts";
import { BUILD_HEADER } from "./oldest.ts";
import { SseParser } from "../sse.ts";
import { replyHeader } from "./wire.ts";
import { placeStationBack } from "../choose-place.ts";

/// How long a failed or ended stream waits before it is opened again; a station not reached is tried again at
/// RECONNECT_MS, doubling up to RECONNECT_MAX_MS.
export const RECONNECT_MS = 2_000;
export const RECONNECT_MAX_MS = 60_000;
/// A station not reached that still.fail cloud says is not online is tried again this seldom, and at once when it says it
/// is back (or the UI comes back): tried every minute, an unreachable station took a phone some 50 dials an hour, each
/// waiting 10 s for nothing.
export const OFFLINE_RETRY_MS = 10 * 60_000;
/// How many tries in a row a station that was up may miss before it is taken for down.
export const MISSES = 3;
/// A station not reached this many tries in a row (some ten minutes of trying) is tried as seldom as one the cloud says
/// is not online, though it says it is: one too old to take this client's access, or one that lost its relay, was
/// dialled by every client about once a minute, some 1,600 dials a day for one such station.
export const LONG_MISSES = 12;
export const LINK_KEY = "link";
/// Local epoch seconds of the last successful contact, kept beside the other observations of this station.
export const LAST_SEEN = "lastSeen";
/// Periodic SQLite cadence for `LAST_SEEN` while online (disconnect and shutdown flush immediately).
export const LAST_SEEN_KEEP_MS = 10 * 60_000;
/// Where cores before kept a station's last host sample (`host/<address>`): its memory keeps it now (memory.ts).
export const HOST_KEY = "host";
/// A job's log as its station said it, its last `lines` lines (the `jobLog` topic), in the link's memory, with the
/// number its first line has (log-lines.ts `Logged`); the most kept of a station's (one opened since its job's).
export const LOG_KEY = "jobLog\n";
export const logKey = (job: string, lines: number) => `${LOG_KEY}${job}\n${lines}`;
export const LOGS_KEPT = 40;
/// The agents' memory on the station as it answered GET /memory last (the `memory` topic), in the link's memory.
export const MEMORY = "agentMemory";
/// The workspace's presets on the station as it answered GET /presets last (the `presets` topic), in the link's memory.
export const PRESETS = "presets";
import type { PaceCompact } from "./pace-codec.ts";

export type PaceLinkState = {
  loaded: boolean;
  value: unknown;
  compact: PaceCompact | null;
  etag: string;
  rev: string;
  fromHour: number;
  maxHour: number;
  maxQuarter: number;
  prefixKey: string;
  prefixSha: string;
  lastOkAt: number | null;
  nowAt: number | null;
  lastWrittenAt: number | null;
  dirty: boolean;
  writeDue: boolean;
  writeTurn: number;
  swrPending: boolean;
  swrTurn: number;
  hasLegacy: boolean;
};

/// Its accounts' last hours as it answered GET /profiles/pace last (the `profilePace` topic), persisted in `profile_pace`.
export const PACE = "profilePace";
/// What a web link in a message is, as the station answered GET /link-preview for it last (the `linkPreview` topic), in
/// the link's memory: the latest few kept (each may carry its page's icon and picture inline).
export const LINK_PREVIEW_KEY = "linkPreview\n";
export const linkPreviewKey = (url: string) => `${LINK_PREVIEW_KEY}${url}`;
export const LINK_PREVIEWS_KEPT = 30;
/// What a file a message names is, as the station answered GET /sessions/:key/peek for it last (the `filePeek` topic),
/// in the link's memory: the latest few kept (a thumbnail inline in some).
export const FILE_PEEK_KEY = "filePeek\n";
export const filePeekKey = (key: string, path: string, line: number | null) => `${FILE_PEEK_KEY}${key}\n${path}\n${line ?? ""}`;
export const FILE_PEEKS_KEPT = 30;
/// One message of a chat, as the station answered GET /threads/:id/entries for it last (the `messagePeek` topic), in the
/// link's memory: the latest few kept.
export const MESSAGE_PEEK_KEY = "messagePeek\n";
export const messagePeekKey = (thread: number, seq: number) => `${MESSAGE_PEEK_KEY}${thread}\n${seq}`;
export const MESSAGE_PEEKS_KEPT = 30;
/// Windowed concurrency and machine resource series (`GET /usage/workload`, the `stationWorkload` topic), persisted
/// in the station memory namespace (`memory\nworkload\n…`) and bounded to the latest 4 windows per station.
export const WORKLOAD_KEY = "workload\n";
export const workloadKey = (from: number, to: number, stepMs: number) => `${WORKLOAD_KEY}${from}\n${to}\n${stepMs}`;
export const WORKLOADS_KEPT = 4;
/// Windows of a station held in memory at least (and every window a page shows), apart from the 4 kept.
export const WORKLOADS_HELD = 8;
/// One chat's row (archived or unlisted), as the station answered GET /chats?archived=1&session=… for it last (the
/// `chatPeek` topic), in the link's memory: the latest few kept.
export const CHAT_PEEK_KEY = "chatPeek\n";
export const chatPeekKey = (session: string) => `${CHAT_PEEK_KEY}${session}`;
export const CHAT_PEEKS_KEPT = 30;
/// A station's streams carry a keepalive every 25 s; one silent this long is on a link that is gone.
export const STREAM_IDLE_MS = 40_000;
/// Overshoot past STREAM_IDLE_MS on an idle sleep that indicates an OS process freeze rather than normal silence.
export const STREAM_FREEZE_SLACK_MS = 3_000;
/// Bounded grace period on a racing wire after waking from an OS freeze or recent wake before dropping a silent stream.
export const POST_FREEZE_IDLE_MS = 8_000;
/// Window after a wake during which a pre-wake stream that breaks reconnects at once instead of waiting RECONNECT_MS.
export const POST_WAKE_HURRY_MS = 10_000;
/// A stream silent past one keepalive (and a little) may be on a link that is gone.
export const STREAM_QUIET_MS = 30_000;
/// A stream that ended before the station's first keepalive could have come on it (25 s) did not show the link can hold
/// one. Such streams in a row that the station was read afresh for, and that heard nothing to go on from (a station from
/// before telling a stream where its log is, a quiet one), wait RECONNECT_MS doubling up to RECONNECT_MAX_MS, as a
/// station not reached does: on a weak link each opened again two seconds later, and each read the whole station again
/// (some dozen reads). Those that can go on from where they were (each then reads only what the chats shown missed) wait
/// up to BRIEF_MAX_MS, and the station answering cuts that short: 60 s of 正在重连 after the link was good again, the
/// agent's replies unshown, cost more than such a reading.
export const STREAM_HELD_MS = 25_000;
/// How long a burst of a stream's events is told before the engine's turn goes to what else came in (a UI's message
/// opening a chat, which then goes first: store.ts `turn`). A frame's time.
export const EVENTS_SLICE_MS = 16;
export const BRIEF_MAX_MS = 8_000;
/// Maximum consecutive brief (< STREAM_HELD_MS) `auth_gen_changed` rotations allowed to reopen immediately at 0 ms
/// without `reconnecting` flicker before falling back to normal reconnect backoff (bounded against feedback loops).
export const AUTH_ROTATE_FAST_MAX = 8;
/// Maximum consecutive brief full-snapshot (`afresh`) `auth_gen_changed` rotations allowed to reopen immediately at 0 ms
/// before entering `costly` exponential backoff.
export const AUTH_ROTATE_COSTLY_MAX = 2;

/// The steps in flight and the phase of a session at work, as its stream says them.
/// `tasks` and `plan`: what it has going in the background (each with since when, on this device's clock) and its
/// checklist, as its station last said them (none from a station from before it says them).
/// `failed`: why its transcript's last read failed (it is read again while shown), till one answers.
/// `told`: how many entries its transcript has as its stream last said, whether or not they are taken here (none: it has
/// not said): steps in flight go on from there, so they are shown only once what is held goes that far.
export type LiveView = { steps: unknown[]; phase: unknown | null; rate: number | null; usage: unknown; loaded: boolean; failed?: string; tasks?: unknown[]; plan?: unknown[]; told?: number };

/// Why a station taken for down is not reached, as far as the device can tell: `network`, still.fail cloud is not
/// reached either (the device's own network, most likely); `station`, the cloud says it is not online; `unreached`, the
/// cloud says it is, and this device does not reach it. A weak network took a phone's stations for down and said each
/// "离线" while they were up (2026-10-23). `lock`: it answered, refusing this device or the workspace's members for a
/// security mode (this device not approved there, or the station not taking that workspace's members yet): its words
/// say why, in place of 离线 (2026-10-23: a station added to another workspace showed only 离线 there). `updating`: it
/// went down while its overview said it was updating itself (the installer hands over to a new process or restarts
/// it), for at most UPDATE_DOWN_MS: an update takes it down for a while and it comes back by itself (2026-10-29: it
/// said only 离线, and people could not tell why). Said from the moment it goes (reconnecting too), and taken for down
/// then (views.ts `down`).
export type DownCause = "network" | "station" | "unreached" | "lock" | "updating";

/// How long a station down while updating is taken to be updating: the station's own limit for an update (updates.ts
/// `stationLimit`), past which it counts the update failed.
export const UPDATE_DOWN_MS = 20 * 60_000;

/// Which side is too old for the other, as a station's link in `error` says once its stream's open was answered 426:
/// `station`, this core finds it older than OLDEST_STATION (oldest.ts `station_too_old`); `app`, the station finds this
/// core older than its OLDEST_CORE (station/src/api/oldest.ts: update the app, or reload the page). Every station
/// answered a stable page so on 2026-11-10 and its list said only 「4 台 station 异常」: nothing said why, or what to do.
/// Absent otherwise.
export type TooOld = "station" | "app";

/// Whether a station's refusal is for a security mode (DownCause `lock`).
export const lockRefusal = (e: { code: string }) => e.code === "lock_unconfirmed" || e.code === "lock_station";

/// What a station says as it ends a device's connection that its lock no longer lets in (station/src/mesh/serve.ts
/// `gone`: the device taken out, or its member).
export const LOCK_ENDED = "lock_unconfirmed";

/// What a station's `/events` stream is opened for beyond the sessions at work (which every station since 0.1.6968
/// follows itself, FOLLOWS): host samples, the jobs' logs, the logins' terminals, and (`spare !== null`, but while a
/// station's rates are shown) only the open sessions' live events.
export type EventsFor = { host: boolean; logs: [string, number][]; logins?: string[]; spare?: string[] | null };

/// The sessions asked for before, beyond those shown, a stream asks again as it opens for one more: going back to a
/// chat just left opens nothing (a session at rest is told nothing, one at work its live events).
export const OPEN_KEPT = 4;
/// The most `open=` a station takes (station/src/api/routes/events.ts).
export const OPEN_MOST = 16;

/// Whether a stream opened for `open` gives what `wants` asks: the same host samples, logs and logins, and the live
/// events of every session `wants` asks (one let go of left on it).
/// Whether a page shows the window `key` (`workloadKey`) of `address` now.
function workloadShown(core: Inner, address: string, key: string): boolean {
  for (const t of core.store.liveTopics()) {
    if (t.topic !== "stationWorkload" || t.station !== address || !core.store.inUse(t)) continue;
    if (workloadKey(t.from as number, t.to as number, t.stepMs as number) === key) return true;
  }
  return false;
}

function covers(open: EventsFor, wants: EventsFor): boolean {
  const spare = open.spare ?? null;
  const asked = wants.spare ?? null;
  if (open.host !== wants.host || !equal(open.logs, wants.logs) || !equal(open.logins ?? [], wants.logins ?? [])) return false;
  if (spare === null || asked === null) return spare === asked;
  if (asked.length === 0) return true;
  if (spare.length <= OPEN_MOST) return asked.every((key) => spare.includes(key));
  const carried = new Set(spare);
  return asked.every((key) => carried.has(key));
}

/// The sessions shown, then of those asked last the latest `OPEN_KEPT` (never past `OPEN_MOST` with those shown).
function openWithKept(shown: string[], recent: string[]): string[] {
  const out = [...new Set(shown)];
  const most = out.length + Math.min(OPEN_KEPT, OPEN_MOST - out.length);
  for (const key of recent) if (out.length < most && !out.includes(key)) out.push(key);
  return out.sort();
}

/// A read of a station's history (sync.ts `#history`): its path, how much of a batch it takes, and what its answer
/// does (and the read after it, as a channel has more to bring).
export type HistoryRead = { path: string; detail?: boolean; apply: (answer: { status: number; body: unknown }, readGen: number, window: { used: boolean }) => HistoryRead | null };

/// Local link diagnostics recorded as `#follow` connects, disconnects and backs off (`Link.diag`).
export type LinkDiag = {
  misses: number;
  slowBackoff: boolean;
  retryAt: number | null;
  retryWaitMs: number | null;
  lastEnd: string | null;
  lastEndAt: number | null;
  lastErrorCode: string | null;
  downAt: number | null;
  cloudDown: boolean;
};

/// What of a station is read only while a page shows it (or a view made of it is watched): sync.ts `SHOWN_BY`.
export type OwedRead = "screens" | "terminals" | "machineLogins";

/// One station's link and what is held of it beyond the records.
/// The streams opened of all links, each numbered by it (`Link.stream`).
let streamsOpened = 0;

/// A batch can put back only reads it took from the front. Release consumed slots as we go.
export class HistoryQueue<T> {
  #head = 0;
  #tail = 0;
  readonly #items = new Map<number, T>();
  get length() { return this.#tail - this.#head; }
  push(item: T) { this.#items.set(this.#tail++, item); }
  take(): T {
    const item = this.#items.get(this.#head)!;
    this.#items.delete(this.#head++);
    return item;
  }
  putBack(items: T[]) {
    for (let i = items.length - 1; i >= 0; i--) this.#items.set(--this.#head, items[i]!);
  }
  snapshot(): T[] {
    const out: T[] = [];
    for (let i = this.#head; i < this.#tail; i++) out.push(this.#items.get(i)!);
    return out;
  }
}

export class HoleProbes {
  readonly #queue = new HistoryQueue<number>();
  readonly #ids = new Set<number>();
  get length() { return this.#queue.length; }
  push(id: number) {
    if (this.#ids.has(id)) return;
    this.#ids.add(id);
    this.#queue.push(id);
  }
  take() {
    const id = this.#queue.take();
    this.#ids.delete(id);
    return id;
  }
}

export class Link {
  readonly address: string;
  readonly addr: StationAddr;
  readonly scoped: Scoped;
  /// How the link is: connecting (with `last`, as it was last time), online, reconnecting, offline, error.
  state: Record<string, unknown> = { state: "connecting" };
  /// Latest local diagnostics of this link's reconnect loop.
  diag: LinkDiag | null = null;
  /// Numbers the streams opened; only the newest reports.
  generation = 0;
  /// The stream open now (or opening), and what it was opened for; the one it replaces, until it is open.
  events: { fiber: Fiber.Fiber<void, never>; wants: EventsFor } | null = null;
  /// The generation of the stream that opened last: one opening (or waiting to try again) is never begun again for a
  /// change; each try asks as it is wanted then, and it is looked at again as it opens (`openEvents`).
  openedGeneration = -1;
  /// How many times a stream of it opened (each one, a stream back in the same reconnect loop too): what a read answered
  /// without what it asked is asked again on the next.
  streamsOpened = 0;
  replaced: Fiber.Fiber<void, never> | null = null;
  /// The sessions shown, the latest first (`OPEN_MOST`): those a stream opened asks again (`openWithKept`).
  recentOpen: string[] = [];
  /// When the open stream last gave anything; null while none is open.
  heard: number | null = null;
  /// Whether the open stream came by the Hub (`via: "hub"`), which keeps it alive by its own WebSocket's pings (the
  /// stream asks `noping=1`): what says whether it lives is the Hub (`wire.hubAlive`), not `heard`. False while none is open.
  viaHub = false;
  /// When its link stopped being online; null while it is (or until it first was).
  down: number | null = null;
  /// When the station last answered a request (2xx); null until one is.
  answered: number | null = null;
  /// Its latest stream, handed over from one still heard or not, numbered as it opened (`streamsOpened`, of every link:
  /// a link made anew never takes a number another had): what it tells again was told before it, and a read sent
  /// while it is the latest hears it (views/lock.ts `personReadSince`). 0 until one opens.
  stream = 0;
  /// Where it is in the station's log of events: what its next stream goes on from (cursor.ts).
  cursor = new Cursor();
  /// The app's last return, while it is followed (back.ts).
  back: Back | null = null;
  /// Latest wake that checks or suspects connections on this link (`#noteWake`), with its monotonic generation and
  /// timestamps so post-freeze idle timers and post-wake reconnects do not race `core.wakes.next`.
  lastWake: Wake | null = null;
  wakeGen = 0;
  wakeAt: number | null = null;
  wakeMonoAt: number | null = null;
  /// Sessions at work as their stream says (steps, phase, rate, usage).
  readonly lives = new Map<string, LiveView>();
  /// Positive output rates from this stream alone. Nothing here survives a disconnect or a new stream.
  readonly rates = new Map<string, number>();
  ratesSupported: boolean | null = null;
  /// Threads whose summaries are read again once a burst of events is over.
  readonly dirty = new Set<number>();
  /// A chat-changed requires a station summary even if a concurrent append accounts for every n.
  readonly changedThreads = new Set<number>();
  /// Unlisted sessions whose detail has been read on this link so stale cached turns reconcile once per connection.
  readonly unlistedRead = new Set<string>();
  flushing = false;
  /// How far each thread's summary goes as it was made here from what was said in it (thread-after.ts): so far, it is
  /// not read again.
  readonly viewed = new Map<number, number>();
  /// Whether it follows jobs' logs on its stream (as it said); null until one is read.
  followsLogs: boolean | null = null;
  /// What a read of a topic failed with while nothing is held of it.
  readonly errors = new Map<string, CoreError>();
  /// What the station said that its pages show beyond the database's tables (its host's figures, its screens, its
  /// logins, jobs' logs…), kept with them (memory.ts).
  readonly memory: Memory;
  /// Whether the usage held is as the station has it: read since it last said its usage changed.
  /// Whether its stream says it reads usage by day (`stillfail-usage-days`): null till a stream of this run opened.
  usageDays: boolean | null = null;
  usageBlocks = false;
  usageMismatch = false;
  usageCurrent = false;
  /// Since the usage held was read: when the earliest call the station recorded since was made, as it said (what is
  /// read again of it, from that day on); null where it said a change without when (all of it), none where it said none.
  usageFrom: number | null | undefined = undefined;
  /// Next `/usage` read must fetch the full 60-day window (set on coverage/baseline mismatch or authGen refresh).
  usageForceWhole = false;
  /// A `/usage` read is already queued in the scheduler for this link.
  usageQueued = false;
  /// Fleet opened and requires `remoteRuns` on the next/re-fetched `/usage` read.
  usageWantRemoteRuns = false;
  /// Whether the currently in-flight `/usage` request asked for `remoteRuns`.
  usageInFlightRemoteRuns = false;
  /// The chat list the station makes once for everyone (`GET /chats?shared=1`, chat-row.ts), by row id (null till read).
  sharedRows: Map<string, Record<string, any>> | null = null;
  /// All row ids currently in the station's shared list (including unchanged rows backed by persisted `chat` + `shared_sidecar`).
  sidecarIds: Set<string> = new Set();
  /// Pending delta from `POST /changed/shared` waiting to be committed by `#made`.
  sharedDelta: { changed: Set<string>; gone: Set<string> } | null = null;
  /// Monotonic sequence for `#sharedWhole` reads so stale in-flight answers (after disconnect/switch/newer snapshot) are discarded.
  sharedReadSeq = 0;
  /// Monotonic dirty counters for in-flight conditional GET (`304`) race protection.
  overviewDirtyGen = 0;
  // Keep the lower bound after confirmation too. Older answers must never replace the new overview.
  moveReadAfter = 0;
  marksDirtyGen = 0;
  sharedDirtyGen = 0;
  /// Conditional validators staged until `#made` commits `shared_meta` / `shared_mark` in one SQLite transaction.
  /// `undefined` preserves existing persisted `sync_tag`, `null` clears it, object writes it atomically.
  pendingSharedTag: { etag: string; scope: string } | null | undefined = undefined;
  pendingMarksTag: { etag: string; scope: string } | null | undefined = undefined;
  /// True while a full `GET /chats?marks=1&own=1` reconciliation is pending so a delta cannot commit under unconfirmed identity.
  marksPending = false;
  /// What its sidebar's rows were last made of (rows-made.ts RowsMemo), so a remake makes again only those that changed.
  readonly rows: RowsMemo = rowsMemo();
  /// Of that list, which row(s) belong to each thread (`thread` or `origin.thread`), kept as its rows are read and told;
  /// and the viewer's own of the marks kept beside them (rows-made.ts OwnHeld, null till read): so that a row is made
  /// by its key, and nothing else is looked at.
  readonly sharedThreads = new Map<number, Set<string>>();
  own: OwnHeld | null = null;
  /// The rows of that list to make again (sync.ts #remake): by their ids, their threads', or all of them (`whole`),
  /// gathered while the remake waits.
  readonly rowsWanted = { ids: new Set<string>(), threads: new Set<number>(), whole: false };
  /// The marks to read again: those of some chats, or all of them (`whole`).
  readonly marksWanted = { sessions: new Set<string>(), threads: new Set<number>(), whole: false };
  /// A read of them waits for the burst of events asking it to end (sync.ts `#marksRead`).
  marksFlushing = false;
  /// Pending single-key / scoped mark updates held in memory until `#made` commits them in the same SQLite transaction
  /// as the re-projected `chat` row(s).
  readonly pendingMarks = new Map<string, { kind: SharedMarkKind; k: string; v: string | null }>();
  readonly pendingScopedMarks = { sessions: new Set<string>(), threads: new Set<number>() };
  /// Whether the archived chats held are as the station has them: read since anything could have changed them.
  archivedCurrent = false;
  /// The archive's pages are being read: what it holds is not all of it yet.
  archiveReading = false;
  /// Why its read stopped short, until it is read again.
  archiveFailed: string | null = null;
  /// Monotonic generation of the active archive pagination sweep; bumped on hide/cancel/restart.
  archiveSweep = 0;
  /// Currently queued or running scheduler key for archive pagination (`<addr> archived…`), to cancel when hidden.
  archiveTask: string | null = null;
  /// Oldest `archived.at` timestamp (ms) already covered by a bounded archive sweep (e.g. `fleet`'s 8-day window).
  archivedFloor: number | null = null;
  /// When the station said it has no POST /changed/<list> (one from before): its lists are read whole a while.
  changesRefused: number | null = null;
  /// Independent no-route flag for POST /changed/shared (only set on 404 "no route ").
  sharedChangesRefused: number | null = null;
  /// Verified station build from the open stream's `stillfail-build` header (null if unknown).
  build: string | null = null;
  /// Compact profile pace state (in-memory view + persisted `profile_pace` ETag/rev/bounds + 60s write/30s SWR state).
  pace: PaceLinkState | null = null;
  /// When the station said it has no POST /batch (one from before): its history is read a request a read a while.
  batchRefused: number | null = null;
  /// What is left of the sweep of its history under way (#history), and what the sweep asked (each read once).
  history = new HistoryQueue<HistoryRead>();
  historyDetails = new HistoryQueue<HistoryRead>();
  /// What is left of the rest of it, brought only while the lane has nothing else to do (#history `idle`).
  idleHistory = new HistoryQueue<HistoryRead>();
  restCursor: Generator<void | "busy", HistoryQueue<HistoryRead>> | null = null;
  /// The rest of the sweep not looked for yet: its workspace was out of view as the sweep was prepared (sync.ts
  /// `#workspaceInView`). Looked for, and brought, once it is in view.
  idleHistoryOwed = false;
  /// Long threads' holes still to look for, a window a turn, as the rest is looked for (sync.ts `#probe`).
  holeProbes = new HoleProbes();
  /// The sweep whose first is all asked (sync.ts `#historyRest`): from then on its rest may go while in view.
  historyFirstDone = 0;
  /// Done as its workspace goes out of view: a batch of the rest under way gives way, what did not come put back.
  idleLeft: Deferred.Deferred<void> | null = null;
  readonly historyAsked = new Set<string>();
  /// Which preparation of a history sweep is newest (an older one may still be yielding).
  historySweep = 0;
  /// Catching up on what changed while the device was away (sync.ts `#catching`): from its stream's opening after it
  /// was, until the threads it found behind have their latest on the device. Before it has looked (`tallied`), what is
  /// behind is not known; null once caught up, or while it is not reached. `epoch` and `boosted` deduplicate
  /// opened-thread priority refreshes within one catching period.
  catching: { epoch: number; tallied: boolean; tallyCaught?: Set<number>; behind: Set<number>; boosted: Set<number> } | null = null;
  catchingEpoch = 0;
  /// Whether its open jobs' list was answered on this link (sync.ts `#read` of `jobs`): only then is a job it has not
  /// one it has none of (topics.ts `job`: gone), not one still to come.
  jobsRead = false;
  /// Jobs whose cards are being read, none of them held (sync.ts `jobUnheld`).
  readonly jobsAsked = new Set<string>();
  /// What no log of the station's events keeps (its screens, terminals, logins) and was not read as the stream opened,
  /// nothing showing it then: read once something does (sync.ts `owedShown`). `wanted`: asked for before its stream
  /// opened (a login card made before it): read as it opens.
  readonly owed = new Set<OwedRead>();
  readonly wanted = new Set<OwedRead>();
  /// Its last host reading is not one this core can read (a station newer than the app).
  hostUnreadable = false;

  constructor(address: string, addr: StationAddr, scoped: Scoped, memory: Memory = new Memory()) {
    this.address = address;
    this.addr = addr;
    this.scoped = scoped;
    this.memory = memory;
  }
}

/// What the links tell the sync, and ask it.
export type Told = {
  /// What a station's stream is wanted for beyond the sessions at work: what a UI shows of it.
  wanted(address: string): EventsFor;
  /// A stream opened with nothing saying what the device missed (the first, one that could not go on from where the
  /// device was, or one that said so after it opened: `missed`): what the station holds is read again.
  afresh(address: string, ctx: SpanContext | null): void;
  /// A stream opened going on from where the device was. `away`: it came back after the one before it went, as against
  /// taking over from one still heard; `restored`: where the device was is as a core before this one wrote it down.
  goesOn(address: string, how: { away: boolean; restored: boolean }): void;
  /// An event of a stream. `again`: told again as the stream resumed (what came while the device was not on it), not
  /// as it happened.
  event(address: string, name: string, raw: string, again: boolean, streamReadGen?: number): void;
  /// What a stream that went on was told first is in (the station tells what was missed as it joins, in the same turn).
  toldMissed(address: string): void;
  /// Its link, its last contact while the stream is down, or its last host figures changed.
  changed(address: string, what: "link" | "host" | "lastSeen"): void;
  ratesOpened(address: string, supported: boolean): void;
  /// A station is no longer linked.
  gone(address: string): void;
  /// Whether the stations of `workspace` are linked now (all unless the device follows only the ones in view).
  links(workspace: string): boolean;
  /// Whether the stations of `workspace`, linked, wait `OTHER_WORKSPACE_DELAY_MS` before they are dialed: another
  /// workspace is in view (or was last open), so its stations have the device's network first.
  later(workspace: string): boolean;
  /// Until the workspace in view had its first round: no page waits on the store, and each of its stations linked is
  /// reached and knows what it is behind on (or is found down). Told by the links changing, never polled; its callers
  /// bound it (`OTHER_WORKSPACE_MOST_MS`).
  inViewFirst(): Effect.Effect<void>;
  freshTry?(address: string): void;
  freshBackoff?(address: string, waitMs: number, seldom: boolean): void;
  freshHeard?(address: string): void;
  freshOpening?(address: string): void;
  freshOpened?(address: string, resumed: boolean, via: string | null): void;
};

/// How long the stations of a workspace not in view wait to be dialed while those of the one in view are: a device
/// following every workspace dialed some 16 stations at once as it started, those not shown taking the relay's
/// bandwidth from the ones shown. Switched to, a workspace's wait ends at once (`Links.reconcile`).
export const OTHER_WORKSPACE_DELAY_MS = 3_000;
/// The longest the stations of a workspace not in view wait behind the one in view (`Told.inViewFirst`): past it they
/// are dialed whatever the one in view is doing (a station of it that neither answers nor is found down for long). On an
/// Android phone they were dialed 3 s after the 7 stations in view while those were still reading their lists, 8 more
/// links and their reads taking the phone's one JS thread: requests to a station in view sat 7.6-9.1 s before going out
/// (2026-12-04).
export const OTHER_WORKSPACE_MOST_MS = 20_000;

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

export class Links {
  readonly #core: Inner;
  readonly #requests: Requests;
  readonly #told: Told;
  readonly #links = new Map<string, Link>();
  /// Stations waiting `OTHER_WORKSPACE_DELAY_MS` to be dialed, by address.
  readonly #waiting = new Map<string, Fiber.Fiber<unknown, unknown>>();

  constructor(core: Inner, requests: Requests, told: Told) {
    this.#core = core;
    this.#requests = requests;
    this.#told = told;
  }

  get(address: string): Link | undefined {
    return this.#links.get(address);
  }

  has(address: string): boolean {
    return this.#links.has(address);
  }

  values(): Link[] {
    return [...this.#links.values()];
  }

  /// What a station's reconnecting waits on besides its time: still.fail cloud saying it is online (`cameOnline`).
  readonly #backs = new Map<string, Deferred.Deferred<void>>();

  #backOf(address: string): Deferred.Deferred<void> {
    let back = this.#backs.get(address);
    if (!back) {
      back = Deferred.makeUnsafe<void>();
      this.#backs.set(address, back);
    }
    return back;
  }

  /// still.fail cloud says the station came online: one waiting to reconnect tries now.
  cameOnline(address: string): void {
    const back = this.#backs.get(address);
    if (!back) return;
    this.#backs.delete(address);
    Deferred.doneUnsafe(back, Effect.void);
  }

  /// The device's network is back (still.fail cloud reached again after it was not): every station with no stream open
  /// tries now. A station not reached for some ten minutes waits OFFLINE_RETRY_MS between tries, and a computer whose
  /// Wi-Fi stayed joined while nothing went through it says nothing of its network changing: it showed the station down
  /// that long after the network was good.
  networkBack(): void {
    for (const link of this.#links.values()) if (link.heard === null) this.cameOnline(link.address);
  }

  #noteContact(link: Link, atMs: number): void {
    const at = Math.floor(atMs / 1000);
    const last = link.memory.get(LAST_SEEN);
    // Overwrite even if `last > at` so a timestamp recorded under a fast clock recovers on the next contact.
    if (last === at) return;
    link.memory.set(LAST_SEEN, at);
    if (link.state.state !== "online") this.#told.changed(link.address, "lastSeen");
  }

  /// The station answered a request: it is reached, and its stream waiting to be tried again (for as long as
  /// OFFLINE_RETRY_MS) is tried now. A person's message went through and what it brought was read, while what the
  /// agent said after it stayed unsaid until the wait was over.
  answered(address: string, requests = 1, bytes = 0): void {
    const link = this.#links.get(address);
    if (!link) return;
    link.answered = this.#core.host.nowMs();
    link.back?.reply(requests, bytes);
    this.#noteContact(link, link.answered);
    if (link.heard === null) this.cameOnline(address);
  }

  /// Whether still.fail cloud says the station is not online (its workspace as held lists it so).
  #cloudSaysOffline(address: string): boolean {
    let addr: StationAddr;
    try {
      addr = StationAddr.parse(address);
    } catch {
      return false;
    }
    const workspace = this.#core.data.shared({ topic: "workspace", workspace: addr.workspace });
    const station = isObject(workspace) && Array.isArray(workspace.stations) ? workspace.stations.find((s) => get(s, "id") === addr.station) : undefined;
    return get(station, "online") === false;
  }

  /// Whether the station went down as its update took it down: its overview as last heard says it was updating
  /// itself, and it has not been down longer than an update takes.
  #updating(address: string): boolean {
    const down = this.#links.get(address)?.down ?? null;
    if (down === null || this.#core.host.nowMs() - down > UPDATE_DOWN_MS) return false;
    const updates = get(this.#core.data.shared({ topic: "overview", station: address }), "updates");
    return Array.isArray(updates) && updates.some((u) => get(u, "id") === "station" && get(u, "state") === "updating");
  }

  /// Why the station is not reached, as the device can tell now (DownCause).
  #cause(address: string): DownCause {
    if (this.#core.status.cloudDown()) return "network";
    if (this.#updating(address)) return "updating";
    return this.#cloudSaysOffline(address) ? "station" : "unreached";
  }

  /// What tells why the stations taken for down are changed (still.fail cloud reached or not, a workspace's stations
  /// read again): each says why anew.
  recause(): void {
    for (const link of this.#links.values()) {
      const state = link.state.state;
      if (state !== "offline" && !(state === "connecting" && link.state.last === "offline")) continue;
      // Refused for a security mode: that, until it answers otherwise.
      if (link.state.cause === "lock") continue;
      const cause = this.#cause(link.address);
      if (link.state.cause !== cause) this.setLink(link.address, { ...link.state, cause });
    }
  }

  /// Whether the station is worth asking now: not while its link has found it down.
  reachable(address: string): boolean {
    return this.#links.get(address)?.state.state !== "offline";
  }

  /// Whether the station is taken for down now: found offline, connecting after being offline, or disconnected while
  /// updating (matching views.ts `down`).
  down(address: string): boolean {
    const link = this.#links.get(address);
    if (!link) return false;
    const state = link.state.state;
    if (state !== "online" && link.state.cause === "updating") return true;
    return state === "offline" || (state === "connecting" && link.state.last === "offline");
  }

  /// Moves an offline link (not refused for a security mode) into connecting/retrying immediately so an urgent
  /// request made right after `client.wake` (such as `notice.bring`) is not skipped before `#follow` wakes.
  retryNow(address: string): void {
    const link = this.#links.get(address);
    if (link?.state.state === "offline" && link.state.cause !== "lock") this.#retrying(address);
  }

  /// Whether its link is up now: a request to it not answered then was not answered for itself, not for its station
  /// being down, and nothing will say the station is back (`stationBack` is told as a link comes up).
  online(address: string): boolean {
    return this.#links.get(address)?.state.state === "online";
  }

  /// Every station of every workspace an account reaches, as the workspaces are held (only those in view where the
  /// device follows no others, `Told.links`): those not linked yet are linked, those no longer listed let go.
  reconcile(): void {
    const core = this.#core;
    const wanted = new Set<string>();
    for (const [id] of core.workspaces.owned()) {
      if (!this.#told.links(id)) continue;
      const workspace = core.data.shared({ topic: "workspace", workspace: id });
      for (const s of isObject(workspace) && Array.isArray(workspace.stations) ? workspace.stations : []) {
        if (isObject(s) && typeof s.id === "string") wanted.add(`${id}/${s.id}`);
      }
    }
    for (const [address, link] of [...this.#links]) {
      if (wanted.has(address)) continue;
      link.memory.flush(LAST_SEEN);
      this.#links.delete(address);
      core.meshNow()?.dropLink(address);
      core.runner.close(link.scoped);
      this.#told.gone(address);
      core.scheduler.drop(address, new CoreError("gone", t("station.core.localGone")));
    }
    const mesh = core.meshNow();
    if (mesh?.linkAddresses) {
      const owned = new Set(core.workspaces.owned().map(([id]) => id));
      for (const address of mesh.linkAddresses()) {
        if (wanted.has(address)) continue;
        const ws = ofAddress(address);
        if (owned.has(ws) && !this.#told.links(ws)) mesh.dropLink(address);
      }
    }
    let changed = false;
    for (const [address, fiber] of [...this.#waiting]) {
      if (wanted.has(address) && this.#told.later(ofAddress(address))) continue;
      this.#waiting.delete(address);
      changed = true;
      core.runner.interrupt(fiber);
    }
    for (const address of wanted) {
      if (this.#links.has(address) || this.#waiting.has(address)) continue;
      if (!this.#told.later(ofAddress(address))) {
        this.#start(address);
        continue;
      }
      const fiber = core.runner.fork(
        Effect.andThen(
          // (what it waits for is shown, the other workspaces' unread and marks: Effect.sleep, not laterSleep) Then, as
          // long as the workspace in view is still having its first round, until it has had it: never past
          // OTHER_WORKSPACE_MOST_MS in all.
          Effect.andThen(
            Effect.sleep(OTHER_WORKSPACE_DELAY_MS), // timer: a bounded wait behind the workspace in view as the device starts
            this.#behindInView(OTHER_WORKSPACE_MOST_MS - OTHER_WORKSPACE_DELAY_MS),
          ),
          Effect.sync(() => {
            if (this.#waiting.get(address) !== fiber) return;
            this.#waiting.delete(address);
            if (!this.#links.has(address)) this.#start(address);
            this.recause();
            this.#dialedChanged();
          }),
        ),
      );
      this.#waiting.set(address, fiber);
    }
    if (changed) this.#dialedChanged();
    this.recause();
  }

  /// Whether any station waits to be dialed behind the workspace in view.
  waiting(): boolean {
    return this.#waiting.size > 0;
  }

  /// Whether a station of `workspace` waits to be dialed behind the workspace in view (`reconcile`).
  waitsIn(workspace: string): boolean {
    for (const address of this.#waiting.keys()) if (ofAddress(address) === workspace) return true;
    return false;
  }

  /// Done as `#waiting` changes (a station dialed, or no longer waiting).
  #dialedNow: Deferred.Deferred<void> | null = null;

  #dialedChanged(): void {
    const d = this.#dialedNow;
    this.#dialedNow = null;
    if (d !== null) Deferred.doneUnsafe(d, Effect.void);
  }

  /// Until no station of `workspace` (of any, where none is named) waits to be dialed behind the workspace in view:
  /// what would ask them in the background asks them as they are dialed, not dialing them first itself. Bounded by the
  /// waits themselves (`OTHER_WORKSPACE_MOST_MS`): each ends with its station dialed or let go.
  dialed(workspace?: string): Effect.Effect<void> {
    return Effect.suspend(() => {
      const waits = [...this.#waiting.keys()].some((address) => workspace === undefined || ofAddress(address) === workspace);
      if (!waits) return Effect.void;
      if (this.#dialedNow === null) this.#dialedNow = Deferred.makeUnsafe<void>();
      return Effect.andThen(Deferred.await(this.#dialedNow), this.dialed(workspace));
    });
  }

  /// Behind the workspace in view having its first round (`Told.inViewFirst`), at most `most` ms: past it, on as if it
  /// had (never waiting on it for good). `workspace`: the one that waits, whose wait ends at once as it is switched to
  /// (`focusChanged`), not counted then among those it waits for.
  #behindInView(most: number, workspace?: string): Effect.Effect<void> {
    const first = this.#told.inViewFirst();
    const wait = workspace === undefined ? first : Effect.raceFirst(first, this.#untilInView(workspace));
    return Effect.asVoid(Effect.timeoutOption(wait, most)); // timer: a deadline, behind the workspace in view
  }

  /// Done as the workspaces in view change (`focusChanged`).
  #focusNow: Deferred.Deferred<void> | null = null;

  /// The workspaces in view changed (sync.ts `focusMoved`): a link waiting behind them looks again whether it still does.
  focusChanged(): void {
    const d = this.#focusNow;
    this.#focusNow = null;
    if (d !== null) Deferred.doneUnsafe(d, Effect.void);
  }

  /// Until `workspace`'s stations no longer wait behind another workspace (`Told.later`): it is switched to.
  #untilInView(workspace: string): Effect.Effect<void> {
    return Effect.suspend(() => {
      if (!this.#told.later(workspace)) return Effect.void;
      if (this.#focusNow === null) this.#focusNow = Deferred.makeUnsafe<void>();
      return Effect.andThen(Deferred.await(this.#focusNow), this.#untilInView(workspace));
    });
  }

  /// Discard the in-memory event position and row projections of a failed transaction. The new link starts from
  /// SQLite just as it does on app start. The mesh connection and the device's pending actions stay in place.
  replayWrites(affected: (station: string) => boolean): void {
    for (const link of this.values()) {
      if (!affected(link.address)) continue;
      this.#links.delete(link.address);
      link.generation++;
      this.#core.runner.close(link.scoped);
      this.#core.scheduler.cancelOwned(link.address, link);
      this.#told.gone(link.address);
      this.#start(link.address);
    }
  }

  #start(address: string): void {
    const core = this.#core;
    let addr: StationAddr;
    try {
      addr = StationAddr.parse(address);
    } catch {
      return;
    }
    const scoped = core.runner.child();
    const keeper: Keeper = {
      read: (key) => core.data.stationMemory(address, key),
      write: (key, value, soon) => core.data.keepStationMemory(address, key, value, soon ? HEARD_FLUSH_MS : undefined),
      bound: (prefix, most) => core.data.boundStationMemory(address, prefix, most),
      now: () => core.host.nowMs(),
      later: (ms, run) => void core.runner.fork(Effect.andThen(laterSleep(ms), Effect.sync(run)), scoped),
      shown: (key) => key.startsWith(WORKLOAD_KEY) && workloadShown(core, address, key),
    };
    const memory = new Memory(
      keeper,
      [[LOG_KEY, LOGS_KEPT], [LINK_PREVIEW_KEY, LINK_PREVIEWS_KEPT], [FILE_PEEK_KEY, FILE_PEEKS_KEPT], [MESSAGE_PEEK_KEY, MESSAGE_PEEKS_KEPT], [CHAT_PEEK_KEY, CHAT_PEEKS_KEPT], [WORKLOAD_KEY, WORKLOADS_KEPT, WORKLOADS_HELD]],
      [PRESETS, LOG_KEY],
      [[LAST_SEEN, LAST_SEEN_KEEP_MS]],
      [WORKLOAD_KEY],
    );
    const link = new Link(address, addr, scoped, memory);
    this.#links.set(address, link);
    // The last event it told a core before this one, written down with what it told: the first stream asks what came
    // after it, and nothing is read again when the station still has that (the app started again within the hour). Not
    // when its lists are not held (a database begun anew): they are read.
    const heard = core.data.record("heard", address);
    const held = (["chats", "sessions", "threads"] as const).every((list) => core.data.listed(address, list));
    link.cursor = new Cursor(typeof heard === "string" && held ? heard : null);
    // How it was last time, until the link finds out anew: kept in its workspace's database, there as the link is.
    const last = core.data.record("link", address);
    if (last === "online" || last === "offline") link.state = { state: "connecting", last };
    else
      // As cores before kept it, in the host's storage (a file of its own): moved into the database once.
      core.runner.fork(
        Effect.ignore(
          Effect.gen({ self: this }, function* () {
            const bytes = yield* core.host.storageGet(`${LINK_KEY}/${address}`);
            if (!bytes) return;
            const was = new TextDecoder().decode(bytes);
            if ((was === "online" || was === "offline") && core.data.record("link", address) === undefined) {
              core.data.put("link", address, was);
              if (link.state.state === "connecting" && link.state.last === undefined) {
                link.state = { state: "connecting", last: was };
                this.#told.changed(address, "link");
              }
            }
            yield* core.host.storageDelete(`${LINK_KEY}/${address}`);
          }),
          { log: "Unhandled", message: "former link state moved" },
        ),
        link.scoped,
      );
    // Its figures as cores before kept them, in the host's storage (a file of its own): moved into its memory once.
    const told = this.#told;
    core.runner.fork(
      Effect.ignore(
        Effect.gen(function* () {
          const bytes = yield* core.host.storageGet(`${HOST_KEY}/${address}`);
          if (!bytes) return;
          yield* core.host.storageDelete(`${HOST_KEY}/${address}`);
          if (link.memory.has("host")) return;
          const was = parseJson(bytes);
          if (!isObject(was)) return;
          link.memory.set("host", was);
          told.changed(address, "host");
        }),
        { log: "Unhandled", message: "former host figures moved" },
      ),
      link.scoped,
    );
    core.runner.fork(this.#followBacks(link), link.scoped);
    this.openEvents(address, false);
  }

  /// Records a wake that checks or suspects connections on `link`, deduplicated per `Wake` instance across fibers.
  #noteWake(link: Link, wake: Wake): void {
    if (link.lastWake === wake) return;
    if (!wake.checksConnections() && !wake.suspectsConnections()) return;
    link.lastWake = wake;
    link.wakeGen++;
    link.wakeAt = this.#core.host.nowMs();
    link.wakeMonoAt = this.#core.host.monotonicMs();
  }

  /// Elapsed milliseconds since `link`'s last recorded wake, preferring the monotonic clock.
  #wakeAge(link: Link): number | null {
    if (link.wakeAt === null || link.wakeMonoAt === null) return null;
    const mono = this.#core.host.monotonicMs() - link.wakeMonoAt;
    if (mono >= 0) return mono;
    const wall = this.#core.host.nowMs() - link.wakeAt;
    return wall >= 0 ? wall : 0;
  }

  /// Whether a pre-wake stream attempt may skip RECONNECT_MS once after a recent wake.
  #mayPostWakeHurry(link: Link, startWakeGen: number, hurriedWakeGen: number): boolean {
    if (link.wakeGen <= startWakeGen || link.wakeGen <= hurriedWakeGen) return false;
    const age = this.#wakeAge(link);
    return age !== null && age <= POST_WAKE_HURRY_MS;
  }

  /// Each return of the app, followed for what it says of this link (back.ts).
  #followBacks(link: Link): Effect.Effect<void> {
    const core = this.#core;
    const self = this;
    return Effect.forever( // timer: none of its own, each turn waits for the app to return
      Effect.flatMap(core.wakes.next, (wake) =>
        Effect.sync(() => {
          if (!wake.forTarget(link.address)) return;
          self.#noteWake(link, wake);
          if (wake.retry || (!wake.network && wake.away < BACK_AWAY_MS)) return;
          link.back?.end("again");
          const span = core.tracer.root("station.back", Kind.Internal);
          span.set("stillfail.station", link.address);
          const back = new Back(span, () => core.host.monotonicMs(), wake.away, wake.network, link.heard !== null);
          link.back = back;
          const over = Effect.sync(() => {
            if (link.back !== back) return;
            link.back = null;
            back.end("quiet");
          });
          core.runner.fork(Effect.andThen(laterSleep(BACK_WATCH_MS), over), link.scoped); // timer: the end of what is measured
        }),
      ),
    );
  }

  setLink(address: string, value: Record<string, unknown>, opening = false): void {
    const link = this.#links.get(address);
    if (!link) return;
    const state = value.state;
    if ((state === "online" || state === "offline") && this.#core.data.record("link", address) !== state) this.#core.data.put("link", address, state);
    const was = link.state.state;
    if (state === "online") link.down = null;
    else if (was === "online") {
      link.down = this.#core.host.nowMs();
      link.memory.flush(LAST_SEEN);
    }
    // Gone as its update takes it down: said so from the moment it goes, not only once it is taken for offline.
    if (state !== "online" && value.cause !== "lock" && value.cause !== "network" && this.#updating(address)) value = { ...value, cause: "updating" };
    link.state = value;
    if ((state === "online") !== (was === "online") && this.#core.views?.anyMoving(address)) {
      link.moveReadAfter = this.#core.views.local.checkMoves(address);
      // An open stream can recover from missed pings without going through snapshot or resume.
      if (state === "online" && !opening) this.#core.runner.fork(Effect.ignore(this.#core.stations.overviewNow(address)), link.scoped);
    } else if (state === "online" && was !== "online") {
      // The last move may have finished while down. Keep the lower bound for late answers.
      this.#core.views?.local.movesCurrent(address);
    }
    // Not reached: nothing is being caught up on (its stream says so again once it opens).
    if (state !== "online") link.catching = null;
    this.#told.changed(address, "link");
    // Reached again: what was to go to it while it was not goes now.
    if (state === "online" && was !== "online") {
      this.#core.composers?.stationBack(address);
      this.#core.viewCalls?.stationBack(address);
      this.#core.downloads?.stationBack(address);
      this.#core.fill?.stationBack(address);
      this.#core.membershipsBack?.(address);
      // (and what a station from before answered of where a new chat goes asked of it again: choose-place.ts)
      if (this.#core.choose !== undefined) placeStationBack(this.#core.choose, address);
    }
  }

  /// Down, and tried again now, until the try ends: one found offline is still taken for down (views.ts `down`), what
  /// shows of it unchanged but its 重试 turning (`retrying`), so a try that fails moves nothing; one that answered with
  /// an error is coming back.
  #retrying(address: string): void {
    const link = this.#links.get(address);
    const state = link?.state.state;
    if (state === "offline") this.setLink(address, { state: "connecting", last: "offline", retrying: true, message: link?.state.message ?? null, ...(link?.state.cause !== undefined ? { cause: link.state.cause } : {}) });
    else if (state === "error") this.setLink(address, { state: "reconnecting", message: link?.state.message ?? null });
  }

  // ── the events stream ──

  /// What the stream is to be opened for now: host samples while shown; the logs and logins' terminals shown; the open
  /// sessions to receive live events for.
  #wants(address: string): EventsFor {
    const shown = this.#told.wanted(address);
    return {
      host: shown.host,
      logs: [...shown.logs].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1])),
      logins: [...(shown.logins ?? [])].sort(),
      spare: shown.spare === undefined || shown.spare === null ? null : [...new Set(shown.spare)].sort(),
    };
  }

  /// Opens the station's stream for what it is wanted for now, unless the one open gives that (or `anew`): the new one
  /// opens first, and the old one goes once it has. An agent starting or ending its turn opens none (the station follows
  /// the sessions at work itself): only what a page shows of the host, a job's log or a login does.
  openEvents(address: string, anew: boolean, keepHandover = false): void {
    const link = this.#links.get(address);
    if (!link || !this.reachable(address)) return;
    const wants = this.#wants(address);
    if (wants.spare) link.recentOpen = [...new Set([...wants.spare, ...link.recentOpen])].slice(0, OPEN_MOST);
    if (!anew && link.events && covers(link.events.wants, wants)) return;
    // Still opening: it goes on opening, and is looked at again once it has (as many changes meanwhile as one).
    if (!anew && link.events && link.openedGeneration !== link.generation) return;
    if (wants.spare) wants.spare = openWithKept(wants.spare, link.recentOpen);
    // Handed over from a stream that is open and alive (wanted for more or less now): it kept the records current until
    // the new one opens, so the new one reads nothing again (it goes on from the old one's last event, `since`; a
    // station that cannot tell all after it says `missed`, and is read afresh). One quiet past a keepalive may have died
    // unnoticed (the device asleep): what it may have missed is read. One the Hub carries asks no pings of the station
    // (`noping=1`) and is quiet as long as nothing changes: the Hub's own WebSocket, heard and not under suspicion
    // (`wire.hubAlive`), says it lives, never how long ago it spoke.
    const alive = link.heard !== null && (link.viaHub
      ? this.#requests.wire.hubAlive?.(link.addr) === true
      : this.#core.host.nowMs() - link.heard < STREAM_QUIET_MS);
    const handover = (!anew || keepHandover) && link.events !== null && alive;
    if (link.events) {
      link.replaced?.pipe((f) => this.#core.runner.interrupt(f as Fiber.Fiber<unknown, unknown>));
      link.replaced = link.events.fiber;
    }
    const generation = ++link.generation;
    // The link's wait is the new one's from here: one the one before waited (to try again) shows no more, before the new
    // one may set its own as it starts, and is told once it is in place (`link.events`).
    const waited = link.diag !== null && (link.diag.retryAt !== null || link.diag.retryWaitMs !== null);
    if (waited) this.#setDiag(link, { retryAt: null, retryWaitMs: null }, false);
    const fiber = this.#core.runner.fork(this.#follow(link, wants, generation, handover), link.scoped);
    link.events = { fiber, wants };
    if (waited) this.#told.changed(address, "link");
  }

  /// The stream's path for `wants`, each session asked for from the transcript items held; `since`: the last event the
  /// stream it takes over from gave (what was told after it comes first, else `missed`).
  #path(address: string, wants: EventsFor, since: string | null = null): string {
    // The sessions at work followed by the station itself (FOLLOWS); a thread's summary made here from what is said in
    // it (thread-after.ts), not told; the sidebar's rows (rows-made.ts); and incremental top-level overview patches
    // (`overviewPatch=1`, plus per-profile `profilePatch=1`, falling back cleanly on older stations).
    const query: string[] = ["running=1", "views=1", "rows=1", "shared=1", "overviewPatch=1", "profilePatch=1"];
    if (wants.host) query.push("host=1");
    for (const [job, lines] of wants.logs) query.push(`job=${encode(job)}&lines=${lines}`);
    // The logins' terminals shown.
    for (const id of wants.logins ?? []) query.push(`login=${encode(id)}`);
    if (wants.spare !== undefined && wants.spare !== null) {
      query.push("spare=1");
      for (const key of wants.spare) query.push(`open=${encode(key)}`);
    }
    if (since !== null) query.push(`since=${encode(since)}`);
    return `/events?${query.join("&")}`;
  }

  #setDiag(link: Link, patch: Partial<LinkDiag>, notify = true): void {
    const prev: LinkDiag = link.diag ?? {
      misses: 0,
      slowBackoff: false,
      retryAt: null,
      retryWaitMs: null,
      lastEnd: null,
      lastEndAt: null,
      lastErrorCode: null,
      downAt: link.down,
      cloudDown: this.#core.status.cloudDown(),
    };
    link.diag = { ...prev, ...patch };
    if (notify) this.#told.changed(link.address, "link");
  }

  /// Holds the station's stream open; its events keep the records current. Each open reads the station again.
  #follow(link: Link, wants: EventsFor, generation: number, handover = false): Effect.Effect<void, never> {
    const core = this.#core;
    const self = this;
    const address = link.address;
    return Effect.gen(function* () {
      let first = true;
      let handing = handover;
      /// How the stream before this one ended: why, how long it lasted, what came on it (over the link, and as read).
      let previous: { why: string; lasted: number; bytes: number; read: number; events: number } | null = null;
      let misses = 0;
      /// Streams in a row that ended before STREAM_HELD_MS; of those, the ones read afresh that heard nothing to go on from.
      let brief = 0;
      let costly = 0;
      let authRotations = 0;
      let reached = false;
      // Whether a stream the station ended for its lock is opened again at once (`LOCK_ENDED`): once, and again only after
      // a station refused this device for its lock since (what the try at once was for).
      let mayHurry = true;
      // Latest wake generation already used for a 0 ms post-wake reopen (at most once per wake so a broken link still backs off).
      let hurriedWakeGen = link.wakeGen;
      for (;;) {
        // Replaced before it opened: its successor asks instead.
        if (link.generation !== generation) return;
        const startWakeGen = link.wakeGen;
        const span = core.tracer.root(first ? "station.connect" : "station.reconnect", Kind.Internal);
        first = false;
        self.#told.freshTry?.(address);
        span.set("stillfail.station", address);
        if (previous) {
          span.set("stillfail.previous.end", previous.why);
          span.set("stillfail.previous.lasted_ms", Math.round(previous.lasted));
          if (previous.events > 0 || previous.bytes > 0) {
            span.set("stillfail.previous.bytes", previous.bytes);
            span.set("stillfail.previous.read_bytes", previous.read);
            span.set("stillfail.previous.events", previous.events);
          }
        }
        const tried = core.host.nowMs();
        // Each try in a scope of its own: the stream closes with it.
        const ended = yield* Effect.scoped(
          Effect.gen(function* () {
            // Asked anew each time: a session is followed from what is held of it by then. From the last event heard
            // (taking over from a stream still open, or coming back after one went): what came after it comes first.
            const since = link.cursor.since;
            // (each try asks as it is wanted now: a change made while the one before opened, or failed)
            if (link.events && link.generation === generation) {
              wants = self.#wants(address);
              if (wants.spare) wants.spare = openWithKept(wants.spare, link.recentOpen);
              link.events.wants = wants;
            }
            const path = self.#path(address, wants, since);
            const sent = core.host.nowMs();
            const races = self.#requests.wire.races?.() ?? false;
            // Still opening as the UI comes back from being away since before: tried anew.
            const dropped = Effect.flatMap(
              core.wakes.until((w) => {
                // (one its successor took over from leaves the wake to the successor's own)
                if (!w.forTarget(address) || link.generation !== generation) return false;
                self.#noteWake(link, w);
                if (w.suspectsConnections() || w.dropsRequest(sent)) {
                  if (!(!races && w.dropsRequest(sent))) self.#retrying(address);
                  return !races && w.dropsRequest(sent);
                }
                return false;
              }),
              () => Effect.succeed({ dropped: true } as const),
            );
            // Not answered at all within as long as a stream may stay silent: the way it went is taken for gone (a
            // station killed and started anew, its connection left open here: every open waited on it for good).
            const slow = Effect.sleep(STREAM_IDLE_MS).pipe(Effect.as({ slow: true } as const)); // timer: a timeout
            const streamReadGen = core.store.authGen.workspaceAuthGen(ofAddress(address));
            // Stopped while it opened (its successor opened, or the link went): its try ends, said so.
            const opened = yield* Effect.raceAllFirst([Effect.result(self.#requests.stream(link.addr, path, span.context)), dropped, slow]).pipe(
              Effect.onInterrupt(() => Effect.sync(() => span.cancel())),
            );
            // Its successor took over meanwhile: it touches nothing of the link (the way, the state, the successor's wait),
            // however this one's try ended.
            if (link.generation !== generation) {
              span.cancel();
              return { done: true } as const;
            }
            if ("slow" in opened) {
              self.#requests.wire.reset?.(link.addr);
              span.fail();
              span.set("error.type", "timeout");
              span.end();
              if (self.#mayPostWakeHurry(link, startWakeGen, hurriedWakeGen)) {
                hurriedWakeGen = link.wakeGen;
                brief = costly = authRotations = 0;
                record(core.host, "link wait", () => `${stationTag(address)} 0s (open timed out after wake)`);
                return { again: true, why: t("station.core.streamIdle") } as const;
              }
              misses++;
              const state = reached && misses < MISSES ? "reconnecting" : "offline";
              const message = t("station.core.streamIdle");
              self.#setDiag(link, { misses, lastEnd: message, lastEndAt: core.host.nowMs(), lastErrorCode: "timeout", downAt: link.down, cloudDown: core.status.cloudDown() }, false);
              self.setLink(address, state === "offline" ? { state, message, cause: self.#cause(address) } : { state, message });
              return { failed: `open failed: ${t("station.core.streamIdle")}` } as const;
            }
            if ("dropped" in opened) {
              self.#requests.wire.reset?.(link.addr);
              span.set("stillfail.cancelled", true);
              span.fail();
              span.end();
              return { again: true, why: GONE } as const;
            }
            if (link.replaced) {
              core.runner.interrupt(link.replaced as Fiber.Fiber<unknown, unknown>);
              link.replaced = null;
            }
            if (opened._tag === "Failure") {
              const error = opened.failure;
              span.fail();
              span.set("error.type", error.code);
              span.end();
              // It answered, but no: it is there. Not reached at all: coming back, or down. Refused for a security mode:
              // down for this device, and why (DownCause `lock`). Answered 426: which side is too old (TooOld).
              const lock = lockRefusal(error);
              if (lock) mayHurry = true;
              if (!lock && error.status === undefined && self.#mayPostWakeHurry(link, startWakeGen, hurriedWakeGen)) {
                hurriedWakeGen = link.wakeGen;
                brief = costly = authRotations = 0;
                record(core.host, "link wait", () => `${stationTag(address)} 0s (open failed after wake) why=${said(error.message)}`);
                return { again: true, why: error.message } as const;
              }
              misses++;
              const state = lock ? "offline" : error.status !== undefined ? "error" : reached && misses < MISSES ? "reconnecting" : "offline";
              const old: TooOld | null = state === "error" && error.status === 426 ? (error.code === "station_too_old" ? "station" : "app") : null;
              record(core.host, "link miss", () => `${stationTag(address)} misses=${misses}/${LONG_MISSES} cloud=${core.status.cloudDown() ? "down" : "up"} -> ${state}: ${said(error.message)}`);
              self.#setDiag(link, { misses, lastEnd: error.message, lastEndAt: core.host.nowMs(), lastErrorCode: error.code, downAt: link.down, cloudDown: core.status.cloudDown() }, false);
              self.setLink(address, state === "offline" ? { state, message: error.message, cause: lock ? "lock" : self.#cause(address) } : { state, message: error.message, ...(old !== null ? { old } : {}) });
              return { failed: `open failed: ${error.message}` } as const;
            }
            const body = opened.success.body;
            misses = 0;
            reached = true;
            link.heard = core.host.nowMs();
            link.viaHub = opened.success.via === "hub";
            self.#noteContact(link, link.heard);
            const streamBuild = replyHeader(opened.success, BUILD_HEADER);
            if (typeof streamBuild === "string" && streamBuild !== "") link.build = streamBuild;
            // Live events are not in the event log. Even a resumed stream gives a new snapshot of running sessions.
            const daily = replyHeader(opened.success, "stillfail-usage-days") === "1";
            if (daily || link.usageDays) {
              link.usageCurrent = false;
              link.usageBlocks = false;
              link.usageForceWhole ||= !daily;
            }
            link.usageDays = daily;
            self.#told.ratesOpened(address, replyHeader(opened.success, LIVE_RATES) === "1");
            self.#setDiag(link, { misses: 0, slowBackoff: false, retryAt: null, retryWaitMs: null, downAt: null, cloudDown: core.status.cloudDown() }, false);
            if (!handing && link.state.state !== "online") self.#told.freshOpening?.(address);
            // (counted before its readers are told it is online: what they asked on the stream before is asked again)
            link.streamsOpened++;
            self.setLink(address, { state: "online" }, !handing);
            // What it is wanted for changed while it opened: taken over once by one asking as it is wanted now.
            link.openedGeneration = generation;
            if (link.events && link.generation === generation && !covers(link.events.wants, self.#wants(address))) {
              self.openEvents(address, false);
            }
            // Told what came after the last event heard (RESUMED): nothing is read again. Otherwise (the first stream,
            // one that could not be resumed, a station from before) what the station holds is read now, in the trace of
            // its connecting; unless this stream took over from one still open (a station from before resuming says
            // `missed` when it cannot tell all it missed).
            const resumed = since !== null && replyHeader(opened.success, RESUMED) === "1";
            // Where the station's log was as it joined: what it tells up to it is told again (a station from before
            // says none, and what it tells is taken as it comes).
            const head = resumed ? (replyHeader(opened.success, HEAD) ?? null) : null;
            span.set("stillfail.resumed", resumed);
            link.back?.opened(resumed, opened.success.via, opened.success.relay);
            if (link.cursor.restored) span.set("stillfail.restored", true);
            span.end();
            link.stream = ++streamsOpened;
            let snapshotted = !handing && !resumed;
            const sinceBefore = link.cursor.since;
            if (snapshotted) self.#told.afresh(address, span.context);
            // Told what changed while it was away, or handed over from a stream still heard (nothing was away).
            else self.#told.goesOn(address, { away: !handing, restored: link.cursor.restored });
            self.#told.freshOpened?.(address, resumed, opened.success.via ?? null);
            link.cursor.restored = false;
            handing = false;
            // Its way's pings say how the link is while the stream is quiet: every way missing DEAD_PINGS in a row shows
            // it coming back at once, not STREAM_IDLE_MS later; one answering again, or anything coming on the stream,
            // shows it reached. The stream itself stays: it goes on if the link does.
            const viaHub = opened.success.via === "hub";
            const health = viaHub ? undefined : self.#requests.wire.healthChange?.bind(self.#requests.wire);
            if (health)
              yield* Effect.forkScoped(
                Effect.gen(function* () {
                  let up = true;
                  for (;;) {
                    up = yield* health(link.addr, up);
                    if (link.generation !== generation) return;
                    if (up && link.state.state === "reconnecting") {
                      self.#noteContact(link, core.host.nowMs());
                      self.setLink(address, { state: "online" });
                    } else if (!up && link.state.state === "online") self.setLink(address, { state: "reconnecting", message: t("station.core.streamIdle") });
                  }
                }),
              );
            const parser = new SseParser();
            const openedAt = core.host.nowMs();
            // What came on it, for the span of the stream after it.
            let read = 0;
            let events = 0;
            let why = "ended";
            let heard = openedAt;
            let postFreezeIdle = false;
            const replaced = !viaHub && self.#requests.wire.replaced ? self.#requests.wire.replaced(link.addr).pipe(Effect.as({ replaced: true } as const)) : Effect.never;
            const gone = Effect.suspend(() => core.wakes.until((w) => {
              if (!w.forTarget(address)) return false;
              self.#noteWake(link, w);
              return !races && w.dropsStream(heard);
            })).pipe(Effect.as({ gone: true } as const));
            // On a racing wire (MeshWire), an OS process freeze longer than STREAM_IDLE_MS expires the monotonic timer
            // the instant the app unfreezes, before Mesh can probe or deliver queued keepalives on the surviving QUIC
            // connection. Keep body.take and replaced running across a bounded post-freeze grace window instead of
            // calling lost() immediately; normal unfrozen 40 s silence still drops at STREAM_IDLE_MS.
            // A Hub-carried stream is established only once SSE body delivery proves its initial commitment:
            // - resumed with `stillfail-replay-end: 1`: waits strictly for the station's zero-cursor `event: replay-end`;
            // - resumed from a pre-checkpoint station (no `stillfail-replay-end`): waits for the first SSE event/cursor frame
            //   (such as `made`), since older stations emit no cursor when all replayed entries belong to other readers;
            // - cold (`!resumed`): initial log cursor `id:` on stations with `stillfail-build` (never `made`/`missed`/`login-screen`),
            //   or first parsed event on unversioned legacy fixtures.
            const hasBuild = replyHeader(opened.success, BUILD_HEADER) !== undefined;
            const hasReplayEnd = replyHeader(opened.success, REPLAY_END) === "1";
            let established = false;
            const idleWait = Effect.gen(function* () {
              const sleepStarted = core.host.nowMs();
              const monoSleepStarted = core.host.monotonicMs();
              const sleepWakeGen = link.wakeGen;
              yield* Effect.sleep(STREAM_IDLE_MS); // timer: a timeout
              if (races) {
                const elapsed = Math.max(core.host.nowMs() - sleepStarted, core.host.monotonicMs() - monoSleepStarted);
                const frozen = elapsed > STREAM_IDLE_MS + STREAM_FREEZE_SLACK_MS;
                const wakeAge = self.#wakeAge(link);
                const recentWake = link.wakeGen > sleepWakeGen && wakeAge !== null && wakeAge < POST_FREEZE_IDLE_MS;
                if (frozen || recentWake) {
                  const grace = frozen ? POST_FREEZE_IDLE_MS : POST_FREEZE_IDLE_MS - wakeAge!;
                  record(core.host, "link idle", () =>
                    `${stationTag(address)} ${frozen ? `delayed ${Math.round(elapsed - STREAM_IDLE_MS)}ms after freeze` : `woke ${Math.round(wakeAge!)}ms ago`}, waiting ${Math.round(grace)}ms before dropping`,
                  );
                  yield* Effect.sleep(grace); // timer: a timeout
                  return { idle: true, postFreeze: true } as const;
                }
              }
              return { idle: true, postFreeze: false } as const;
            });
            const preferred = opened.success.preferred?.pipe(Effect.as({ preferred: true } as const)) ?? Effect.never;
            const lost = (why?: string) => (opened.success.drop ? opened.success.drop(why) : self.#requests.wire.reset?.(link.addr));
            for (;;) {
              const pull = Effect.result(Effect.mapError(body.take, asCoreError)).pipe(Effect.map((r) => ({ chunk: r }) as const));
              const idle = viaHub && established ? Effect.never : idleWait;
              const next = yield* Effect.raceAllFirst([pull, gone, replaced, idle, preferred]);
              if ("preferred" in next) {
                handing = true;
                why = t("station.core.replaced");
                break;
              }
              if ("gone" in next) {
                lost();
                why = GONE;
                break;
              }
              if ("replaced" in next) {
                why = t("station.core.replaced");
                break;
              }
              if ("idle" in next) {
                // Silent past its keepalive: the way it came on is taken for gone too, not asked again on the same (the
                // other ways to the station that answer stay: `WireReply.drop`).
                lost(viaHub && !established ? "first_event_timeout" : undefined);
                why = t("station.core.streamIdle");
                postFreezeIdle = next.postFreeze;
                break;
              }
              if (next.chunk._tag === "Failure") {
                if (viaHub && !established) lost("first_event_timeout");
                why = next.chunk.failure.message;
                break;
              }
              if (self.#links.get(address) !== link) return { done: true } as const;
              const chunk = next.chunk.success;
              if (chunk === null) {
                if (viaHub && !established) lost("first_event_timeout");
                break;
              }
              heard = core.host.nowMs();
              link.heard = heard;
              self.#noteContact(link, heard);
              link.back?.heard();
              self.#told.freshHeard?.(address);
              read += chunk.length;
              if (link.state.state === "reconnecting") self.setLink(address, { state: "online" });
              let authStale = false;
              let left = false;
              const burst = parser.feed(chunk);
              const wasEstablished = established;
              if (!established) {
                for (const [evName, , evId] of burst) {
                  if (resumed) {
                    if (hasReplayEnd) {
                      if (evName === "replay-end") {
                        established = true;
                        break;
                      }
                    } else if (evName !== "" || (evId !== undefined && evId !== "")) {
                      established = true;
                      break;
                    }
                  } else if ((evId !== undefined && evId !== "") || (!hasBuild && evName !== "")) {
                    established = true;
                    break;
                  }
                }
              }
              // (established on the Hub: its backoff of handing streams back to it begins anew, `HubStationWire`)
              if (viaHub && established && !wasEstablished) opened.success.established?.();
              // (what a later event of the burst makes nothing of is not told: burst.ts)
              const told = coalesced(burst);
              let sliceAt = core.host.monotonicMs();
              for (let i = 0; i < burst.length; i++) {
                const [name, data, id] = burst[i]!;
                if (core.store.authGen.workspaceAuthGen(ofAddress(address)) !== streamReadGen) {
                  authStale = true;
                  break;
                }
                events++;
                if (recording(core.host)) recordInbound(core.host, `${stationTag(address)} sse:${name || "ping"}`, data.length, 1);
                // Where the station's log is: nothing to tell, the next stream goes on from it.
                if (name === "") {
                  if (id !== undefined) link.cursor.heard(id);
                  continue;
                }
                // Not all that was missed could be told: read again (once for this stream).
                if (name === "missed") {
                  if (!snapshotted) self.#told.afresh(address, null);
                  snapshotted = true;
                } else {
                  const as = told[i];
                  if (as) self.#told.event(address, as[0], as[1], head !== null && id !== undefined && upTo(id, head), streamReadGen);
                }
                if (id !== undefined) {
                  link.cursor.heard(id);
                  link.back?.end("event");
                  link.back = null;
                }
                // A page waiting on the store (a chat being opened), or a slice of the burst told: the page's turn before
                // the rest, what was told written down first with where the stream is (`heard`, in the same write), so a
                // stream let go meanwhile goes on from there. A burst of hundreds held a phone's chat.open 2.6-11.4 s
                // (2026-12-04). One event alone, or none waiting, never waits here.
                if (i + 1 < burst.length && (core.store.firstValuesPending() || core.host.monotonicMs() - sliceAt >= EVENTS_SLICE_MS)) {
                  const keep = link.cursor.toKeep();
                  if (keep !== null) core.data.put("heard", address, keep);
                  yield* core.store.turn();
                  if (link.generation !== generation || self.#links.get(address) !== link) {
                    left = true;
                    break;
                  }
                  sliceAt = core.host.monotonicMs();
                }
              }
              if (left) return { done: true } as const;
              if (authStale) {
                why = "auth_gen_changed";
                break;
              }
              if (!snapshotted && link.catching?.tallied === false) self.#told.toldMissed(address);
              // Written down in the same write as what the events changed: a core after this one takes up from it.
              const keep = link.cursor.toKeep();
              if (keep !== null) core.data.put("heard", address, keep);
            }
            if (link.generation !== generation) return { done: true } as const;
            link.heard = null;
            link.viaHub = false;
            const woke = why === GONE || why === NETWORK || why === t("station.core.replaced");
            const authRotated = why === "auth_gen_changed";
            const lasted = core.host.nowMs() - openedAt;
            // Brief, and the next would read the whole station again: one read afresh that heard nothing to go on from.
            const afresh = snapshotted && link.cursor.since === sinceBefore;
            let authFast = false;
            if (authRotated) {
              authRotations = lasted < STREAM_HELD_MS ? authRotations + 1 : 1;
              costly = lasted < STREAM_HELD_MS && afresh ? costly + 1 : 0;
              authFast = authRotations <= AUTH_ROTATE_FAST_MAX && costly <= AUTH_ROTATE_COSTLY_MAX;
            } else {
              authRotations = 0;
            }
            const postWakeHurry = !woke && !authFast && self.#mayPostWakeHurry(link, startWakeGen, hurriedWakeGen);
            if (postWakeHurry) hurriedWakeGen = link.wakeGen;
            if (postWakeHurry) {
              brief = costly = authRotations = 0;
            } else if (authRotated) {
              if (!authFast) brief = lasted < STREAM_HELD_MS ? brief + 1 : 0;
              else if (lasted >= STREAM_HELD_MS) brief = 0;
            } else if (!woke && !postFreezeIdle) {
              brief = lasted < STREAM_HELD_MS ? brief + 1 : 0;
              costly = lasted < STREAM_HELD_MS && afresh ? costly + 1 : 0;
            }
            // Another way to the station is up (the requests moved to it, or one beside the way gone answers): the station
            // is reached, and the stream opens again there, going on from its last event, the station still shown as
            // reached. Shown as coming back each time, a phone on its station's LAN showed 正在重连 every minute or so as
            // its requests moved between the LAN and a relay (2026-10-18). One that ended at once waits its RECONNECT_MS, and
            // so do brief ones in a row (STREAM_HELD_MS).
            const standing = why !== GONE && why !== NETWORK && (self.#requests.wire.standing?.(link.addr) ?? false);
            const quiet = standing || authFast;
            const endMessage = why === "ended" ? t("station.core.disconnected") : why;
            self.#setDiag(link, { lastEnd: endMessage, lastEndAt: core.host.nowMs(), downAt: link.down, cloudDown: core.status.cloudDown() }, quiet);
            if (!quiet) self.setLink(address, { state: "reconnecting", message: endMessage });
            // Ended by the station for its lock after it stood (this device or its member taken out): the next try is
            // refused, and its refusal is what shows the waiting page (views/lock.ts `refused`, from the entries it
            // tells), so it is made at once, not RECONNECT_MS later (2026-11-11: up to 2.3 s of 正在重连 first).
            // Nothing else ends a connection so: a station restarting or a way gone waits as before.
            const hurry = !woke && !authFast && !postWakeHurry && !postFreezeIdle && lasted >= RECONNECT_MS && opened.success.ended?.() === LOCK_ENDED;
            if (postWakeHurry) record(core.host, "link wait", () => `${stationTag(address)} 0s (ended after wake) why=${said(why)}`);
            else if (postFreezeIdle) record(core.host, "link wait", () => `${stationTag(address)} 0s (silent after freeze grace) why=${said(why)}`);
            return { again: woke || authFast || postWakeHurry || postFreezeIdle || (!authRotated && standing && lasted >= RECONNECT_MS && brief <= 1), hurry, why, lasted, bytes: opened.success.came?.bytes ?? read, read, events } as const;
          }),
        );
        // Its successor took over as it ended: what comes next (the wait, what it says of the link) is the successor's.
        if ("done" in ended || link.generation !== generation) return;
        // (ended: the next try is one opening, asking as it is wanted then)
        link.openedGeneration = -1;
        if ("again" in ended) {
          previous = "lasted" in ended
            ? { why: ended.why ?? "", lasted: ended.lasted ?? 0, bytes: ended.bytes ?? 0, read: ended.read ?? 0, events: ended.events ?? 0 }
            : { why: ended.why ?? "", lasted: 0, bytes: 0, read: 0, events: 0 };
          if (ended.again) {
            // Dropped by a wake (the app back, the network changed): one of a workspace not in view opens again behind
            // those of the one in view, as it was first dialed (`reconcile`), not with them all at once.
            if ((ended.why === GONE || ended.why === NETWORK) && self.#told.later(ofAddress(address))) yield* self.#behindInView(OTHER_WORKSPACE_MOST_MS, ofAddress(address));
            continue;
          }
          if ("hurry" in ended && ended.hurry && mayHurry) {
            mayHurry = false;
            record(core.host, "link wait", () => `${stationTag(address)} 0s (ended for the lock) why=${said(ended.why ?? "")}`);
            continue;
          }
        } else previous = { why: ended.failed, lasted: 0, bytes: 0, read: 0, events: 0 };
        // Not reached: less and less often, and seldom while still.fail cloud says it is not online or it has not been
        // reached for long. A UI back after being away wants it now, and so does the cloud saying it is back, or the
        // station answering a request. One that was up is coming back for MISSES tries whatever the cloud says (the
        // cloud hears of a station on another way than this one: a station whose stream had just ended was left
        // OFFLINE_RETRY_MS untried); one that answered a request since this try began is tried again as one that is up.
        const answered = link.answered !== null && link.answered >= tried;
        const comingBack = reached && misses < MISSES;
        const offline = !answered && (misses >= LONG_MISSES || (!comingBack && self.#cloudSaysOffline(address)));
        const backoff = (n: number) => Math.min(RECONNECT_MS * 2 ** Math.min(Math.max(n - 1, 0), 8), RECONNECT_MAX_MS);
        const held = costly > 0 ? backoff(costly) : Math.min(backoff(brief), BRIEF_MAX_MS);
        const wait = offline ? OFFLINE_RETRY_MS : Math.max(answered ? RECONNECT_MS : backoff(misses), held);
        // The station answering a request, or the cloud saying it is back, is no news while streams that each read the
        // whole station open but do not hold: those reads are what each brought, and opened one at once again. Where the
        // next goes on from where it was, it is: the link is good again. The UI coming back or the network changing
        // always is, and the stream is tried as the first again.
        // Its pings answering again after they went unanswered (mesh.ts `healthChange`) is the link good again too.
        const change = self.#requests.wire.healthChange?.bind(self.#requests.wire);
        const pinged = change ? Effect.flatMap(change(link.addr, true), () => change(link.addr, false)) : Effect.never;
        const back = costly > 1 ? Effect.never : Effect.raceFirst(Deferred.await(self.#backOf(address)), Effect.asVoid(pinged));
        const waitFrom = core.host.nowMs();
        const waitFromMono = core.host.monotonicMs();
        self.#setDiag(link, { misses, slowBackoff: offline, retryAt: waitFrom + wait, retryWaitMs: wait, downAt: link.down, cloudDown: core.status.cloudDown() }, true);
        record(core.host, "link wait", () => `${stationTag(address)} ${Math.round(wait / 1000)}s (${offline ? (misses >= LONG_MISSES ? "tried seldom: LONG_MISSES" : "tried seldom: the cloud says offline") : answered ? "answered" : held > backoff(misses) ? "brief streams" : "backoff"}) misses=${misses} why=${said(previous?.why ?? "")}`);
        const woken = yield* Effect.raceFirst(
          Effect.sleep(wait).pipe(Effect.as(null)),
          Effect.raceFirst(
            core.wakes.until((w) => w.forTarget(address)).pipe(Effect.map((wake) => ({ wake }) as const)),
            back.pipe(Effect.as("back" as const)),
          ),
        );
        // Its successor took over while it waited (opened anew, its own try failed and waiting in turn): its wait, its
        // tries and what woke it are the successor's to say, never this one's.
        if (link.generation !== generation) return;
        self.#told.freshBackoff?.(address, Math.max(0, core.host.monotonicMs() - waitFromMono), offline);
        const byWake = woken !== null && woken !== "back";
        if (byWake) self.#noteWake(link, woken.wake);
        record(core.host, "link woke", () => `${stationTag(address)} by ${woken === null ? "its time" : byWake ? "a wake (UI back, network, retry)" : "the cloud or its pings (back)"} after ${Math.round((core.host.nowMs() - waitFrom) / 1000)}s`);
        self.#setDiag(link, { retryAt: null, retryWaitMs: null, cloudDown: core.status.cloudDown() }, woken === null);
        if (byWake) brief = costly = authRotations = 0;
        if (woken !== null) self.#retrying(address);
        // (woken with the others: of a workspace not in view, behind those of the one in view, as above)
        if (byWake && self.#told.later(ofAddress(address))) yield* self.#behindInView(OTHER_WORKSPACE_MOST_MS, ofAddress(address));
      }
    });
  }

  /// Lets go of every link (the core closes).
  close(): void {
    for (const link of this.#links.values()) {
      this.#core.runner.close(link.scoped);
      this.#told.gone(link.address);
    }
    this.#links.clear();
  }
}
