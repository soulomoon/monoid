// What the core keeps in sync with the stations, by itself, whatever the UI shows (rule 6; station.rs
// and sync.rs for what a station says and how). Every station of every workspace an account reaches has a link
// (link.ts): its events stream, held open while the station is reached. What a station holds is of two sorts, kept in
// sync each its own way:
//
// - what is only added to (a thread's entries, a session's transcript): channels (channels/channels.ts, a part of its
//   own). The stream says what is added (`thread`, `live`), and what the device lacks of one it reads by number: where
//   it is in a channel is the numbers it holds. Nothing of it depends on a stream having told all there was.
// - what changes (the lists and their rows, a thread's summary, the overview, jobs, how far one has read): only how it
//   is now matters. The stream says how it is as it changes; one that comes back is told first how what changed
//   meanwhile is now (from where the device is in the station's log of events, cursor.ts), and where that cannot be
//   told the station is read again (`snapshot`: the lists, as what changed of them where some is held). That is here,
//   with what a write brings up to date.
//
// Then the rest is brought onto the device in the background, the most urgent first (`#history`): every session's
// detail, and every channel. The UI makes some of it more urgent (`prioritize`), never more or less.
import { Deferred, Effect, Exit, Scope, type Fiber } from "effect";
import type { Inner } from "../core.ts";
import { join } from "../data.ts";
import { CoreError, asCoreError } from "../error.ts";
import { RUNTIMES } from "../format.ts";
import type { SyncTagRecord } from "../db/docs.ts";
import { current as currentLang, t } from "../i18n.ts";
import { noRoute } from "../notice-code.ts";
import { encode, type Effect as OpEffect, type Request } from "../ops.ts";
import { topicKey, type Topic } from "../protocol.ts";
import { Kind, type Span, type SpanContext } from "../trace.ts";
import { deepFreeze, equal, get, isObject, parseJson } from "../util.ts";
import { Priority } from "../sync/scheduler.ts";
import * as present from "../present.ts";
import { activity as historyActivity } from "../history.ts";
import { StationAddr } from "./addr.ts";
import { IDEMPOTENCY_KEY, JSON_IDLE_MS, READS, Requests, headerOf, httpError } from "./requests.ts";
import { digest } from "../digest.ts";
import { logged } from "../log-lines.ts";
import { type Channel, Channels } from "../channels/channels.ts";
import type * as fill from "../channels/fill.ts";
import { COUNTED_MOST } from "../db/sessions-threads.ts";
import { ENTRIES, LETTERS, PAGE, TRANSCRIPT, TRANSCRIPT_PAGE, entriesOf, heldIn, lettersOf, transcriptOf } from "./channel-kinds.ts";
import { HistoryQueue, HoleProbes, type HistoryRead, type Link, Links, type LiveView, type OwedRead, type PaceLinkState, LAST_SEEN, LOG_KEY, MEMORY, RECONNECT_MAX_MS, PRESETS, PACE, CHAT_PEEK_KEY, chatPeekKey, filePeekKey, linkPreviewKey, logKey, messagePeekKey, workloadKey } from "./link.ts";
import { concat, readAll, replyHeader, type StationWire } from "./wire.ts";
import { SseParser } from "../sse.ts";
import * as logins from "./machine-logins.ts";
import { Relays } from "./machine-logins.ts";
import * as revisions from "./attachment-revisions.ts";
import { Retold } from "./retold.ts";
import { Seen } from "./seen.ts";
import { FirstRound, isEvents } from "./first-round.ts";
import { ARCHIVE_BUDGET, ARCHIVE_COLD, ARCHIVE_MOST, PACE_BUDGET, RECONNECT_BG_BUDGET, RECONNECT_BG_MOST, ReadSlots, USAGE_BUDGET, WORKLOAD_BUDGET } from "./read-slots.ts";
import { decodePaceCompact, encodePaceCompact, mergePace, paceBounds, pacePrefixSha, type MergePaceResult, type PaceTailReq } from "./pace-codec.ts";
import { blockName, confirmIndex, indexAsk, missingBlocks, takeBlocks, takeIndex, usageIndex } from "../db/usage-days.ts";
import { dayOf, holdsWhole, sameDetailCoverage, sameOwnersCoverage, trimHeldUsage, usageDelta, usageHistoryRange, usageMetaComplete, usageSameHistoryPrefix, usageSamePricesPrefix, withPart } from "./usage-part.ts";
import { usageRollupKey } from "../views/usage-rollup.ts";
import { KEPT } from "../db/kept.ts";
import type { UsageDocMeta } from "../db/docs.ts";
import { threadAfter, threadAfterLetters } from "./thread-after.ts";
import { reprojectChatRow, sidecarOf, type SharedSidecar } from "../chat-row.ts";
import type { SharedMeta } from "../db/chats.ts";
import { work } from "../work.ts";
import { OwnHeld, marksOf, rowShared, rowWords, rowsShared, sharedPlace, sharedWhole } from "./rows-made.ts";
import { timed } from "../spent.ts";
import { MOVE_PAGE, moveLimit } from "../move.ts";
import { isOwnSurface } from "../titles.ts";
import { keepOs } from "../station-os.ts";
import * as prefs from "../prefs.ts";
import { ofAddress } from "../workspace.ts";
import { laterSleep } from "../runtime.ts";
import { FreshWatch, type AppFreshSpan, type FreshVia, type LinkSnapshot, type StationFreshSpan } from "./fresh.ts";
import type { Wake } from "../wake.ts";

export { HOST_KEY, LINK_KEY, LONG_MISSES, MISSES, OFFLINE_RETRY_MS, RECONNECT_MAX_MS, RECONNECT_MS, STREAM_IDLE_MS, STREAM_QUIET_MS, Link } from "./link.ts";
export type { EventsFor, LiveView } from "./link.ts";

export { mergePace, type MergePaceResult };
export const PACE_SWR_MS = 30_000;
export const PACE_KEEP_MS = 60_000;
const PACE_NOW_AT_HEADER = "x-stillfail-now-at";

/// A burst of `thread` events becomes one read of each thread's summary, and a burst of events naming the viewer's
/// marks one read of them.
export const EVENTS_COALESCE_MS = 400;
/// A burst of events naming the viewer's marks on a station of a workspace not in view (`#workspaceInView`) becomes one
/// read of them over this long, asked in the background: nothing shows them, and every said of every chat of every
/// station of every workspace asked again in the foreground took a phone's link and core thread from what it showed.
export const MARKS_AWAY_COALESCE_MS = 2_000;
export { PAGE, TRANSCRIPT_PAGE };
export const RECHECK_MS = 5 * 60 * 1000;
/// A read that failed in passing (a 5xx, the link dropping) is tried again after this, doubling, this many times.
export const READ_RETRY_MS = 2_000;
export const READ_RETRIES = 5;
/// How long a read that failed `n` times in a row before waits to be asked again: twice as long each time, at most
/// RECONNECT_MAX_MS.
export const retryAfter = (n: number): number => Math.min(READ_RETRY_MS * 2 ** Math.min(n, 10), RECONNECT_MAX_MS);
/// The field naming a row of each list read whole that may be asked as what changed of it (POST /changed/<list>).
const LIST_ID: Record<string, string> = { chatRows: "id", archivedRows: "id", threads: "id", sessions: "key" };
/// A station from before POST /changed/<list> reads its lists whole, and is tried again after this.
export const CHANGES_RETRY_MS = 3_600_000;
/// How much of a station's history one batch asks (POST /batch, #history): each a page of entries or a session's detail.
/// Transcripts are never in it: an agent's history is read only while something shows it (`#transcriptSpared`).
export const HISTORY_BATCH = 40;
/// A batch of the rest of it, asked while the lane is idle (`#history` `idle`): smaller, so what a person asks waits
/// behind less of it, and less of it is thrown away when it gives way.
export const HISTORY_IDLE_BATCH = 10;
/// The chats the sync brings onto the device first (`#historyReads`, what it catches up on: `#tally`): a station's latest
/// this many, and every one with something unread; and the details of its sessions at work last, this many. A count,
/// not a time: a station of hundreds of chats said in this week still has its first screen at once. Every other is
/// brought after them, only while the station's lane has nothing else to do (Priority.idle, giving way to anything
/// asked: `#history` `idle`), or as it is opened (topics.ts `start`); what is held of any is kept.
export const PRIORITY_THREADS = 20;
export const PRIORITY_SESSIONS = 20;
/// Workload windows whose ETag is held this run (`#workloadTags`), across every station.
const WORKLOAD_TAGS_HELD = 256;
/// The `asOf` a 304 of `GET /usage/workload` stands for (station/src/api/routes/usage.ts `WORKLOAD_AS_OF_HEADER`).
const WORKLOAD_AS_OF_HEADER = "x-stillfail-as-of";

/// Background history work shares the engine with page input. Give other work a turn after a small slice, and sooner
/// when a few large answers already took time. The count also bounds work when a test's clock is stopped. A slice's
/// turn is the store's (`turn`): while a page waits for its first value, the next slice waits till it has gone out.
const HISTORY_SLICE_ITEMS = 64;
const HISTORY_SLICE_MS = 8;
const HISTORY_SESSION_GROUP = 32;
/// Threads read per page of the rest (`threadPage`, Pion `HISTORY_REST_THREAD_PAGE`).
const HISTORY_REST_THREAD_PAGE = 64;

/// A session's detail as the device reads it: without its turns. Its summary says how many it had, how long they ran and
/// its latest (db/account.ts `counted`), what its every turn was read for; a station from before lists them all.
/// And its jobs that may matter now (`jobs=now`: those up, and its latest), what its list shows (jobs.ts `isCurrent`).
const sessionPath = (key: string) => `/sessions/${encode(key)}?turns=0&jobs=now`;

/// The station's events that change what a search of it finds.
/// The station's open jobs, without the chat each is in: named here from the sidebar held (views.ts `longJobs`); a
/// station from before names them all the same.
const JOBS = "/jobs?chats=0";
/// Live chats' threads (`archived=0`): an archived chat's are read by its session as it is opened (`session` detail's
/// `threads`). A station from before reads past the parameter and answers them all.
const THREADS = "/threads?archived=0";
const SEARCHED = new Set(["session", "session-removed", "thread", "thread-removed", "job", "job-removed"]);
/// The station's events that say what its reads bring too: told again on top of what a read asked before them brought
/// (retold.ts).
const RETOLD = new Set(["session", "session-pending", "session-removed", "thread-removed", "read", "chat-shared", "chat-shared-removed", "job", "job-removed", "overview", "overview-patch", "pin", "dismiss", "kept", "hidden", "muted"]);
const SHARED_RETOLD = new Set(["chat-shared", "chat-shared-removed"]);
const OVERVIEW_RETOLD = new Set(["overview", "overview-patch"]);
const MARKS_RETOLD = new Set(["hidden", "muted", "pin", "dismiss", "kept", "read"]);
const NOT_MODIFIED = Symbol("not_modified");
const overviewScope = (me: string) => `v1\x00${me}\x00${RUNTIMES.join(",")}\x001`;
const marksScope = (me: string) => `v1\x00${me}`;
const sharedScope = (me: string, selves: readonly string[]) => `v1\x00${me}\x00${selves.join(",")}\x00${currentLang()}\x00${RUNTIMES.join(",")}`;
/// What no log of a station's events keeps and the topics that show it: read as the stream opens only where one of them
/// is in use (a page or card shows it, or a view made of it is watched: a chat's bar its station's screens, Home's long
/// jobs the screens and terminals of its workspace's), else owed and read once one is (`owedShown`). A device following
/// several workspaces read every station's of all of them at every start for nothing shown.
const SHOWN_BY: Record<OwedRead, readonly string[]> = {
  screens: ["screens", "screenCard"],
  terminals: ["terminals", "terminalCard"],
  machineLogins: ["machineLogins", "machineLogin", "machineLoginScreen"],
};
/// Where each is held in a link's memory: read on this link once there.
const HELD_AT: Record<OwedRead, string> = { screens: "screens", terminals: "terminals", machineLogins: logins.HELD };

function overviewPatchTouches(data: unknown, key: string): boolean {
  if (key === "profiles" && isObject(get(data, "profilesPatch"))) return true;
  const set = get(data, "set");
  if (isObject(set) && Object.prototype.hasOwnProperty.call(set, key)) return true;
  const del = get(data, "del");
  return Array.isArray(del) && del.includes(key);
}

/// Which rows of a list its station makes for everyone a change makes again (#remake): those of their ids (a row's id
/// is its agent's session key), of their threads, or all of them.
type Rows = { ids?: readonly string[]; threads?: readonly number[]; whole?: boolean };

/// How long the words of a search stay as they are before the stations are asked what they find.
export const SEARCH_SETTLE_MS = 150;
/// A station's changes ask the searches of it shown again at most this often: a busy station tells of its chats many
/// times a second, each search asked again a search of the machine's files there.
export const SEARCH_STALE_MS = 2_000;
/// How long after a station's resources stream ended it is opened again; and how long one that tells them is waited on
/// after its last before the stream is taken for gone.
export const RESOURCES_EVERY_MS = 5_000;
const RESOURCES_SILENT_MS = 4 * RESOURCES_EVERY_MS;

const u64 = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
/// A row's id as text (sessions' and chats' are strings, threads' numbers).
const idText = (v: unknown): string | null => (typeof v === "string" ? v : typeof v === "number" ? String(v) : null);

/// One `step` event, as useLiveSession applies it. `held`: how far the transcript held here goes (its last item's number
/// and one), kept with a step as it ends. A new main step replaces thinking or writing even if its end never came.
/// Tools and subagents can run in parallel. A responding phase can follow the start of the current step.
export function applyStep(view: LiveView, event: unknown, now: number, held = 0): void {
  const kind = str(get(event, "kind")) ?? "";
  const id = get(event, "id") ?? null;
  if (kind === "phase") {
    const phase = get(event, "phase") ?? null;
    const replace = phase === "requesting" || phase === "working";
    let dropAny = false;
    for (const step of view.steps) {
      if (endedModelStep(step) || (replace && isMainModelStep(step))) {
        dropAny = true;
        break;
      }
    }
    if (dropAny) {
      view.steps = view.steps.filter((step) => !endedModelStep(step) && !(replace && isMainModelStep(step)));
    }
    view.phase = { phase, since: Math.round(now) };
  } else if (kind === "start") {
    const subagent = get(event, "subagent") === true;
    let startedAt: unknown;
    let foundPrev = false;
    const kept: unknown[] = [];
    for (const step of view.steps) {
      if (equal(get(step, "id"), id)) {
        if (!foundPrev) {
          startedAt = get(step, "startedAt");
          foundPrev = true;
        }
      } else if (subagent || (!endedModelStep(step) && !isMainModelStep(step))) {
        kept.push(step);
      }
    }
    const input = get(event, "input");
    const step: Record<string, unknown> = { id, step: get(event, "step") ?? null, input: typeof input === "string" ? input : "", startedAt: typeof startedAt === "number" ? startedAt : Math.round(now) };
    const tool = get(event, "tool");
    if (typeof tool === "string" && tool !== "") step.tool = tool;
    if (subagent) step.subagent = true;
    const parent = get(event, "parent");
    if (typeof parent === "string" && parent !== "") step.parent = parent;
    kept.push(step);
    view.steps = kept;
  } else if (kind === "end") {
    // On new steps: the ones there are in the live topic's value as it was made (shared).
    let matchIdx = -1;
    for (let i = 0; i < view.steps.length; i++) {
      const s = view.steps[i];
      if (isObject(s) && equal(get(s, "id"), id)) {
        matchIdx = i;
        break;
      }
    }
    if (matchIdx >= 0) {
      const out = view.steps.slice();
      for (let i = matchIdx; i < out.length; i++) {
        const s = out[i];
        if (isObject(s) && equal(get(s, "id"), id)) out[i] = { ...s, ended: true, held };
      }
      view.steps = out;
    }
  }
}

function isMainModelStep(step: unknown): boolean {
  const kind = get(step, "step");
  return get(step, "subagent") !== true && (kind === "thinking" || kind === "text");
}

function endedModelStep(step: unknown): boolean {
  return get(step, "ended") === true && get(step, "subagent") !== true && get(step, "step") !== "tool";
}

/// Of the steps that `applyStep` kept, show each until the transcript advances past its end.
export function stepShown(step: unknown, held: number): boolean {
  if (get(step, "ended") !== true) return true;
  const at = get(step, "held");
  return typeof at === "number" && held <= at;
}

/// How long a folder's watch waits before opening its stream again after it failed: doubling, up to WATCH_AGAIN_MAX_MS.
const WATCH_AGAIN_MS = 1_000;
const WATCH_AGAIN_MAX_MS = 30_000;

export class StationsSync {
  /// Reads held on the device that their station has not taken yet (`read`), by `<address>\u0001<thread>`.
  readonly #heldReads = new Map<string, number>();
  readonly #core: Inner;
  readonly requests: Requests;
  /// What its stations hold that is only added to (threads' entries, sessions' transcripts), kept in sync by number.
  readonly channels: Channels;
  /// Its stations' links: their streams, opened and tried again (link.ts).
  readonly #links: Links;
  /// What their streams told while a read was out, to tell again on top of what it brings.
  readonly #retold = new Retold();
  /// Tells of a row while its post-restore read is out invalidate that answer.
  readonly #restoreVersions = new Map<string, number>();
  /// The transcripts of the histories shown whose reads failed, how many times in a row.
  readonly #transcriptMisses = new Map<string, number>();
  readonly #transcriptAgain = new Set<string>();
  /// The stations whose searches shown are to be asked again once SEARCH_STALE_MS is up.
  readonly #staleSearches = new Set<string>();
  /// Pending debounce timers for `stationSearch` requests, keyed by `topicKey(topic)`.
  readonly #searchTimers = new Map<string, Fiber.Fiber<void, never>>();
  /// Active or pending `stationSearch` topics, keyed by `topicKey(topic)`, so stale ones can be cancelled when superseded.
  readonly #searches = new Map<string, Topic>();
  /// A usage preparation can take many bounded batches; it has its own cancellable stream, outside the sync lane.
  readonly #usageReading = new Map<string, { link: Link; fiber: Fiber.Fiber<void, never> | null }>();
  /// Stations whose `/usage` request is out now (its HTTP answer not yet come; never its retry's wait).
  readonly #usageHttpInFlight = new Map<string, object>();
  /// Workload windows held while the station's `/usage` read goes (out, or waiting its turn): each goes as that read's
  /// answer comes (or it goes unsent), so a window's read never takes the station's bulk reader from it.
  readonly #deferredWorkloads = new Map<string, Map<string, Topic>>();
  /// The earliest call a station's `usage` event said was recorded since that no read has covered yet (ms), whatever link
  /// it came on: a part read for it lost with its link (or failed) is read again from that day, never only from the
  /// day what is held was confirmed, which a call recorded late but made before it would fall behind.
  /// `whole`: an event said no day (or one before the 60 days: the history moved), so the next read is whole. `seq`
  /// counts what was told, so a read begun before an event lets go of nothing it did not cover.
  readonly #usagePending = new Map<string, { from: number | null; whole: boolean; seq: number }>();
  /// `/usage` reads out at once across stations (by address), the rest waiting their turn (read-slots.ts).
  readonly usageSlots = new ReadSlots(USAGE_BUDGET);
  /// `/usage/workload` reads out at once across stations (by topic key), the rest waiting their turn.
  readonly workloadSlots = new ReadSlots(WORKLOAD_BUDGET);
  /// `/profiles/pace` reads out at once across stations (by address), the rest waiting their turn.
  readonly paceSlots = new ReadSlots(PACE_BUDGET);
  /// Per-station background reconnect fan-out permits (`also` parts in `snapshot`), capped across stations.
  readonly reconnectBgSlots = new ReadSlots(RECONNECT_BG_BUDGET, RECONNECT_BG_MOST);
  readonly #reconnectBgToken = new Map<string, number>();
  #reconnectBgSeq = 0;
  /// Archived-chat page reads out at once across stations (by address), the rest waiting their turn.
  readonly archiveSlots = new ReadSlots(ARCHIVE_BUDGET, ARCHIVE_MOST, ARCHIVE_COLD);
  readonly #archiveWaiting = new Map<string, { what: string; priority: number; work: () => Effect.Effect<void, CoreError> }>();
  readonly #archiveSlotToken = new Map<string, number>();
  #archiveSlotSeq = 0;
  #archivePumpScheduled = false;
  /// The windows waiting a workload place, by topic key.
  #workloadsQueued = 0;
  readonly #workloadWaiting = new Map<string, Topic>();
  /// The workload windows' reads out, by `<address>\n<path>`: whose read slot an answer's bytes weigh (`#slotsHeard`).
  readonly #workloadOut = new Map<string, string>();
  /// Each window's ETag as its station answered it (`<address>\n<workloadKey>`), asked with it again: 304 (0 B) where
  /// nothing was written there since. Held this run, for at most `WORKLOAD_TAGS_HELD` windows.
  readonly #workloadTags = new Map<string, string>();
  /// What the station topics want of a stream beyond what the sync wants (host samples, logs, logins, open sessions, rates).
  wanted: (address: string) => { host: boolean; logs: [string, number][]; logins?: string[]; open?: string[]; rates?: boolean } = () => ({ host: false, logs: [] });
  /// What a station holds beyond the records (link, live views, host, logs), as its readers see it change.
  readonly seen = new Seen();
  /// Told when what a station holds beyond the records changed, after its readers (`seen`).
  onTouched: (address: string, what: "link" | "live" | "host" | "log" | "errors" | "screens" | "terminals" | "logins" | "loginScreen", key?: string) => void = () => {};

  onChange(address: string, what: "link" | "live" | "host" | "log" | "errors" | "screens" | "terminals" | "logins" | "loginScreen", key?: string): void {
    this.seen.touch(address, what === "errors" ? "log" : what, key);
    this.onTouched(address, what, key);
    if (what === "link") {
      this.#pushFreshLink(address);
      const waiting = this.#linkWaits.get(address);
      this.#linkWaits.delete(address);
      if (waiting) Deferred.doneUnsafe(waiting, Effect.void);
      const any = this.#anyLinkChange;
      this.#anyLinkChange = null;
      if (any !== null) Deferred.doneUnsafe(any, Effect.void);
      this.#roundOver(address);
    }
  }

  #fresh!: FreshWatch;
  #freshDeadline: Fiber.Fiber<void, never> | null = null;
  readonly #freshMeta = new Map<string, { resumed?: boolean; via?: FreshVia }>();
  // Bridges `setLink("online")` and `afresh`/`goesOn` so `FreshWatch` never finishes on the transient `online && catching==null` window.
  readonly #freshOpening = new Set<string>();

  #freshViaOf(via: string | null | undefined): FreshVia | undefined {
    if (!via) return undefined;
    if (via === "hub" || via === "direct" || via === "lan" || via === "tailnet" || via === "relay") return via;
    return "relay";
  }

  #pushFreshLink(address: string): void {
    const link = this.#links.get(address);
    if (!link) return;
    const state = typeof link.state.state === "string" ? link.state.state : "connecting";
    if (state !== "online") {
      this.#freshMeta.delete(address);
      this.#freshOpening.delete(address);
    }
    const cause = typeof link.state.cause === "string" ? link.state.cause : undefined;
    const presumedOff = cause === "lock" || link.state.old !== undefined || cause === "station";
    const catching = link.catching !== null
      ? (link.catching.tallied ? "behind" : "checking")
      : (state === "online" && this.#freshOpening.has(address) ? "checking" : "none");
    const behind = link.catching?.tallied ? link.catching.behind.size : 0;
    const meta = this.#freshMeta.get(address);
    const snap: LinkSnapshot = {
      inScope: this.#workspaceInView(ofAddress(address)),
      presumedOff,
      state,
      cause,
      catching,
      behind,
      resumed: meta?.resumed,
      via: meta?.via,
    };
    this.#fresh.onLink(address, snap, this.#core.host.monotonicMs(), this.#core.host.nowMs());
  }

  #emitAppFresh(s: AppFreshSpan): void {
    const span = this.#core.tracer.always("app.fresh", Kind.Internal);
    span.set("stillfail.fresh.trigger", s.trigger);
    span.set("stillfail.fresh.outcome", s.outcome);
    if (s.stage !== undefined) span.set("stillfail.fresh.stage", s.stage);
    if (s.online_ms !== undefined) span.set("stillfail.fresh.online_ms", s.online_ms);
    if (s.tallied_ms !== undefined) span.set("stillfail.fresh.tallied_ms", s.tallied_ms);
    if (s.fresh_ms !== undefined) span.set("stillfail.fresh.fresh_ms", s.fresh_ms);
    if (s.verified_ms !== undefined) span.set("stillfail.fresh.verified_ms", s.verified_ms);
    span.set("stillfail.fresh.stale_ms", s.stale_ms);
    if (s.away_ms !== undefined) span.set("stillfail.fresh.away_ms", s.away_ms);
    span.set("stillfail.fresh.stations", s.stations);
    span.set("stillfail.fresh.stations_off", s.stations_off);
    if (s.network_changes !== undefined) span.set("stillfail.fresh.network_changes", s.network_changes);
    if (s.retries !== undefined) span.set("stillfail.fresh.retries", s.retries);
    if (s.regressions !== undefined) span.set("stillfail.fresh.regressions", s.regressions);
    if (s.frozen) span.set("stillfail.fresh.frozen", true);
    span.end();
  }

  #emitStationFresh(s: StationFreshSpan): void {
    const span = this.#core.tracer.always("station.fresh", Kind.Internal);
    span.set("stillfail.station", s.station);
    span.set("stillfail.fresh.trigger", s.trigger);
    span.set("stillfail.fresh.end", s.end);
    if (s.stage !== undefined) span.set("stillfail.fresh.stage", s.stage);
    if (s.cause !== undefined) span.set("stillfail.fresh.cause", s.cause);
    if (s.online_ms !== undefined) span.set("stillfail.fresh.online_ms", s.online_ms);
    if (s.tallied_ms !== undefined) span.set("stillfail.fresh.tallied_ms", s.tallied_ms);
    if (s.fresh_ms !== undefined) span.set("stillfail.fresh.fresh_ms", s.fresh_ms);
    span.set("stillfail.fresh.stale_ms", s.stale_ms);
    span.set("stillfail.fresh.tries", s.tries);
    span.set("stillfail.fresh.backoff_ms", s.backoff_ms);
    if (s.seldom) span.set("stillfail.fresh.seldom", true);
    if (s.presumed_off) span.set("stillfail.fresh.presumed_off", true);
    if (s.resumed !== undefined) span.set("stillfail.fresh.resumed", s.resumed);
    span.set("stillfail.fresh.behind", s.behind);
    if (s.via !== undefined) span.set("stillfail.fresh.via", s.via);
    if (s.frozen) span.set("stillfail.fresh.frozen", true);
    span.end();
  }

  #cancelFreshDeadline(): void {
    const f = this.#freshDeadline;
    if (f) {
      this.#freshDeadline = null;
      this.#core.runner.interrupt(f as Fiber.Fiber<unknown, unknown>);
    }
  }

  onShown(shown: boolean): void {
    this.#fresh.onShown(shown, this.#core.host.monotonicMs(), this.#core.host.nowMs());
  }

  onWake(wake: Wake): void {
    // Ignore targeted background wakes (e.g. iOS push fetch for one station) so they do not clobber a global look.
    if (wake.target !== null) return;
    this.#fresh.onWake(wake.away, wake.network, wake.retry, this.#core.host.monotonicMs(), this.#core.host.nowMs());
    this.requests.wire.noteWake?.(wake.network || wake.retry, wake.checksConnections() || wake.suspectsConnections(), wake.away);
  }

  areActiveStationsFresh(): boolean {
    return this.#fresh.areActiveStationsFresh();
  }

  /// Those waiting for a station's link to change (`#linkChange`).
  readonly #linkWaits = new Map<string, Deferred.Deferred<void>>();

  /// Until the station's link changes (it came up, say).
  #linkChange(address: string): Effect.Effect<void> {
    let waiting = this.#linkWaits.get(address);
    if (!waiting) {
      waiting = Deferred.makeUnsafe<void>();
      this.#linkWaits.set(address, waiting);
    }
    return Deferred.await(waiting);
  }
  /// The loopback relays of logins this device takes the callback of.
  readonly relays: Relays;
  /// Told of entries that came as they were said (an event): they come in with a motion.
  onTold: (address: string, id: number, entries: unknown[]) => void = () => {};
  /// What other parts read of a station whenever it is read again (its stream opened afresh), each a task of its own
  /// (the vault's: views/vault.ts); and hear of its events they know.
  /// `resume`: read whole again as its stream comes back resumed; `resumed`: what it asks then, where it says (a part
  /// that owes the station something: views/presets.ts), instead.
  readonly also: { read(address: string): Effect.Effect<void, CoreError>; event(address: string, name: string, data: unknown, readGen?: number, again?: boolean): void; resume?: boolean; resumed?(address: string): Effect.Effect<void, CoreError> }[] = [];

  constructor(core: Inner, wire: StationWire) {
    this.#core = core;
    this.requests = new Requests(core, wire);
    this.requests.etagScope = (station) => `${core.store.authGen.globalGen}:${core.store.authGen.workspaceAuthGen(ofAddress(station))}`;
    this.#fresh = new FreshWatch({
      onApp: (s) => this.#emitAppFresh(s),
      onStation: (s) => this.#emitStationFresh(s),
      armDeadline: (ms) => {
        this.#cancelFreshDeadline();
        const over = Effect.sync(() => {
          this.#freshDeadline = null;
          this.#fresh.onDeadline(core.host.monotonicMs(), core.host.nowMs());
        });
        this.#freshDeadline = core.runner.fork(Effect.andThen(laterSleep(ms), over)); // timer: the end of what is measured
      },
      cancelDeadline: () => this.#cancelFreshDeadline(),
    });
    this.#links = new Links(core, this.requests, {
      wanted: (address) => {
        // Live events only of the sessions shown (`spare`), but while a station's rates are (they are every session's).
        const w = this.wanted(address);
        const spare = w.rates ? null : [...new Set(w.open ?? [])].sort();
        return { host: w.host, logs: w.logs, logins: w.logins, spare };
      },
      afresh: (address, ctx) => this.snapshot(address, ctx),
      goesOn: (address, how) => this.#goesOn(address, how),
      event: (address, name, raw, again, streamReadGen) => this.onEvent(address, name, raw, again, streamReadGen),
      toldMissed: (address) => this.#tally(address),
      changed: (address, what) => what === "lastSeen" ? this.seen.touch(address, what) : this.onChange(address, what),
      ratesOpened: (address, supported) => {
        const link = this.#links.get(address);
        if (!link) return;
        link.rates.clear();
        link.ratesSupported = supported;
        this.seen.touch(address, "rates");
      },
      gone: (address) => {
        this.channels.forget(address);
        this.paceSlots.forget(address);
        this.#pacePump();
        this.requests.etagCache.deleteWhere((k) => k.startsWith(`${address}\n`));
        this.reconnectBgSlots.forget(address);
        this.#reconnectBgToken.delete(address);
        this.#reconnectBgPump();
        this.#archiveWaiting.delete(address);
        this.#archiveSlotToken.delete(address);
        this.archiveSlots.forget(address);
        this.#archivePump();
      },
      links: (workspace) => this.linksWorkspace(workspace),
      later: (workspace) => this.#later(workspace),
      inViewFirst: () => this.#inViewFirst(),
      freshTry: (address) => this.#fresh.onTry(address),
      freshBackoff: (address, waitMs, seldom) => this.#fresh.onBackoff(address, waitMs, seldom),
      freshHeard: (address) => {
        if (this.#fresh.isVerifying()) this.#fresh.onHeard(address, core.host.monotonicMs(), core.host.nowMs());
      },
      freshOpening: (address) => {
        this.#freshOpening.add(address);
      },
      freshOpened: (address, resumed, via) => {
        this.#freshOpening.delete(address);
        this.#freshMeta.set(address, { resumed, via: this.#freshViaOf(via) });
        this.#pushFreshLink(address);
      },
    });
    // A thread caught up on brought its latest: one less to catch up on.
    core.data.onLogChange((table, station, id) => {
      if (table === "entry") this.#caughtUp(station, Number(id));
    });
    // Drop cached protected memory synchronously on any auth boundary (including offline links and non-downgrade transitions)
    // and immediately re-fetch active protected topics on reachable stations so the UI never stays empty.
    core.store.authGen.onBoundary((event) => {
      const ws = event.kind === "global" ? null : event.kind === "workspace" ? event.workspace : undefined;
      if (ws === undefined) return;
      this.clearProtectedMemory(ws);
      this.#refetchProtectedInUse(ws);
    });
    // Re-notify cold-start `screens`/`terminals` when workspace authDigest is seeded after initial compute.
    core.store.authGen.onWorkspaceDigestSeeded((ws) => {
      for (const link of this.#links.values()) {
        const address = link.addr.toString();
        if (ofAddress(address) === ws) {
          this.onChange(address, "screens");
          this.onChange(address, "terminals");
        }
      }
    });
    // Nothing left to bring of a station: what is still behind is not coming now (read again later, as the sync goes).
    core.scheduler.onIdle = (lane) => this.#lull(lane);
    // (a lane that may start something now: a read waiting its turn behind it may take a place free)
    core.scheduler.onReady = () => {
      if (this.usageSlots.waiting > 0) this.#usagePump();
      if (this.workloadSlots.waiting > 0) this.#workloadPump();
      if (this.paceSlots.waiting > 0) this.#pacePump();
      if (this.archiveSlots.waiting > 0) this.#scheduleArchivePump();
    };
    // A job's card shown: what is held of it stays, and what its station tells of it is written though it is over.
    core.data.jobShown = (station, id) => core.store.inUse({ topic: "job", station, id });
    this.requests.onAnswered = (station, requests, bytes) => this.#links.answered(station.toString(), requests, bytes);
    // The Hub serving a station again: one waiting to reconnect tries now, as the cloud saying it came online does.
    this.requests.wire.onServesAgain?.((address) => this.#links.cameOnline(address));
    this.requests.onReplied = (station, path, status, bytes, sent) => {
      this.#rounds.get(station.toString())?.round.replied(path, status, bytes, sent);
      this.#slotsHeard(station.toString(), path, bytes);
    };
    this.requests.onStreamed = (station, path, bytes) => {
      if (isEvents(path)) this.#rounds.get(station.toString())?.round.streamed(bytes);
      else this.#slotsHeard(station.toString(), path, bytes);
    };
    this.relays = new Relays(core);
    this.relays.onChange = (station) => this.onChange(station, "logins");
    this.channels = new Channels(heldIn(core.data, (station, key) => this.#transcriptSpared(station, key), (station, key) => this.#transcriptWhole(station, key)), {
      read: (station, path, options) => Effect.suspend(() => this.requests.call(this.#links.get(station)?.addr ?? StationAddr.parse(station), "GET", path, null, options)),
      reached: (station) => this.#links.has(station) && this.reachable(station),
      enqueue: (station, task, priority, work) => this.#enqueue(station, task, priority, work),
      later: (station, work) => {
        const link = this.#links.get(station);
        if (link) core.runner.fork(Effect.sleep(EVENTS_COALESCE_MS).pipe(Effect.andThen(work)), link.scoped);
        else core.runner.fork(work);
      },
      now: () => core.host.monotonicMs(),
      firstWaiting: () => core.store.firstValuesPending(),
      turn: () => core.store.turn(),
      answered: (channel, error, nothing, answer) => this.#channelAnswered(channel, error, nothing, answer),
    });
  }

  get wire(): StationWire {
    return this.requests.wire;
  }

  // ── its links ──

  /// Most recent direct contact on this device, in seconds, including what a previous run observed.
  lastSeen(address: string): number | null {
    this.seen.read(address, "lastSeen");
    const link = this.#links.get(address);
    const at = link ? link.memory.get(LAST_SEEN) : this.#core.data.stationMemory(address, LAST_SEEN);
    return typeof at === "number" ? at : null;
  }

  flushLastSeen(): void {
    for (const link of this.#links.values()) {
      try {
        link.memory.flush(LAST_SEEN);
      } catch {
        // Best-effort flush per link so one failure does not skip the rest.
      }
      if (link.pace !== null && link.pace.dirty) {
        try {
          this.#writePaceNow(link.addr.toString(), link.pace);
        } catch {
          // Best-effort flush per link so one failure does not skip the rest.
        }
      }
    }
  }

  link(address: string): Link | undefined {
    return this.#links.get(address);
  }

  /// Whether the station is worth asking now: not while its link has found it down.
  reachable(address: string): boolean {
    return this.#links.reachable(address);
  }

  /// Whether the station is taken for down now (link.ts `down`).
  down(address: string): boolean {
    return this.#links.down(address);
  }

  /// Whether its link is up now (link.ts `online`).
  online(address: string): boolean {
    return this.#links.online(address);
  }

  /// Whether station `address`'s stream is currently catching up for `thread` after an absence, and its catch-up epoch.
  catchUpState(address: string, thread: number | null): { catching: boolean; epoch: number } {
    const link = this.#links.get(address);
    const c = link?.catching;
    const catching = c != null && (!c.tallied || (thread !== null && c.behind.has(thread)));
    return { catching, epoch: link?.catchingEpoch ?? 0 };
  }

  /// Reconciles station links, linked Cloud workspace/feedback sync, Hub links, and Hub connector discovery
  /// against the currently linked workspaces (`linksWorkspace`).
  reconcile(): void {
    this.#links.reconcile();
    this.#core.cloudSync?.syncLinkedWorkspaces();
    this.requests.wire.reconcileWorkspaces?.();
    this.#core.hubConnectors?.reconcile();
  }

  /// still.fail cloud says the station came online: one waiting to reconnect tries now.
  cameOnline(address: string): void {
    this.#links.cameOnline(address);
  }

  /// still.fail cloud is reached again after it was not: the device's network is back, and every station waiting to
  /// reconnect tries now.
  networkBack(): void {
    this.#links.networkBack();
  }

  /// Why each station down is not reached is said anew (link.ts `recause`).
  recause(): void {
    this.#links.recause();
  }

  /// Opens the station's stream for what it is wanted for now, unless the one open gives that (or `anew`).
  openEvents(address: string, anew: boolean, keepHandover = false): void {
    this.#links.openEvents(address, anew, keepHandover);
  }

  /// Workspaces temporarily held linked for an in-flight cross-workspace action (e.g. `xshare` under `otherWorkspaces: "off"`).
  readonly #heldWorkspaces = new Map<string, number>();

  /// Temporarily keeps `workspace` linked while an active cross-workspace operation talks to its stations.
  holdWorkspace(workspace: string): () => void {
    const prev = this.#heldWorkspaces.get(workspace) ?? 0;
    this.#heldWorkspaces.set(workspace, prev + 1);
    if (prev === 0 && !prefs.otherWorkspacesOn(this.#core.data)) {
      this.reconcile();
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const cur = this.#heldWorkspaces.get(workspace) ?? 0;
      if (cur <= 1) {
        this.#heldWorkspaces.delete(workspace);
        if (!prefs.otherWorkspacesOn(this.#core.data)) {
          this.reconcile();
        }
      } else {
        this.#heldWorkspaces.set(workspace, cur - 1);
      }
    };
  }

  /// Whether `workspace`'s stations are linked: every workspace's, unless the device follows only those in view
  /// (`prefs.otherWorkspaces` off), then those the UIs show (the one last open while none says).
  linksWorkspace(workspace: string): boolean {
    if (prefs.otherWorkspacesOn(this.#core.data)) return true;
    if ((this.#heldWorkspaces.get(workspace) ?? 0) > 0) return true;
    const current = this.#core.attention?.attend.currentWorkspaces() ?? null;
    if (current !== null) return current.has(workspace);
    const last = prefs.lastWorkspace(this.#core.data);
    return last === null || last === workspace;
  }

  /// Whether `workspace`'s stations are dialed `OTHER_WORKSPACE_DELAY_MS` after those of the workspace in view (or last
  /// open while no UI says): only while the device follows the others too and one is known.
  #later(workspace: string): boolean {
    return prefs.otherWorkspacesOn(this.#core.data) && !this.#workspaceInView(workspace);
  }

  /// Whether `workspace` is the one in view: one a UI shows (or says, none shown), else the one last open while no UI
  /// says and it is still the viewer's; none known, every one is. Only those in view have the rest of their stations'
  /// history brought (`#history` `idle`); the others keep what they catch up on first, and the rest waits for them.
  #workspaceInView(workspace: string): boolean {
    const current = this.#core.attention?.attend.currentWorkspaces() ?? null;
    if (current !== null) return current.has(workspace);
    const last = prefs.lastWorkspace(this.#core.data);
    if (last === null || !this.#core.workspaces.owned().some(([id]) => id === last)) return true;
    return last === workspace;
  }

  /// Until the workspace in view had its first round (link.ts `Told.inViewFirst`): each of its stations linked reached
  /// and knowing what it is behind on (`catching` tallied or done), or found down, and then no page waiting on the store
  /// (`store.answered`). Told by its links changing (`onChange` `link`).
  #inViewFirst(): Effect.Effect<void> {
    return Effect.suspend(() => {
      if (this.#inViewHadFirst()) return this.#core.store.answered();
      if (this.#anyLinkChange === null) this.#anyLinkChange = Deferred.makeUnsafe<void>();
      return Effect.andThen(Deferred.await(this.#anyLinkChange), this.#inViewFirst());
    });
  }

  #inViewHadFirst(): boolean {
    for (const link of this.#links.values()) {
      if (!this.#workspaceInView(ofAddress(link.address))) continue;
      const state = link.state.state;
      if (state === "connecting" || state === "reconnecting") return false;
      if (state === "online" && link.catching !== null && !link.catching.tallied) return false;
    }
    return true;
  }

  /// Done as any station's link changes (`#inViewFirst`).
  #anyLinkChange: Deferred.Deferred<void> | null = null;

  /// The number of the station's latest stream, handed over or not (link.ts `Link.stream`); 0 while none opened.
  streamOf(address: string): number {
    return this.#links.get(address)?.stream ?? 0;
  }

  /// Whether a station of `workspace` waits to be dialed behind the workspace in view (link.ts `reconcile`).
  dialsLaterIn(workspace: string): boolean {
    return this.#links.waitsIn(workspace);
  }

  /// Until no station of `workspace` (of any, none named) waits to be dialed behind the workspace in view (link.ts
  /// `dialed`): background reads that would dial them ask them as they are dialed instead.
  dialed(workspace?: string): Effect.Effect<void> {
    return this.#links.dialed(workspace);
  }

  /// The workspaces in view as links were last kept for them (`focusMoved`).
  #linkedFor = "";
  #freshFocusKey = "";

  /// A UI's focus or workspace changed: where the device follows only the workspaces in view, the stations of one
  /// switched to are linked and those of one left let go.
  focusMoved(): void {
    this.#core.meshNow()?.refreshIdle?.();
    // (a link of a workspace switched to, waiting behind the one in view after a wake: no longer)
    this.#links.focusChanged();
    this.#idleFollowsFocus();
    // (the viewer's marks of a workspace switched to, waiting in the background: behind what it shows now)
    for (const link of this.#links.values()) {
      const address = link.addr.toString();
      if (link.own && this.#core.scheduler.queued(address, `${address} marks`) && this.#workspaceInView(ofAddress(address))) this.#marksAsk(address);
    }
    const current = this.#core.attention?.attend.currentWorkspaces() ?? null;
    const key = current === null ? "" : [...current].sort().join("\u0001");
    if (key !== this.#freshFocusKey) {
      this.#freshFocusKey = key;
      for (const link of this.#links.values()) this.#pushFreshLink(link.address);
      this.#fresh.onWorkspaceFocus(this.#core.host.monotonicMs(), this.#core.host.nowMs());
    }
    if (prefs.otherWorkspacesOn(this.#core.data)) {
      this.#linkedFor = "";
      // (a workspace switched to whose stations wait behind the one in view: dialed now)
      if (this.#links.waiting()) this.reconcile();
      return;
    }
    if (key === this.#linkedFor) return;
    this.#linkedFor = key;
    this.reconcile();
  }

  /// The rest of the stations' histories follows the workspace in view (`#workspaceInView`): of one switched to, taken up
  /// where it was (or looked for, where it never was); of one left, a batch under way gives way, what did not come put
  /// back for when it is in view again.
  #idleFollowsFocus(): void {
    for (const link of this.#links.values()) {
      const address = link.addr.toString();
      if (this.#workspaceInView(ofAddress(address))) {
        if (this.reachable(address)) this.#idleOn(address, link);
      } else if (link.idleLeft !== null) {
        const left = link.idleLeft;
        link.idleLeft = null;
        Deferred.doneUnsafe(left, Effect.void);
      }
    }
  }

  /// A database has room again (data.ts `onRoomAgain`): the histories shown of the stations kept in it, left as they
  /// were while it had none, are read up to date. No other transcript is read (`#transcriptSpared`); a station not
  /// reached reads those shown as its stream comes back (`#catchUpShown`).
  roomAgain(kept: (station: string) => boolean): void {
    for (const topic of this.#core.store.liveTopics()) {
      if (topic.topic !== "live" || typeof topic.station !== "string" || !kept(topic.station) || !this.#core.store.watched(topic)) continue;
      if (this.#links.has(topic.station) && this.reachable(topic.station)) this.channels.bring(transcriptOf(topic.station, String(topic.key)), Priority.shown, "latest");
    }
  }

  replayWrites(affected: (station: string) => boolean): void {
    this.#links.replayWrites(affected);
  }

  /// Whether a session's transcript is left as it is: no page shown watches its `live` topic (its history, its agent's
  /// card, a chat that reads what it said in Slack from it: views.ts `#sources`; one let go of lets it go at once,
  /// views.ts `idle`). Never swept in the background, nor written from what a stream tells (which tells of none but those
  /// shown, `spare`): read as it is shown, what came since then, and what was read of it before stays on the device.
  #transcriptSpared(address: string, key: string): boolean {
    return !this.#core.store.watched({ topic: "live", station: address, key });
  }

  /// Whether a session's transcript shown is gone back in, a page each time it is brought (channels.ts `next`), down to
  /// its first entry: only when a chat reads what its agent said in Slack from it (views.ts `#sentElsewhere`). History
  /// pages and agent cards read their latest page and load older pages on demand via `history.older`.
  #transcriptWhole(address: string, key: string): boolean {
    return this.#core.data.slackSaidRead(address, key);
  }

  #transcriptLetGo(address: string, key: string): boolean {
    return this.#core.data.evicted("transcript", address, key) || this.#core.data.transcriptOverBudget(address, key) || this.#transcriptSpared(address, key);
  }

  /// A stream opened going on from where the device was in its station's events: nothing is read again but the
  /// channels a UI shows where the stream was away, asked what came after what is held of them (what is shown does not
  /// hang on all of it having been told). Taken up from where a core before this one was, the station's history is
  /// swept as a reading of everything would. A cursor from before attachment revisions also
  /// needs the threads list once, even if the stream has nothing to replay.
  #goesOn(address: string, how: { away: boolean; restored: boolean }): void {
    if (how.away || how.restored) this.checkRestores(address);
    if (how.away || how.restored) this.#catchingFrom(address, true);
    if (how.away) this.#catchUpShown(address);
    else if (this.#core.store.inUse({ topic: "stationUsage", station: address })) this.usageShown(address);
    // Its jobs' list: what the stream told since its cursor is told again (RETOLD), so a list held of before is as
    // current as a read of it once the stream goes on; read only where none was ever answered here.
    const link = this.#links.get(address);
    if (link && !link.jobsRead) {
      if (this.#core.data.listed(address, "jobs")) {
        link.jobsRead = true;
        this.jobUnheld(address);
        this.onChange(address, "link");
      } else this.#enqueue(address, "jobs", Priority.shown, this.#read(address, { topic: "jobs", station: address }, JOBS));
    }
    // Its screens and its logins are held in its link's memory, not its log of events (what was kept of them shows
    // meanwhile): its screens read again whenever the stream was not there to hear them change, both once a run.
    const memory = link?.memory;
    if (how.away || how.restored || memory?.fresh("screens") !== true) this.#readOrOwe(address, "screens");
    // Its terminals: once a run; a stream that comes back is told the list it missed (the station keeps its latest).
    if (memory?.fresh("terminals") !== true) this.#readOrOwe(address, "terminals");
    if (memory?.fresh(logins.HELD) !== true) this.#readOrOwe(address, "machineLogins");
    // A part's kept data may have been written by an older core or station. A resumed stream only tells what changed
    // since its cursor; parts that need a fresh whole read ask for one after an absence.
    if (how.away || how.restored) {
      for (const [i, part] of this.also.entries()) {
        if (part.resumed) this.#enqueue(address, `also/${i}`, Priority.background, part.resumed(address));
        else if (part.resume) this.#enqueue(address, `also/${i}`, Priority.background, part.read(address));
      }
    }
    if (how.restored && link) {
      if (this.#core.data.of(address)?.needsAttachmentCheck(address) && !this.#core.scheduler.queued(address, `${address} threads`)) {
        this.#enqueue(address, "threads", Priority.background, this.#read(address, { topic: "threads", station: address }, THREADS, undefined, null, 0, undefined, true));
      }
      if (link.own === null && !this.#core.scheduler.queued(address, `${address} chats`)) {
        link.marksPending = true;
        this.#enqueue(address, "chats", Priority.shown, this.#marksWhole(address));
      }
      if (link.sharedRows === null && !this.#core.scheduler.queued(address, `${address} shared`)) {
        this.#enqueue(address, "shared", Priority.shown, this.#sharedWhole(address));
      }
    }
    if (how.restored) this.#historyStart(address);
    if (link) this.#resumeAttachments(link);
  }

  // ── reading what a station holds ──

  /// Everything the station holds, read again (its stream opened): the lists, then what they name. One span
  /// (`station.read`, under `parent` where given) has each read under it, and ends once they all have.
  snapshot(address: string, parent: SpanContext | null = null): void {
    const p = Priority.shown;
    const span = this.#core.tracer.span("station.read", Kind.Internal, parent);
    span.set("stillfail.station", address);
    const ctx = span.context;
    // Where the device is in the station's events is written down again once all of this is read (cursor.ts).
    const link = this.#links.get(address);
    if (link) {
      link.cursor.reading();
      link.marksPending = true;
      link.unlistedRead.clear();
      this.#core.data.forgetRecord("heard", address);
    }
    this.#catchingFrom(address, false);
    this.checkRestores(address);
    const epoch = link?.cursor.epoch ?? 0;
    const unread = (list: string) => () => link?.cursor.owe(list, epoch);
    const read = (topic: Topic, path: string) => this.#read(address, topic, path, undefined, ctx, 0, unread(topic.topic));
    // Queue usage before a kept workload window can ask for its refresh.
    const usageDone = this.#usageChanged(address, ctx);
    // The chats a UI has open, first: what was said in them after what is held, in the room kept for what is open. The
    // lists and the history behind them take a slow link a minute, and what an agent said while the stream was away
    // waited on them.
    this.#catchUpShown(address, true);
    // What the sidebar shows first (the station, the viewer's own marks, the shared chat list — via POST /changed/shared
    // when a matching baseline is held, with stream events replayed over its answer — and open jobs), then every session
    // and thread, whose reads are the largest and start the history sweep once both arrive.
    const first = [
      this.#enqueue(address, "overview", p, read({ topic: "overview", station: address }, "/overview")),
      this.#enqueue(address, "chats", p, Effect.andThen(this.#chats(address, ctx, unread("chats")), Effect.sync(() => this.openEvents(address, false)))),
      this.#enqueue(address, "shared", p, this.#sharedWhole(address, ctx, unread("shared"))),
      this.#enqueue(address, "jobs", p, read({ topic: "jobs", station: address }, JOBS)),
    ];
    const sessions = this.#enqueue(address, "sessions", p, read({ topic: "sessions", station: address }, "/sessions"));
    const threads = this.#enqueue(address, "threads", p, read({ topic: "threads", station: address }, THREADS));
    const lists = Effect.flatMap(Effect.all([Deferred.await(sessions), Deferred.await(threads)], { mode: "result" }), (read) =>
      Effect.sync(() => {
        if (read.some((r) => r._tag === "Success") && link !== undefined && this.#links.get(address) === link) this.#historyStart(address);
      }));
    if (link) {
      this.#core.runner.fork(lists, link.scoped);
      this.#resumeAttachments(link);
    }
    const done = [...first, sessions, threads, ...this.#archivedChanged(address, ctx), ...usageDone];
    // What no event of the station's log keeps current (its screens, terminals and logins in its link's memory, a Slack
    // app's, the parts' own: each read again after an absence) is read in the background, behind everything else, and
    // where the device is in the log is not held back for it: a read in sight that hangs holds the background back.
    this.#readOrOwe(address, "screens", ctx);
    this.#readOrOwe(address, "terminals", ctx);
    this.#readOrOwe(address, "machineLogins", ctx);
    for (const t of this.#core.store.liveTopics()) {
      if (t.topic === "slackApp" && t.station === address && typeof t.connect === "string" && t.connect !== "") {
        this.#enqueue(address, `slackApp/${t.connect}`, Priority.background, this.#read(address, t, `/connects/${encode(t.connect)}/slack-app`, undefined, ctx, 0, undefined, true));
      }
    }
    this.#startReconnectBg(address, link);
    // All read (what the events keep current: the lists' reads say where they could not be), where the device is.
    const kept = Effect.sync(() => {
      const keep = link?.cursor.read() ?? null;
      if (keep !== null && this.#links.get(address) === link) this.#core.data.put("heard", address, keep);
      if (link?.cursor.busy === false && this.#links.get(address) === link) this.#tally(address);
    });
    this.#core.runner.fork(Effect.ensuring(Effect.andThen(Effect.ignore(Effect.all(done.map((d) => Deferred.await(d)), { mode: "result" })), kept), Effect.sync(() => span.end())));
  }

  // ── catching up ──

  /// Each station's first round under way (first-round.ts): what it cost so far, and its span.
  readonly #rounds = new Map<string, { round: FirstRound; span: Span }>();

  /// A first round begins as the station's stream opens after the device was away (`#catchingFrom`); one still under
  /// way is said as cut.
  #roundBegins(address: string, resumed: boolean): void {
    this.#roundEnds(address, true);
    const span = this.#core.tracer.root("station.first_round", Kind.Internal);
    span.set("stillfail.station", address);
    this.#rounds.set(address, { round: new FirstRound(resumed), span });
  }

  /// Its first round is over once nothing is caught up on there (`catching` none again): said as cut where the
  /// station's link went.
  #roundOver(address: string): void {
    if (!this.#rounds.has(address)) return;
    const link = this.#links.get(address);
    if (link?.catching) return;
    this.#roundEnds(address, link?.state.state !== "online");
  }

  #roundEnds(address: string, cut: boolean): void {
    const open = this.#rounds.get(address);
    if (!open) return;
    this.#rounds.delete(address);
    for (const [key, value] of open.round.attrs(cut)) open.span.set(key, value);
    open.span.end();
  }

  /// The station's stream opened after the device was away from it (read afresh, or going on from where it was): what
  /// changed meanwhile is being caught up on, not yet known (link.ts `catching`).
  #catchingFrom(address: string, resumed: boolean): void {
    const link = this.#links.get(address);
    if (!link) return;
    this.#roundBegins(address, resumed);
    link.catchingEpoch++;
    link.catching = { epoch: link.catchingEpoch, tallied: false, behind: new Set(), boosted: new Set() };
    this.onChange(address, "link");
  }

  /// What was missed is known (the station read, or what a stream that went on was told first): the threads it left
  /// behind, each until its latest is on the device. None: caught up.
  #tally(address: string): void {
    const link = this.#links.get(address);
    if (!link?.catching || link.catching.tallied) return;
    const catching = link.catching;
    if (!this.#core.scheduler.busy(address)) {
      link.catching = null;
      this.onChange(address, "link");
      return;
    }
    if (catching.tallyCaught) return;
    const caught = catching.tallyCaught = new Set<number>();
    const data = this.#core.data;
    const account = data.of(address);
    const ws = ofAddress(address);
    const gen = this.#core.store.authGen.workspaceAuthGen(ws);
    const current = () => this.#links.get(address) === link && link.catching === catching && data.of(address) === account;
    const end = () => {
      link.catching = null;
      this.onChange(address, "link");
    };
    let priority: Set<number> | undefined;
    let before: number | null = 2147483648;
    let ids: number[] = [];
    let at = 0;
    const turn = (): boolean => {
      if (!current()) return false;
      if (!this.#core.scheduler.busy(address) || !this.reachable(address) ||
          this.#core.pendingAuthConfirm.has(ws) || this.#core.store.authGen.workspaceAuthGen(ws) !== gen) {
        end();
        return false;
      }
      try {
        if (!priority) {
          priority = new Set(data.priorityThreads(address, PRIORITY_THREADS));
          ids = [...priority];
          if (!ids.length) { end(); return false; }
        }
        if (at === 0 && before !== null) {
          const page = data.unreadPage(address, before, HISTORY_REST_THREAD_PAGE);
          for (const id of page) if (!priority.has(id)) ids.push(id);
          before = page.length === HISTORY_REST_THREAD_PAGE ? page[page.length - 1]! : null;
        }
        while (at < ids.length) {
          const slice = ids.slice(at, at + HISTORY_REST_THREAD_PAGE);
          at += slice.length;
          for (const id of data.threadsBehindBatch(address, slice)) if (!caught.has(id)) catching.behind.add(id);
          if (at < ids.length && (before !== null || ids.length > 2 * HISTORY_REST_THREAD_PAGE)) return true;
        }
      } catch {
        if (current()) end();
        return false;
      }
      if (before !== null) {
        at = 0;
        ids = [];
        return true;
      }
      delete catching.tallyCaught;
      catching.tallied = true;
      if (!catching.behind.size) link.catching = null;
      this.onChange(address, "link");
      return false;
    };
    if (!turn()) return;
    this.#core.runner.fork(Effect.gen({ self: this }, function* () {
      do { yield* this.#core.store.turn(); } while (turn());
    }), link.scoped);
  }

  /// A thread opened while the station is catching up (before `/threads` has tallied what is behind): prioritize its
  /// summary and (when not already reading an opening range) bounded continuation pages on the existing lane,
  /// deduplicated per catching epoch and thread.
  prioritizeOpenedThread(address: string, id: number, catchUpEntries: boolean): void {
    const link = this.#links.get(address);
    if (!link?.catching || link.catching.tallied || link.catching.boosted.has(id)) return;
    link.catching.boosted.add(id);
    this.summaryOf(address, id);
    if (catchUpEntries) {
      this.channels.catchUp(entriesOf(address, id), Priority.shown);
    }
  }

  /// A station's lane with nothing left to run: done catching up, whatever is still behind.
  #lull(address: string): void {
    const link = this.#links.get(address);
    if (!link?.catching || (!link.catching.tallied && !link.catching.tallyCaught)) return;
    link.catching = null;
    this.onChange(address, "link");
  }

  /// Whether a thread's summary goes further than what is held of it.
  #behind(address: string, id: number): boolean {
    const data = this.#core.data;
    return data.threadLast(address, id) > (data.logEnds("entry", address, String(id))?.max ?? 0);
  }

  /// A thread caught up on that has its latest now (or will not have it while catching up: `gone`), let go of.
  #caughtUp(address: string, id: number, gone = false): void {
    const catching = this.#links.get(address)?.catching;
    if (catching?.tallyCaught) {
      if (!catching.tallyCaught.has(id) && (gone || !this.#behind(address, id))) {
        catching.tallyCaught.add(id);
        catching.behind.delete(id);
      }
      return;
    }
    if (!catching?.tallied || !catching.behind.has(id) || (!gone && this.#behind(address, id))) return;
    catching.behind.delete(id);
    if (catching.behind.size === 0) this.#links.get(address)!.catching = null;
    this.onChange(address, "link");
  }

  /// A push came of a chat (`notice.bring`, `seq` the message it is about): what it says is brought onto the device now,
  /// whether the station's stream is there or not, so its notification opens on what is held. A chat the device does
  /// not hold yet is found in its session's detail (its threads); of a station not linked, nothing is read. Done once
  /// it is held, or could not be read.
  bringPushed(address: string, session: string, seq: number | null): Effect.Effect<void, CoreError> {
    return Effect.gen({ self: this }, function* () {
      if (session.startsWith("profile:") || session.startsWith("billed:")) return;
      if (!this.#links.has(address)) return;
      if (!this.reachable(address)) this.#links.retryNow(address);
      if (!this.reachable(address)) return;
      const bound = () => {
        const data = this.#core.data;
        const thread = get(data.chatForSession(address, session), "thread");
        if (typeof thread === "number") return thread;
        const anchor = data.conversationOf(address, session);
        if (anchor !== session) {
          const anchorThread = data.threadOf(address, anchor);
          if (anchorThread !== null) return anchorThread;
        }
        return data.threadOf(address, session);
      };
      let thread = bound();
      if (thread === null) {
        yield* Effect.ignore(this.ask(address, `session/${session}`, this.#session(address, session)));
        const threads = get(this.#core.data.get({ topic: "session", station: address, key: session }), "threads");
        thread = bound() ?? (Array.isArray(threads) ? threads.map((t) => u64(get(t, "id"))).find((id) => id !== null) ?? null : null);
      }
      if (thread !== null) {
        if (this.#core.data.thread(address, thread) === undefined) {
          yield* Effect.ignore(this.ask(address, `thread/${thread}`, this.#threadSummary(address, thread)));
        }
        yield* this.channels.pushed(entriesOf(address, thread), seq, Priority.focused);
      }
    });
  }

  /// The station's stream was away: the threads a UI shows are asked what was said in them after what is held, and the
  /// drive's folders shown are read again (one never read while the station was down is read now).
  #catchUpShown(address: string, forSnapshot = false): void {
    // A snapshot already queued usage. On resume, ask before any workload, whatever the subscription order.
    if (!forSnapshot && this.#core.store.inUse({ topic: "stationUsage", station: address })) this.usageShown(address);
    for (const topic of this.#core.store.liveTopics()) {
      if (topic.station !== address) continue;
      if (topic.topic === "thread" && typeof topic.thread === "number") {
        // One of a chat this station said went elsewhere: asked where it is now (data.ts chatNow, as every read that
        // names it), not of this one, which says it has none (404, #threadGone: kept as the page's, there again later).
        const now = this.#core.data.chatNow(address, { thread: topic.thread });
        if (now !== null) {
          if (now.thread !== null && this.#links.has(now.station)) this.channels.catchUp(entriesOf(now.station, now.thread), Priority.shown);
          continue;
        }
        this.channels.catchUp(entriesOf(address, topic.thread), Priority.shown);
        // An opening around an unread or saved position may still be missing even if a later page is held. Recompute it
        // so its failed range read is asked again, independently of whether the catch-up read brings anything new.
        this.#core.store.invalidate(topic);
      }
      // A history shown: its first read may have failed while the stream was away, and the station tells nothing of one
      // at rest, so it would wait for ever.
      else if (topic.topic === "live") this.channels.bring(transcriptOf(address, String(topic.key)), Priority.shown, "latest");
      else if (topic.topic === "drive" && this.#core.store.inUse(topic)) this.driveShown(address, String(topic.root), String(topic.path));
      else if (topic.topic === "profilePace" && this.#core.store.inUse(topic)) this.paceShown(address);
      else if (topic.topic === "presets" && this.#core.store.inUse(topic)) this.presetsShown(address);
      else if (topic.topic === "stationWorkload" && this.#core.store.inUse(topic)) this.workloadShown(topic);
      else if (topic.topic === "jobLog" && this.#core.store.inUse(topic) && typeof topic.job === "string" && typeof topic.lines === "number") {
        this.readLog(address, topic.job, topic.lines);
      } else if (topic.topic === "chatPeek" && this.#core.store.inUse(topic) && typeof topic.session === "string") {
        this.chatPeekShown(address, topic.session);
      }
    }
  }

  /// Monotonic per-station sequence numbers for `screens` and `terminals` so an older in-flight GET cannot overwrite a newer SSE or GET.
  readonly #screensSeq = new Map<string, number>();
  readonly #terminalsSeq = new Map<string, number>();
  readonly #workloadSeq = new Map<string, number>();
  /// Monotonic per-station confirmation sequence numbers: advanced ONLY on station-confirmed replies (200/404/SSE) or `clearProtectedMemory`,
  /// never by local optimistic `#screensWithout`, so `screenGone` can block stale 200s without swallowing an in-flight 401/403.
  readonly #screensConfirmSeq = new Map<string, number>();
  readonly #terminalsConfirmSeq = new Map<string, number>();
  /// Per-station auth generation where `GET /screens` or `GET /terminals` returned 401/403 (survives Link rebuild within the same authGen).
  readonly #screensDeniedGen = new Map<string, number>();
  readonly #terminalsDeniedGen = new Map<string, number>();

  #nextSeq(map: Map<string, number>, address: string): number {
    const n = (map.get(address) ?? 0) + 1;
    map.set(address, n);
    return n;
  }

  #capRevKey(address: string, key: "screens" | "terminals"): string {
    return `capRev:${address}:${key}`;
  }

  #capRevRecord(address: string, key: "screens" | "terminals"): { rev: number; denied: boolean } | undefined {
    if (this.#core.data.device.isUnloaded("auth")) return undefined;
    const raw = this.#core.data.device.get("auth", this.#capRevKey(address, key));
    if (!isObject(raw)) return undefined;
    const rev = Number(raw.rev);
    if (!Number.isFinite(rev) || rev < 0 || typeof raw.denied !== "boolean") return undefined;
    return { rev, denied: raw.denied };
  }

  /// Whether station `address` explicitly refused `screens` or `terminals` (401/403) in the current auth generation.
  isDenied(key: "screens" | "terminals", address: string): boolean {
    const map = key === "screens" ? this.#screensDeniedGen : this.#terminalsDeniedGen;
    return map.get(address) === this.#core.store.authGen.workspaceAuthGen(ofAddress(address));
  }

  /// Whether a topic showing `what` of `address` is in use (`SHOWN_BY`).
  #shown(address: string, what: OwedRead): boolean {
    const store = this.#core.store;
    return store.liveTopics().some((t) => t.station === address && SHOWN_BY[what].includes(t.topic) && store.inUse(t));
  }

  /// `what` of `address`, read in the background where something shows it, else owed till something does (`SHOWN_BY`).
  #readOrOwe(address: string, what: OwedRead, ctx: SpanContext | null = null): void {
    const link = this.#links.get(address);
    if (!link) return;
    if (!link.wanted.delete(what) && !this.#shown(address, what)) {
      link.owed.add(what);
      return;
    }
    link.owed.delete(what);
    this.#enqueue(address, what, Priority.background, this.#owedRead(address, what, ctx, true));
  }

  #owedRead(address: string, what: OwedRead, ctx: SpanContext | null, noHedge: boolean): Effect.Effect<void, CoreError> {
    return what === "screens" ? this.#screens(address, ctx, noHedge) : what === "terminals" ? this.#terminals(address, ctx, noHedge) : this.#machineLogins(address, ctx, noHedge);
  }

  /// A topic showing `what` of `address` is shown (topics.ts `resume`), or a view needs what it holds (a login's card
  /// in 待处理): what its stream's opening left owed is read now. One not reached reads it as its stream opens.
  owedShown(address: string, what: OwedRead, priority: number = Priority.shown): void {
    const link = this.#links.get(address);
    if (!link) return;
    // (not read on this link and its stream not opened yet: read as it opens, `#readOrOwe`)
    if (!link.owed.has(what) && !link.memory.fresh(HELD_AT[what])) link.wanted.add(what);
    if (!link.owed.has(what) || !this.reachable(address)) return;
    link.owed.delete(what);
    this.#enqueue(address, what, priority, this.#owedRead(address, what, null, priority < Priority.shown));
  }

  /// The station's screens as it has them now, in its link's memory (kept: what was said last
  /// shows as the app opens again, until they are read). A station from before screens has none (404): it is held so,
  /// and said (`outdated`).
  /// `noHedge`: read in the background (requests.ts NO_HEDGE), as `#terminals`' and `#machineLogins`'.
  #screens(address: string, ctx: SpanContext | null = null, noHedge = false): Effect.Effect<void, CoreError> {
    const ws = ofAddress(address);
    const startGen = this.#core.store.authGen.workspaceAuthGen(ws);
    return Effect.gen({ self: this }, function* () {
      if (this.#core.store.authGen.workspaceAuthGen(ws) !== startGen) return;
      const link = this.#links.get(address);
      if (!link || !this.reachable(address)) return;
      const seq = this.#nextSeq(this.#screensSeq, address);
      const confirmAtStart = this.#screensConfirmSeq.get(address) ?? 0;
      const answer = yield* Effect.result(this.requests.call(link.addr, "GET", "/screens", null, { quiet: true, ctx, noHedge }));
      if (this.#core.store.authGen.workspaceAuthGen(ws) !== startGen) return;
      if (answer._tag === "Failure" && (answer.failure.status === 401 || answer.failure.status === 403)) {
        if ((this.#screensConfirmSeq.get(address) ?? 0) !== confirmAtStart) return;
        // Synchronously apply all in-memory revocation + notification BEFORE any async disk I/O so active viewers abort immediately,
        // and fork durable `device/auth` flush so a slow/hanging storage write never blocks the `"screens"` single-flight slot.
        this.#screensDeniedGen.set(address, startGen);
        link.memory.clearKey("screens");
        const prevRev = this.#capRevRecord(address, "screens")?.rev ?? 0;
        this.#core.data.device.put("auth", this.#capRevKey(address, "screens"), { rev: prevRev + 1, denied: true });
        this.onChange(address, "screens");
        this.#core.runner.fork(
          Effect.gen({ self: this }, function* () {
            if (this.#core.data.device.isUnloaded("auth")) yield* Effect.ignore(this.#core.data.device.reload("auth"));
            yield* Effect.ignore(this.#core.data.device.flushTable("auth"));
          }),
        );
        return;
      }
      if (this.#screensSeq.get(address) !== seq) return;
      if (answer._tag === "Success") this.#heldScreens(address, { screens: Array.isArray(get(answer.success, "screens")) ? (get(answer.success, "screens") as unknown[]) : [], outdated: false, ...(get(answer.success, "browser") === true ? { browser: true } : {}) }, startGen);
      else if (answer.failure.status === 404) this.#heldScreens(address, { screens: [], outdated: true }, startGen);
      else return yield* Effect.fail(answer.failure);
    });
  }

  /// What is held of a station's screens but `screen` (closed from here), or but its view `view` (ended from here).
  /// Always advances `#screensSeq` (never `#screensConfirmSeq`) so an older in-flight 200 cannot re-add a just-closed
  /// screen while an in-flight 401/403 still takes effect, and never promotes an unconfirmed baseline or restamps `authDigest`/`capRev`.
  #screensWithout(address: string, screen: string, view: string | null, gen: number): void {
    this.#nextSeq(this.#screensSeq, address);
    const link = this.#links.get(address);
    if (!link || !link.memory.confirmedIn("screens", gen)) return;
    const held = link.memory.get("screens") as { screens: unknown[]; outdated: boolean; browser?: boolean; authDigest?: string; capRev?: number } | undefined;
    if (held === undefined) return;
    let changed = false;
    const screens = held.screens.flatMap((s) => {
      if (get(s, "id") !== screen) return [s];
      if (view === null) {
        changed = true;
        return [];
      }
      const views = get(s, "views");
      if (!Array.isArray(views) || !views.some((v) => get(v, "id") === view)) return [s];
      changed = true;
      return [{ ...(s as object), views: views.filter((v) => get(v, "id") !== view) }];
    });
    if (changed) {
      link.memory.setConfirmed("screens", { ...held, screens }, gen);
      this.onChange(address, "screens");
    }
  }

  #heldScreens(address: string, held: { screens: unknown[]; outdated: boolean; browser?: boolean }, confirmedGen: number): void {
    const link = this.#links.get(address);
    if (!link) return;
    this.#screensDeniedGen.delete(address);
    this.#nextSeq(this.#screensConfirmSeq, address);
    const digest = this.#core.store.authGen.workspaceDigest(ofAddress(address));
    let capRev: number | undefined;
    if (!this.#core.data.device.isUnloaded("auth")) {
      const cur = this.#capRevRecord(address, "screens");
      const rev = cur?.rev ?? 0;
      if (cur?.denied === true) {
        const nextRev = rev + 1;
        this.#core.data.device.put("auth", this.#capRevKey(address, "screens"), { rev: nextRev, denied: false });
        capRev = nextRev;
      } else {
        capRev = rev;
      }
    }
    const stamped = {
      ...held,
      ...(digest !== undefined ? { authDigest: digest } : {}),
      ...(capRev !== undefined ? { capRev } : {}),
    };
    link.memory.setConfirmed("screens", stamped, confirmedGen);
    this.onChange(address, "screens");
  }

  /// The station's terminals as it has them now (GET /terminals), in its link's memory as its screens are. A station
  /// from before terminals has none (404): held so, and said (`outdated`).
  #terminals(address: string, ctx: SpanContext | null = null, noHedge = false): Effect.Effect<void, CoreError> {
    const ws = ofAddress(address);
    const startGen = this.#core.store.authGen.workspaceAuthGen(ws);
    return Effect.gen({ self: this }, function* () {
      if (this.#core.store.authGen.workspaceAuthGen(ws) !== startGen) return;
      const link = this.#links.get(address);
      if (!link || !this.reachable(address)) return;
      const seq = this.#nextSeq(this.#terminalsSeq, address);
      const confirmAtStart = this.#terminalsConfirmSeq.get(address) ?? 0;
      const answer = yield* Effect.result(this.requests.call(link.addr, "GET", "/terminals", null, { quiet: true, ctx, noHedge }));
      if (this.#core.store.authGen.workspaceAuthGen(ws) !== startGen) return;
      if (answer._tag === "Failure" && (answer.failure.status === 401 || answer.failure.status === 403)) {
        if ((this.#terminalsConfirmSeq.get(address) ?? 0) !== confirmAtStart) return;
        // Synchronously apply all in-memory revocation + notification BEFORE any async disk I/O,
        // and fork durable `device/auth` flush so a slow/hanging storage write never blocks the `"terminals"` single-flight slot.
        this.#terminalsDeniedGen.set(address, startGen);
        link.memory.clearKey("terminals");
        const prevRev = this.#capRevRecord(address, "terminals")?.rev ?? 0;
        this.#core.data.device.put("auth", this.#capRevKey(address, "terminals"), { rev: prevRev + 1, denied: true });
        this.onChange(address, "terminals");
        this.#core.runner.fork(
          Effect.gen({ self: this }, function* () {
            if (this.#core.data.device.isUnloaded("auth")) yield* Effect.ignore(this.#core.data.device.reload("auth"));
            yield* Effect.ignore(this.#core.data.device.flushTable("auth"));
          }),
        );
        return;
      }
      if (this.#terminalsSeq.get(address) !== seq) return;
      if (answer._tag === "Success") this.#heldTerminals(address, { terminals: Array.isArray(get(answer.success, "terminals")) ? (get(answer.success, "terminals") as unknown[]) : [], outdated: false }, startGen);
      else if (answer.failure.status === 404) this.#heldTerminals(address, { terminals: [], outdated: true }, startGen);
      else return yield* Effect.fail(answer.failure);
    });
  }

  #heldTerminals(address: string, held: { terminals: unknown[]; outdated: boolean }, confirmedGen: number): void {
    const link = this.#links.get(address);
    if (!link) return;
    this.#terminalsDeniedGen.delete(address);
    this.#nextSeq(this.#terminalsConfirmSeq, address);
    const digest = this.#core.store.authGen.workspaceDigest(ofAddress(address));
    let capRev: number | undefined;
    if (!this.#core.data.device.isUnloaded("auth")) {
      const cur = this.#capRevRecord(address, "terminals");
      const rev = cur?.rev ?? 0;
      if (cur?.denied === true) {
        const nextRev = rev + 1;
        this.#core.data.device.put("auth", this.#capRevKey(address, "terminals"), { rev: nextRev, denied: false });
        capRev = nextRev;
      } else {
        capRev = rev;
      }
    }
    const stamped = {
      ...held,
      ...(digest !== undefined ? { authDigest: digest } : {}),
      ...(capRev !== undefined ? { capRev } : {}),
    };
    link.memory.setConfirmed("terminals", stamped, confirmedGen);
    this.onChange(address, "terminals");
  }

  /// Whether `key` (e.g. `"screens"`, `"terminals"`) was confirmed by station `address` in the current auth generation.
  isConfirmed(key: string, address: string): boolean {
    const link = this.#links.get(address);
    if (!link) return false;
    return link.memory.confirmedIn(key, this.#core.store.authGen.workspaceAuthGen(ofAddress(address)));
  }

  /// What is held of the station's terminals; confirmed in current authGen, or cold-start keeper cache only when
  /// the owning DB is writable, `device/auth` is loaded, `authDigest` matches, and `capRev` matches the non-denied watermark.
  terminals(address: string): { terminals: unknown[]; outdated: boolean } | undefined {
    if (this.isDenied("terminals", address)) return undefined;
    const held = this.#links.get(address)?.memory.get("terminals") as { terminals: unknown[]; outdated: boolean; authDigest?: string; capRev?: number } | undefined;
    if (held === undefined) return undefined;
    if (this.isConfirmed("terminals", address)) return held;
    if (!this.#core.data.isStationWritable(address) || this.#core.data.device.isUnloaded("auth")) return undefined;
    const curDigest = this.#core.store.authGen.workspaceDigest(ofAddress(address));
    const rec = this.#capRevRecord(address, "terminals");
    if (
      curDigest === undefined ||
      held.authDigest !== curDigest ||
      rec?.denied === true ||
      typeof held.capRev !== "number" ||
      held.capRev !== (rec?.rev ?? 0)
    ) return undefined;
    return held;
  }

  /// What is held of the station's screens; confirmed in current authGen, or cold-start keeper cache only when
  /// the owning DB is writable, `device/auth` is loaded, `authDigest` matches, and `capRev` matches the non-denied watermark.
  /// A tab this device is opening (`#openingTabs`) is among them until the station lists it, said `opening`.
  screens(address: string): { screens: unknown[]; outdated: boolean; browser?: boolean } | undefined {
    if (this.isDenied("screens", address)) return undefined;
    const held = this.#links.get(address)?.memory.get("screens") as { screens: unknown[]; outdated: boolean; browser?: boolean; authDigest?: string; capRev?: number } | undefined;
    if (held === undefined) return undefined;
    if (!this.isConfirmed("screens", address)) {
      if (!this.#core.data.isStationWritable(address) || this.#core.data.device.isUnloaded("auth")) return undefined;
      const curDigest = this.#core.store.authGen.workspaceDigest(ofAddress(address));
      const rec = this.#capRevRecord(address, "screens");
      if (
        curDigest === undefined ||
        held.authDigest !== curDigest ||
        rec?.denied === true ||
        typeof held.capRev !== "number" ||
        held.capRev !== (rec?.rev ?? 0)
      ) return undefined;
    }
    const opening = this.#openingTabs.get(address);
    if (opening === undefined || opening.size === 0) return held;
    // (the same object while neither changed: the views compare what they read by reference first)
    const kept = this.#screensWithOpening.get(address);
    if (kept !== undefined && kept.held === held && kept.opening === opening) return kept.value;
    const listed = new Set(held.screens.map((s) => get(s, "id")));
    const more = [...opening.values()].filter((s) => !listed.has(s.id));
    const value = more.length === 0 ? held : { ...held, screens: [...held.screens, ...more] };
    this.#screensWithOpening.set(address, { held, opening, value });
    return value;
  }

  /// The tabs of each station's browser this device is opening (`screen.openBrowser` with an id), by their screen id.
  /// Replaced whole as one comes or goes (so the merged list above is made again).
  readonly #openingTabs = new Map<string, Map<string, { id: string; kind: "browser"; title: string; width: 0; height: 0; viewers: []; controlledBy: []; userTab: true; opening: true; closable: true; openUrl: true }>>();
  readonly #screensWithOpening = new Map<string, { held: unknown; opening: unknown; value: { screens: unknown[]; outdated: boolean; browser?: boolean } }>();

  #tabOpening(address: string, screen: string, on: boolean): void {
    const next = new Map(this.#openingTabs.get(address) ?? []);
    if (on) next.set(screen, { id: screen, kind: "browser", title: "", width: 0, height: 0, viewers: [], controlledBy: [], userTab: true, opening: true, closable: true, openUrl: true });
    else next.delete(screen);
    if (next.size === 0) this.#openingTabs.delete(address);
    else this.#openingTabs.set(address, next);
    this.onChange(address, "screens");
  }

  /// The station's screens read now, for a person waiting on them (a view of one opened before they were known).
  readScreens(address: string): Effect.Effect<void, CoreError> {
    return this.ask(address, "screens", this.#screens(address));
  }

  /// The station's terminals read now, for a person waiting on them (a view of one opened before they were confirmed).
  readTerminals(address: string): Effect.Effect<void, CoreError> {
    return this.ask(address, "terminals", this.#terminals(address));
  }

  /// The agents' memory on the station (GET /memory, the `memory` topic), read as a page shows it: each time, as agents
  /// write it while they work and nothing on the stream says so; what was read last (kept in the link's memory) shows
  /// meanwhile. Not read, why: once nothing is held.
  memoryShown(address: string): void {
    this.#enqueue(address, "memory", Priority.shown, this.#memory(address));
  }

  /// The workspace's presets on the station (GET /presets, the `presets` topic), read as a page shows them (with the
  /// directories offered for a new one, which change as its chats work), and as one is made, changed or removed; what
  /// was read last shows meanwhile.
  #presetsQueueKey(address: string): string {
    return `presets/${this.#core.store.authGen.workspaceAuthGen(ofAddress(address))}`;
  }

  presetsShown(address: string): void {
    this.#enqueue(address, this.#presetsQueueKey(address), Priority.shown, this.#presets(address));
  }

  /// What moving the station's things to another stands at (GET /move, the `stationMove` topic: move.ts), read as its
  /// page shows it, as its station tells `move` (`changed`) and as a move asked here is taken; what was read last shows
  /// meanwhile. With `module`, as many of its items as `limit`, a page after another (each from the last's `more`).
  moveShown(topic: Topic): void {
    this.#enqueue(topic.station as string, `move ${topicKey(topic)}`, Priority.shown, this.#move(topic));
  }

  /// Each `stationMove` shown of `address` read again (told it changed, or a move asked): only those in use, as drive and
  /// memory are; one let go of and kept a while (the store's grace) is read as it is shown again (topics.ts `resume`).
  /// (A page whose size changed as a person scrolled left its other sizes kept a minute each, every one read again at
  /// each telling: drill 27, 36 reads a second for one page watched.)
  #movesShown(address: string): void {
    for (const t of this.#core.store.liveTopics()) if (t.topic === "stationMove" && t.station === address && t.targetsOnly !== true && this.#core.store.inUse(t)) this.moveShown(t);
  }

  #move(topic: Topic): Effect.Effect<void, CoreError> {
    const address = topic.station as string;
    const key = topicKey(topic);
    const to = typeof topic.to === "string" ? topic.to : "";
    const module = typeof topic.module === "string" ? topic.module : "";
    const limit = moveLimit(topic.limit);
    return Effect.gen({ self: this }, function* () {
      const link = this.#links.get(address);
      if (!link || !this.reachable(address)) return;
      let first: unknown = undefined;
      const items: unknown[] = [];
      let after: string | null = null;
      for (;;) {
        const page = Math.min(MOVE_PAGE, limit - items.length);
        const path = `/move?to=${encode(to)}${module === "" ? "" : `&module=${encode(module)}&limit=${page}${after === null ? "" : `&after=${encode(after)}`}`}`;
        const answer = yield* Effect.result(this.requests.call(link.addr, "GET", path, null, { quiet: true }));
        if (answer._tag === "Failure") {
          // Record non-HTTP failures (timeouts, disconnects) too: `open_chat_move`'s `press_wait` relies on `stationMove` erroring out instead of hanging or silently canceling.
          if (!link.memory.has(key)) {
            link.errors.set(key, answer.failure);
            this.onChange(address, "errors", key);
          }
          return;
        }
        if (first === undefined) first = answer.success;
        if (module === "") break;
        const m = (Array.isArray(get(answer.success, "modules")) ? (get(answer.success, "modules") as unknown[]) : []).find((x) => get(x, "id") === module);
        const got = Array.isArray(get(m, "items")) ? (get(m, "items") as unknown[]) : [];
        items.push(...got);
        after = str(get(m, "more"));
        if (after === null || after === "" || got.length === 0 || items.length >= limit) break;
      }
      // (the asked module's items, all its pages read, and where its list goes on from)
      const held = module === "" || !isObject(first)
        ? first
        : { ...first, modules: (get(first, "modules") as unknown[]).map((m) => (get(m, "id") === module ? { ...(m as object), items: items.slice(0, limit), more: after } : m)) };
      link.errors.delete(key);
      if (equal(link.memory.get(key), held)) return;
      link.memory.set(key, held);
      this.onChange(address, "log", key);
    });
  }

  /// Windowed concurrency and whole-machine CPU & memory (`GET /usage/workload`, the `stationWorkload` topic), read as
  /// the Usage page shows a window and as the station tells `workload` (`changed`). A station from before (404) is kept
  /// as `{ unsupported: true }` so the workspace view degrades without error.
  workloadShown(topic: Topic): void {
    const address = topic.station as string;
    // Behind the station's `/usage` read (out, waiting its turn, or asked again), whatever is kept of the window: the
    // two would race on one link, and the page shows what was kept meanwhile.
    if (this.#usageBusy(address)) return this.#deferWorkload(address, topic);
    this.#workloadsQueued++;
    this.#settleWoken(this.#enqueue(address, `workload ${topicKey(topic)}`, Priority.shown, this.#workload(topic)), () => {
      this.#workloadsQueued--;
      this.#pumpBlocks();
    });
  }

  /// Whether the station's `/usage` read is out, holds or waits for a place, or is asked (queued in its lane).
  #usageBusy(address: string): boolean {
    return this.#usageHttpInFlight.has(address) || this.#links.get(address)?.usageQueued === true || this.usageSlots.holds(address) || this.usageSlots.waits(address);
  }

  #deferWorkload(address: string, topic: Topic): void {
    let held = this.#deferredWorkloads.get(address);
    if (held === undefined) this.#deferredWorkloads.set(address, (held = new Map()));
    held.set(topicKey(topic), topic);
    // The app asks for a window after the totals have settled. A prefetch may already be on the wire.
    const active = this.#usageReading.get(address);
    if (active?.link.usageBlocks && active.link.usageCurrent && active.fiber) this.#core.runner.interrupt(active.fiber);
  }

  /// The workload windows whose turn came are read (one no longer shown gives its place on). Each woken task, run or
  /// dropped with its lane, settles its place as it ends (`ReadSlots.settle`), so none is held by what never runs.
  #workloadPump(): void {
    // (one whose lane would not run it now keeps its place in the order, taking no free one: `onReady` asks again)
    const canRun = (key: string) => {
      const topic = this.#workloadWaiting.get(key);
      return topic === undefined || this.#core.scheduler.canStart(topic.station as string, `${topic.station as string} workload ${key}`, Priority.shown);
    };
    for (let turn = this.workloadSlots.turns(canRun); turn.length > 0; turn = this.workloadSlots.turns(canRun)) {
      for (const key of turn) {
        const topic = this.#workloadWaiting.get(key);
        this.#workloadWaiting.delete(key);
        if (topic !== undefined && this.#links.has(topic.station as string) && this.#core.store.inUse(topic)) {
          this.#settleWoken(this.#enqueue(topic.station as string, `workload ${key}`, Priority.shown, this.#workload(topic)), () => {
            this.workloadSlots.settle(key);
            this.#workloadPump();
          });
        } else {
          this.workloadSlots.settle(key);
        }
      }
    }
  }

  // A block batch returns its place before it asks again. Let the waiting windows go first.
  #pumpBlocks(): void {
    if (this.usageSlots.waiting || this.#workloadsQueued || this.workloadSlots.waiting || this.workloadSlots.out || this.#deferredWorkloads.size) return;
    for (const link of this.#links.values()) {
      if (!link.usageBlocks || link.usageQueued || !link.usageCurrent || !link.usageDays) continue;
      const address = link.address;
      if (this.#usageReading.has(address) || !this.#core.store.inUse({ topic: "stationUsage", station: address })) continue;
      link.usageQueued = true;
      this.#enqueue(address, "usage", Priority.background, this.#usage(address));
    }
  }

  /// The stations whose `/usage` turn came read their usage (one no longer shown gives its place on), each woken task
  /// settling its place as it ends, run or dropped.
  #usagePump(): void {
    const canRun = (address: string) => !this.#links.has(address) || this.#core.scheduler.canStart(address, `${address} usage`, Priority.background);
    for (let turn = this.usageSlots.turns(canRun); turn.length > 0; turn = this.usageSlots.turns(canRun)) {
      for (const address of turn) {
        const link = this.#links.get(address);
        if (link !== undefined && this.#core.store.inUse({ topic: "stationUsage", station: address }) && this.#usageReading.get(address)?.link !== link) {
          link.usageQueued = true;
          this.#settleWoken(this.#enqueue(address, "usage", Priority.background, this.#usage(address)), () => {
            this.usageSlots.settle(address);
            // (dropped with its lane before it ran: no longer asked)
            if (link.usageQueued && !this.usageSlots.holds(address) && !this.#usageHttpInFlight.has(address)) link.usageQueued = false;
            this.#releaseWorkloads(address);
            this.#usagePump();
          });
        } else {
          if (link !== undefined) link.usageQueued = false;
          this.usageSlots.settle(address);
          this.#releaseWorkloads(address);
        }
      }
    }
  }

  /// What an answer brought over the link weighs its kind's next read of the same key (read-slots.ts `heard`): a
  /// station's `/usage` (all its parts while one read is out), a window's `/usage/workload`, its `/profiles/pace`, an
  /// archived-chat page, and whatever comes while its background reconnect reads are out (weighed as one batch).
  #slotsHeard(address: string, path: string, bytes: number): void {
    if (path.startsWith("/usage/workload?")) {
      const key = this.#workloadOut.get(`${address}\n${path}`);
      if (key !== undefined) this.workloadSlots.heard(key, bytes);
    } else if (path.startsWith("/usage?")) this.usageSlots.heard(address, bytes);
    else if (path.startsWith("/profiles/pace?")) this.paceSlots.heard(address, bytes);
    else if (path.startsWith("/chats?archived=1&page=")) this.archiveSlots.heard(address, bytes);
    if (this.reconnectBgSlots.holds(address)) this.reconnectBgSlots.heard(address, bytes);
  }

  /// Whether a station's reads are in front of the person (a window shows a chat of it: `attend.focusedStations`): they
  /// take no place of the read slots.
  #front(address: string): boolean {
    return this.#core.attention?.attend.focusedStations().has(address) === true;
  }

  /// `then` once the task `done` waits on has ended, whether it ran or was dropped.
  #settleWoken(done: Deferred.Deferred<void, CoreError>, then: () => void): void {
    this.#core.runner.fork(Effect.andThen(Effect.ignore(Deferred.await(done)), Effect.sync(then)));
  }

  /// The station's `/usage` place given back, where its read is not out (it never went, or it was answered).
  #usagePlaceBack(address: string): void {
    if (this.#usageHttpInFlight.has(address)) return;
    this.usageSlots.release(address);
    this.#usagePump();
  }

  /// The station's `/usage` read is answered (or goes unsent): the windows held behind it go now.
  #releaseWorkloads(address: string): void {
    if (this.#usageBusy(address)) return;
    const held = this.#deferredWorkloads.get(address);
    if (held === undefined) return;
    this.#deferredWorkloads.delete(address);
    for (const topic of held.values()) if (this.#core.store.inUse(topic)) this.workloadShown(topic);
  }

  #workloadsShown(address: string): void {
    for (const t of this.#core.store.liveTopics()) {
      if (t.topic === "stationWorkload" && t.station === address && this.#core.store.inUse(t)) this.workloadShown(t);
    }
  }

  #workload(topic: Topic): Effect.Effect<void, CoreError> {
    const address = topic.station as string;
    const key = topicKey(topic);
    const from = typeof topic.from === "number" ? topic.from : 0;
    const to = typeof topic.to === "number" ? topic.to : 0;
    const stepMs = typeof topic.stepMs === "number" ? topic.stepMs : 0;
    const memKey = workloadKey(from, to, stepMs);
    const read = Effect.gen({ self: this }, function* () {
      const link = this.#links.get(address);
      if (!link || !this.reachable(address)) return;
      const ws = ofAddress(address);
      const authGen = this.#core.store.authGen.workspaceAuthGen(ws);
      const seq = this.#nextSeq(this.#workloadSeq, `${address}\n${memKey}`);
      const asOf = Math.min(to, Math.max(from, this.#core.host.nowMs()));
      const path = `/usage/workload?from=${from}&to=${to}&stepMs=${stepMs}&asOf=${asOf}`;
      const outKey = `${address}\n${path}`;
      this.#workloadOut.set(outKey, key);
      // (asked with the window's ETag where it is kept as answered, never of a station from before: unchanged, 304, it is
      // that answer again, as of the `asOf` the station says it stands for)
      const tagKey = `${address}\n${memKey}`;
      const kept = link.memory.get(memKey);
      const heldTag = this.#workloadTags.get(tagKey);
      const held = heldTag !== undefined && isObject(kept) && get(kept, "unsupported") !== true ? { tag: heldTag, answer: kept } : null;
      let answerTag: string | null = null;
      const answer = yield* Effect.result(this.requests.call(link.addr, "GET", path, null, {
        quiet: true,
        held,
        tagged: (tag) => { answerTag = tag; },
        notModified: (headers) => {
          const said = Number(headerOf(headers, WORKLOAD_AS_OF_HEADER));
          return Number.isFinite(said) && isObject(kept) && said > Number(get(kept, "asOf") ?? -Infinity) ? { ...kept, asOf: said } : kept;
        },
      })).pipe(Effect.ensuring(Effect.sync(() => { if (this.#workloadOut.get(outKey) === key) this.#workloadOut.delete(outKey); })));
      if (this.#links.get(address) !== link) return;
      if (this.#core.store.authGen.workspaceAuthGen(ws) !== authGen) return;
      if ((this.#workloadSeq.get(`${address}\n${memKey}`) ?? 0) !== seq) return;
      // (a window's ETag kept with what it tags alone, as it is kept: none for a refusal or what is no answer)
      this.#workloadTags.delete(tagKey);
      if (answer._tag === "Failure") {
        if (answer.failure.status === 404) {
          const fallback = { unsupported: true };
          link.errors.delete(key);
          if (!equal(link.memory.get(memKey), fallback)) {
            link.memory.hold(memKey, fallback);
            this.onChange(address, "log", key);
          }
          return;
        }
        if (answer.failure.status !== undefined && !link.memory.has(memKey)) {
          link.errors.set(key, answer.failure);
          this.onChange(address, "errors", key);
        }
        return;
      }
      // Only an object is a window's answer (as the Pion core's `Json::Obj`): anything else is never kept over one.
      if (!isObject(answer.success)) return;
      link.errors.delete(key);
      if (answerTag !== null) {
        if (this.#workloadTags.size >= WORKLOAD_TAGS_HELD) this.#workloadTags.delete(this.#workloadTags.keys().next().value!);
        this.#workloadTags.set(tagKey, answerTag);
      }
      if (equal(link.memory.get(memKey), answer.success)) return;
      link.memory.set(memKey, answer.success);
      this.onChange(address, "log", key);
    });
    // Behind the station's `/usage` read still (looked at again as it is about to go); then one of
    // `MAX_CONCURRENT_WORKLOAD` places, or wait a turn (read-slots.ts): given back however the read ends.
    return Effect.suspend(() => {
      if (this.#usageBusy(address)) {
        this.#deferWorkload(address, topic);
        return Effect.void;
      }
      if (!this.workloadSlots.take(key, this.#front(address))) {
        this.#workloadWaiting.set(key, topic);
        return Effect.void;
      }
      return read.pipe(Effect.ensuring(Effect.sync(() => {
        this.workloadSlots.release(key);
        this.#workloadPump();
        this.#pumpBlocks();
      })));
    });
  }

  #paceState(address: string, link: Link): PaceLinkState {
    if (link.pace !== null && link.pace.loaded) return link.pace;
    let value: unknown = undefined;
    let compact: ReturnType<typeof encodePaceCompact> | null = null;
    let etag = "";
    let rev = "";
    let fromHour = 0;
    let maxHour = 0;
    let maxQuarter = 0;
    let hasLegacy = false;
    const rec = this.#core.data.profilePace(address);
    if (rec !== undefined) {
      const parsed = parseJson(rec.body);
      if (parsed !== undefined) {
        if (isObject(parsed) && parsed.compact === 1) {
          const decoded = decodePaceCompact(parsed);
          if (decoded !== null) {
            value = decoded;
            compact = parsed as ReturnType<typeof encodePaceCompact>;
          }
        } else if (isObject(parsed) && isObject(parsed.profiles)) {
          value = parsed;
          compact = encodePaceCompact(parsed);
        }
      }
      if (value !== undefined) {
        etag = rec.etag;
        rev = rec.rev;
        fromHour = rec.fromHour;
        maxHour = rec.maxHour;
        maxQuarter = rec.maxQuarter;
      }
    } else {
      const legacy = this.#core.data.stationMemory(address, PACE);
      if (isObject(legacy) && isObject(legacy.profiles)) {
        value = legacy;
        compact = encodePaceCompact(legacy);
        const b = paceBounds(compact);
        fromHour = b.fromHour;
        maxHour = b.maxHour;
        maxQuarter = b.maxQuarter;
        hasLegacy = true;
      }
    }
    const state: PaceLinkState = {
      loaded: true,
      value,
      compact,
      etag,
      rev,
      fromHour,
      maxHour,
      maxQuarter,
      prefixKey: "",
      prefixSha: "",
      lastOkAt: null,
      nowAt: null,
      lastWrittenAt: null,
      dirty: false,
      writeDue: false,
      writeTurn: 0,
      swrPending: false,
      swrTurn: 0,
      hasLegacy,
    };
    link.pace = state;
    return state;
  }

  #writePaceNow(address: string, state: PaceLinkState): void {
    state.writeDue = false;
    state.writeTurn++;
    state.dirty = false;
    if (state.value === undefined) return;
    const compact = state.compact ?? encodePaceCompact(state.value);
    state.compact = compact;
    const now = this.#core.host.nowMs();
    const dropLegacy = state.hasLegacy;
    this.#core.data.putProfilePace(address, {
      etag: state.etag,
      rev: state.rev,
      fromHour: state.fromHour,
      maxHour: state.maxHour,
      maxQuarter: state.maxQuarter,
      body: JSON.stringify(compact),
      updatedAt: now,
    }, dropLegacy);
    state.hasLegacy = false;
    state.lastWrittenAt = now;
  }

  #keepPace(address: string, link: Link, state: PaceLinkState): void {
    state.dirty = true;
    const now = this.#core.host.nowMs();
    if (state.lastWrittenAt !== null && now >= state.lastWrittenAt && now - state.lastWrittenAt < PACE_KEEP_MS) {
      if (state.writeDue) return;
      state.writeDue = true;
      const turn = ++state.writeTurn;
      const wait = state.lastWrittenAt + PACE_KEEP_MS - now;
      // timer: throttle profile_pace SQLite persistence to at most once per PACE_KEEP_MS
      this.#core.runner.fork(
        Effect.andThen(Effect.sleep(wait), Effect.sync(() => {
          if (this.#links.get(address) !== link || link.pace !== state) return;
          if (state.writeDue && state.writeTurn === turn && state.dirty) this.#writePaceNow(address, state);
        })),
        link.scoped,
      );
      return;
    }
    this.#writePaceNow(address, state);
  }

  #pacePump(): void {
    const canRun = (address: string) => !this.#links.has(address) || this.#core.scheduler.canStart(address, `${address} profilePace`, Priority.shown);
    for (let turn = this.paceSlots.turns(canRun); turn.length > 0; turn = this.paceSlots.turns(canRun)) {
      for (const address of turn) {
        if (this.#links.has(address) && this.#core.store.inUse({ topic: "profilePace", station: address })) {
          this.#settleWoken(this.#enqueue(address, "profilePace", Priority.shown, this.#pace(address)), () => {
            this.paceSlots.settle(address);
            this.#pacePump();
          });
        } else {
          this.paceSlots.settle(address);
        }
      }
    }
  }

  /// Its accounts' last hours (GET /profiles/pace, the `profilePace` topic: what the Profile overview draws), read as
  /// the overview shows them, and again while it does as the station tells its allowances read (`overview`) or its
  /// calls counted (`usage`); what was read last shows meanwhile. A station from before (404) is as one with no hours.
  paceShown(address: string, force = true): void {
    const link = this.#links.get(address);
    if (!force && link !== undefined) {
      const state = this.#paceState(address, link);
      const now = this.#core.host.nowMs();
      if (state.lastOkAt !== null && now >= state.lastOkAt && now - state.lastOkAt < PACE_SWR_MS) {
        if (!state.swrPending) {
          state.swrPending = true;
          const turn = ++state.swrTurn;
          const wait = state.lastOkAt + PACE_SWR_MS - now;
          // timer: coalesce background SSE profilePace refreshes within PACE_SWR_MS
          this.#core.runner.fork(
            Effect.andThen(Effect.sleep(wait), Effect.sync(() => {
              if (this.#links.get(address) !== link || link.pace !== state) return;
              if (!state.swrPending || state.swrTurn !== turn) return;
              state.swrPending = false;
              if (this.#core.store.inUse({ topic: "profilePace", station: address })) this.paceShown(address, true);
            })),
            link.scoped,
          );
        }
        return;
      }
    }
    if (link?.pace) {
      link.pace.swrPending = false;
      link.pace.swrTurn++;
    }
    this.#enqueue(address, "profilePace", Priority.shown, this.#pace(address));
  }

  #pace(address: string, retry = false): Effect.Effect<void, CoreError> {
    const key = topicKey({ topic: "profilePace", station: address });
    const runRead = Effect.gen({ self: this }, function* () {
      const link = this.#links.get(address);
      if (!link || !this.reachable(address)) return;
      const state = this.#paceState(address, link);
      const prev = state.value;
      const prevRev = !retry && prev !== undefined && state.rev !== "" ? state.rev : null;
      let path = "/profiles/pace?v=2&compact=1";
      let held: { tag: string; answer: unknown } | null = null;
      let reqTail: PaceTailReq | null = null;
      if (!retry && prev !== undefined) {
        if (state.etag !== "") {
          const now = this.#core.host.nowMs();
          const clientFromHour = Math.max(state.fromHour, Math.floor(now / 3_600_000) - 192);
          const sinceHour = Math.max(clientFromHour, state.maxHour - 1);
          const fromQuarter = (clientFromHour + 184) * 4;
          const sinceQuarter = Math.max(fromQuarter, state.maxQuarter - 1);
          const pKey = `${clientFromHour}:${sinceHour}:${sinceQuarter}`;
          if (state.prefixKey !== pKey) {
            const compact = state.compact ?? encodePaceCompact(prev);
            state.compact = compact;
            state.prefixSha = pacePrefixSha(compact, clientFromHour, sinceHour, sinceQuarter);
            state.prefixKey = pKey;
          }
          reqTail = { fromHour: clientFromHour, sinceHour, sinceQuarter, prefix: state.prefixSha };
          path = `/profiles/pace?v=2&compact=1&fromHour=${clientFromHour}&sinceHour=${sinceHour}&sinceQuarter=${sinceQuarter}&prefix=${state.prefixSha}`;
          held = { tag: state.etag, answer: prev };
        } else if (prevRev !== null) {
          path = `/profiles/pace?v=2&compact=1&sinceRev=${encodeURIComponent(prevRev)}`;
        }
      }
      let answerTag: string | null = null;
      let wasNotModified = false;
      let notModifiedNowAt: number | null = null;
      const answer = yield* Effect.result(this.requests.call(link.addr, "GET", path, null, {
        quiet: true,
        held,
        tagged: (tag) => { answerTag = tag; },
        notModified: (headers) => {
          wasNotModified = true;
          const rawNow = headerOf(headers, PACE_NOW_AT_HEADER);
          const n = rawNow === null ? NaN : Number(rawNow);
          if (Number.isFinite(n)) notModifiedNowAt = n;
          return prev;
        },
      }));
      if (this.#links.get(address) !== link || link.pace !== state) return;
      if (answer._tag === "Failure") {
        // Unexpected 304 without If-None-Match: reject and refetch full unconditionally once.
        if (answer.failure.status === 304) {
          state.etag = "";
          state.rev = "";
          state.prefixKey = "";
          if (!retry) yield* this.#pace(address, true);
          return;
        }
        if (answer.failure.status !== 404) return;
      }
      if (wasNotModified && held !== null) {
        link.errors.delete(key);
        state.lastOkAt = this.#core.host.nowMs();
        if (notModifiedNowAt !== null) state.nowAt = notModifiedNowAt;
        return;
      }
      const said = answer._tag === "Success" ? answer.success : { profiles: {} };
      link.errors.delete(key);
      const merged = mergePace(prev, said, prevRev, reqTail);
      if (merged.kind === "refetch") {
        state.etag = "";
        state.rev = "";
        state.prefixKey = "";
        if (!retry) yield* this.#pace(address, true);
        return;
      }
      state.lastOkAt = this.#core.host.nowMs();
      const nextEtag = answerTag ?? "";
      const nextRev = merged.rev ?? "";
      const metaChanged = nextEtag !== state.etag || nextRev !== state.rev;
      state.etag = nextEtag;
      state.rev = nextRev;
      if (merged.kind === "unchanged" || !merged.changed) {
        if (metaChanged && state.value !== undefined) this.#keepPace(address, link, state);
        return;
      }
      state.value = merged.value;
      state.compact = encodePaceCompact(merged.value);
      const b = paceBounds(state.compact);
      state.fromHour = b.fromHour;
      state.maxHour = b.maxHour;
      state.maxQuarter = b.maxQuarter;
      state.prefixKey = "";
      this.#keepPace(address, link, state);
      this.onChange(address, "log", key);
    });
    if (retry) return runRead;
    return Effect.suspend(() => {
      if (!this.paceSlots.take(address, this.#front(address))) return Effect.void;
      return runRead.pipe(Effect.ensuring(Effect.sync(() => {
        this.paceSlots.release(address);
        this.#pacePump();
      })));
    });
  }

  /// The accounts' hours as the station said them last; undefined while it has not.
  pace(address: string): unknown {
    const link = this.#links.get(address);
    if (link !== undefined) return this.#paceState(address, link).value;
    const rec = this.#core.data.profilePace(address);
    if (rec !== undefined) {
      const parsed = parseJson(rec.body);
      if (parsed !== undefined) {
        if (isObject(parsed) && parsed.compact === 1) return decodePaceCompact(parsed) ?? undefined;
        if (isObject(parsed) && isObject(parsed.profiles)) return parsed;
      }
    }
    return this.#core.data.stationMemory(address, PACE);
  }

  #presets(address: string): Effect.Effect<void, CoreError> {
    const key = topicKey({ topic: "presets", station: address });
    const ws = ofAddress(address);
    const startGen = this.#core.store.authGen.workspaceAuthGen(ws);
    return Effect.gen({ self: this }, function* () {
      const link = this.#links.get(address);
      if (!link || !this.reachable(address)) return;
      const answer = yield* Effect.result(this.requests.call(link.addr, "GET", "/presets", null, { quiet: true }));
      if (this.#core.store.authGen.workspaceAuthGen(ws) !== startGen) return;
      if (answer._tag === "Success") {
        link.errors.delete(key);
        link.memory.set(PRESETS, answer.success);
        this.onChange(address, "log", key);
      } else if (answer.failure.status !== undefined) {
        link.memory.delete(PRESETS);
        link.errors.set(key, answer.failure);
        this.onChange(address, "errors", key);
      }
    });
  }

  /// The presets as the station said them last; undefined while it has not.
  presets(address: string): unknown {
    return this.#links.get(address)?.memory.get(PRESETS);
  }

  #memory(address: string): Effect.Effect<void, CoreError> {
    const key = topicKey({ topic: "memory", station: address });
    return Effect.gen({ self: this }, function* () {
      const link = this.#links.get(address);
      if (!link || !this.reachable(address)) return;
      const answer = yield* Effect.result(this.requests.call(link.addr, "GET", "/memory", null, { quiet: true }));
      if (answer._tag === "Success") {
        link.errors.delete(key);
        link.memory.set(MEMORY, answer.success);
        this.onChange(address, "log", key);
      } else if (answer.failure.status !== undefined && !link.memory.has(MEMORY)) {
        link.errors.set(key, answer.failure);
        this.onChange(address, "errors", key);
      }
    });
  }


  /// What a web link in a message is (GET /link-preview, the `linkPreview` topic), read as its card shows it (cardShown).
  linkPreviewShown(address: string, url: string): void {
    this.#cardShown(address, { topic: "linkPreview", station: address, url }, `/link-preview?url=${encode(url)}`, linkPreviewKey(url));
  }

  /// What a file a message names by its path is (GET /sessions/:key/peek, the `filePeek` topic: a few of its lines, a
  /// thumbnail, a directory's entries), read under the session `key`'s working directory as its card shows it (cardShown).
  filePeekShown(address: string, key: string, path: string, line: number | null): void {
    const topic: Topic = { topic: "filePeek", station: address, key, path, ...(line !== null ? { line } : {}) };
    const at = `/sessions/${encode(key)}/peek?path=${encode(path)}${line !== null ? `&line=${line}` : ""}`;
    this.#cardShown(address, topic, at, filePeekKey(key, path, line));
  }

  /// One message of a chat a link names (GET /threads/:id/entries of that entry alone, the `messagePeek` topic), read as
  /// its card shows it (cardShown).
  messagePeekShown(address: string, thread: number, seq: number): void {
    this.#cardShown(address, { topic: "messagePeek", station: address, thread, seq }, `/threads/${thread}/entries?from=${seq}&to=${seq}`, messagePeekKey(thread, seq));
  }

  /// Per-`(address, session)` version token for `chatPeekShown` (same start-time version capture model as
  /// `checkRestores`): positive versions represent queued/running fetches; `-1` marks an in-flight fetch whose card
  /// closed and was invalidated mid-flight so stale responses are discarded and entries cleaned up via `ensuring`.
  readonly #chatPeekVersion = new Map<string, number>();
  #chatPeekSeq = 0;

  /// One chat's row (archived or unlisted) a link names (`chatPeek` topic), read on demand as its hover card shows:
  /// tries `GET /chats?archived=1&session=<key>` (or `thread=<id>` for numeric / `t:<id>` keys), falling back on older
  /// stations that ignore `archived=1` to `GET /sessions/<key>?turns=0&jobs=now` (or `GET /threads/<id>`).
  chatPeekShown(address: string, session: string): void {
    const topic: Topic = { topic: "chatPeek", station: address, session };
    const key = topicKey(topic);
    const kept = chatPeekKey(session);
    const ws = ofAddress(address);
    const pk = join([address, session]);
    this.#chatPeekVersion.set(pk, ++this.#chatPeekSeq);
    this.#enqueue(address, key, Priority.shown, Effect.suspend(() => {
      let captured: number | undefined;
      return Effect.gen({ self: this }, function* () {
        captured = this.#chatPeekVersion.get(pk);
        if (captured === undefined || captured < 0) {
          if (captured !== undefined) this.#chatPeekVersion.delete(pk);
          return;
        }
        const runVersion = captured;
        const startGen = this.#core.store.authGen.workspaceAuthGen(ws);
        const stale = () =>
          this.#core.store.authGen.workspaceAuthGen(ws) !== startGen ||
          this.#chatPeekVersion.get(pk) !== runVersion;
        const link = this.#links.get(address);
        if (!link || !this.reachable(address) || stale()) return;
        const threadMatch = /^(?:t:)?(\d+)$/.exec(session);
        const path = threadMatch
          ? `/chats?archived=1&thread=${threadMatch[1]}`
          : `/chats?archived=1&session=${encode(session)}`;
        const answer = yield* Effect.result(this.requests.call(link.addr, "GET", path, null, { quiet: true }));
        if (stale()) return;
        if (answer._tag === "Success") {
          const rows = Array.isArray(get(answer.success, "rows")) ? (get(answer.success, "rows") as Record<string, any>[]) : [];
          const matched = rows.find((r) => isObject(r) && (r.id === session || r.session === session || (threadMatch !== null && String(r.thread) === threadMatch[1]))) ?? rows[0];
          if (isObject(matched)) {
            link.errors.delete(key);
            const entry = { row: matched, archived: Boolean(matched.archived) };
            deepFreeze(entry);
            link.memory.set(kept, entry);
            this.onChange(address, "log", key);
            return;
          }
          // Empty rows: either the chat doesn't exist, or an older station ignored `archived=1` on scoped `/chats`.
          const fallbackPath = threadMatch === null
            ? `/sessions/${encode(session)}?turns=0&jobs=now`
            : `/threads/${threadMatch[1]}`;
          const fallback = yield* Effect.result(this.requests.call(link.addr, "GET", fallbackPath, null, { quiet: true }));
          if (stale()) return;
          if (fallback._tag === "Success") {
            const synthesized = threadMatch === null
              ? chatRowFromSession(fallback.success, session)
              : chatRowFromThread(fallback.success, Number(threadMatch[1]), session);
            link.errors.delete(key);
            const entry = synthesized !== null ? { row: synthesized, archived: Boolean(synthesized.archived) } : { row: null, archived: false };
            deepFreeze(entry);
            link.memory.set(kept, entry);
            this.onChange(address, "log", key);
            return;
          }
          if (fallback.failure.status === 404) {
            link.errors.delete(key);
            const entry = { row: null, archived: false };
            deepFreeze(entry);
            link.memory.set(kept, entry);
            this.onChange(address, "log", key);
            return;
          }
          if (fallback.failure.status !== undefined && !link.memory.hasLoaded(kept) && this.#core.store.inUse(topic)) {
            link.errors.set(key, fallback.failure);
            this.onChange(address, "errors", key);
          }
          return;
        } else if (answer.failure.status !== undefined && !link.memory.hasLoaded(kept) && this.#core.store.inUse(topic)) {
          link.errors.set(key, answer.failure);
          this.onChange(address, "errors", key);
        }
      }).pipe(Effect.ensuring(Effect.sync(() => {
        const cur = this.#chatPeekVersion.get(pk);
        if (cur !== undefined && (cur === captured || cur < 0)) {
          this.#chatPeekVersion.delete(pk);
        }
      })));
    }));
  }

  /// What a link in a message is, for its card (`topic`, the station's `path`), read each time the card shows it (a pull
  /// request's state moves, a file is written; the station keeps what it found a while, so it answers at once), what was
  /// read last kept in the link's memory (`kept`, the latest few of its kind) and shown meanwhile.
  #cardShown(address: string, topic: Topic, path: string, kept: string): void {
    const key = topicKey(topic);
    this.#enqueue(address, key, Priority.shown, Effect.gen({ self: this }, function* () {
      const link = this.#links.get(address);
      if (!link || !this.reachable(address)) return;
      const answer = yield* Effect.result(this.requests.call(link.addr, "GET", path, null, { quiet: true }));
      if (answer._tag === "Success") {
        link.errors.delete(key);
        link.memory.set(kept, answer.success);
        this.onChange(address, "log", key);
      } else if (answer.failure.status !== undefined && (topic.topic === "filePeek" || !link.memory.has(kept))) {
        // A path may no longer exist (or be readable). Its previous preview must not conceal the station's answer.
        if (topic.topic === "filePeek") link.memory.delete(kept);
        link.errors.set(key, answer.failure);
        this.onChange(address, "errors", key);
      }
    }));
  }

  /// A job's log as it is now (its `lines` last lines), once a run: its topic opened (what was kept of it shows
  /// meanwhile). The station's stream says how it grows from then on (an older station's does not: its log is as it was
  /// when opened).
  readLog(address: string, job: string, lines: number): void {
    const key = logKey(job, lines);
    if (this.#links.get(address)?.memory.fresh(key)) return;
    const tKey = topicKey({ topic: "jobLog", station: address, job, lines });
    const ws = ofAddress(address);
    const startGen = this.#core.store.authGen.workspaceAuthGen(ws);
    this.#enqueue(
      address,
      `log/${startGen}/${job}/${lines}`,
      Priority.shown,
      Effect.gen({ self: this }, function* () {
        const link = this.#links.get(address);
        if (!link || !this.reachable(address)) return;
        const answer = yield* Effect.result(this.requests.call(link.addr, "GET", `/jobs/${encode(job)}/log?lines=${lines}`, null, { quiet: true }));
        if (this.#core.store.authGen.workspaceAuthGen(ws) !== startGen) return;
        if (answer._tag === "Success") {
          link.errors.delete(tKey);
          link.followsLogs = get(answer.success, "follows") === true;
          // What the stream said meanwhile is newer.
          if (!link.memory.fresh(key)) {
            link.memory.set(key, logged(link.memory.get(key), str(get(answer.success, "text")) ?? "", get(answer.success, "outputAt") ?? null));
            this.onChange(address, "log", tKey);
          }
        } else if (answer.failure.status !== undefined) {
          link.memory.delete(key);
          link.errors.set(tKey, answer.failure);
          this.onChange(address, "errors", tKey);
        }
      }),
    );
  }

  #cancelSearch(address: string, key: string): void {
    const timer = this.#searchTimers.get(key);
    if (timer) {
      this.#searchTimers.delete(key);
      this.#core.runner.interrupt(timer);
    }
    this.#searches.delete(key);
    this.#core.scheduler.cancel(address, `${address} search/${key}`);
  }

  /// A search is no longer subscribed (before eviction): cancel any pending settle timer or in-flight request
  /// without discarding cached results.
  searchPaused(topic: Topic): void {
    this.#cancelSearch(topic.station as string, topicKey(topic));
  }

  /// What a search finds on the station (`stationSearch`): asked a moment after the words stop changing
  /// (one shown that long), at the urgency of what is shown, and again as it is shown again; held in memory while
  /// shown, the station's answer as it came. A station from before search answers 404: said so (its `err`), and it is not asked again while shown.
  /// `again`: asked again as the station's chats changed (said to it: `again=1`, answered as found lately).
  searchShown(topic: Topic, again = false): void {
    const address = topic.station as string;
    const key = topicKey(topic);
    // Cancel any superseded searches on this station that are no longer shown so they cannot hold lane slots.
    for (const [otherKey, otherTopic] of [...this.#searches]) {
      if (otherTopic.station === address && otherKey !== key && !this.#core.views.searchShownNow(otherTopic)) {
        this.#cancelSearch(address, otherKey);
      }
    }
    const prev = this.#searchTimers.get(key);
    if (prev) {
      this.#searchTimers.delete(key);
      this.#core.runner.interrupt(prev);
    }
    const link = this.#links.get(address);
    // Asked again each time it is shown (what was found before shown meanwhile): what a station holds changes.
    const refused = link?.errors.get(key);
    if (!link || (refused && (refused.status ?? 500) < 500)) return;
    if (refused) {
      link.errors.delete(key);
      this.onChange(address, "errors", key);
    }
    this.#searches.set(key, topic);
    const fiber = this.#core.runner.fork(
      Effect.sleep(SEARCH_SETTLE_MS).pipe( // timer: debounce search typing
        Effect.andThen(
          Effect.sync(() => {
            if (this.#searchTimers.get(key) === fiber) this.#searchTimers.delete(key);
            if (this.#core.views.searchShownNow(topic)) this.#enqueue(address, `search/${key}`, Priority.shown, this.#search(topic, again));
            else this.#searches.delete(key);
          }),
        ),
      ),
    );
    this.#searchTimers.set(key, fiber);
  }

  #search(topic: Topic, again: boolean): Effect.Effect<void, CoreError> {
    return Effect.gen({ self: this }, function* () {
      const address = topic.station as string;
      const key = topicKey(topic);
      const link = this.#links.get(address);
      if (!link || !this.reachable(address) || !this.#core.views.searchShownNow(topic)) {
        this.#searches.delete(key);
        return;
      }
      const params = [`q=${encode(topic.q as string)}`];
      if (typeof topic.kind === "string") params.push(`kinds=${encode(topic.kind)}`);
      if (typeof topic.limit === "number") params.push(`limit=${topic.limit}`);
      if (topic.archived === true) params.push("archived=1");
      if (again) params.push("again=1");
      const answer = yield* Effect.result(this.requests.call(link.addr, "GET", `/search?${params.join("&")}`, null, { quiet: true }));
      this.#searches.delete(key);
      if (!this.#core.views.searchShownNow(topic)) return;
      if (answer._tag === "Success") {
        // (what a search found: asked again each time it is shown, not kept)
        link.errors.delete(key);
        link.memory.hold(key, answer.success);
        this.onChange(address, "log", key);
      } else {
        // Refused (a station from before search), busy, or transient network/timeout failure:
        // surface it so the view stops waiting; non-4xx errors are retried next time it is shown.
        link.errors.set(key, answer.failure);
        this.onChange(address, "errors", key);
      }
    });
  }

  /// What the station holds changed (a chat said in, archived, removed; a job): the searches of it shown are asked
  /// again (what was found shown meanwhile), the rest let go.
  #searchStale(address: string): void {
    if (this.#staleSearches.has(address)) return;
    this.#staleSearches.add(address);
    this.#core.runner.fork(
      Effect.sleep(SEARCH_STALE_MS).pipe(
        Effect.andThen(
          Effect.sync(() => {
            this.#staleSearches.delete(address);
            this.#askSearchesAgain(address);
          }),
        ),
      ),
    );
  }

  #askSearchesAgain(address: string): void {
    const link = this.#links.get(address);
    if (!link) return;
    for (const key of [...link.memory.keys()]) {
      if (!key.includes('"stationSearch"')) continue;
      const topic = JSON.parse(key) as Topic;
      if (topic.topic !== "stationSearch") continue;
      if (this.#core.views.searchShownNow(topic)) this.searchShown(topic, true);
      else if (!this.#core.store.inUse(topic)) link.memory.delete(key);
    }
  }

  /// A search no longer shown: let go.
  searchHidden(topic: Topic): void {
    const address = topic.station as string;
    const key = topicKey(topic);
    this.#cancelSearch(address, key);
    const link = this.#links.get(address);
    if (!link) return;
    link.memory.delete(key);
    link.errors.delete(key);
  }

  /// A task of the station's lane; its key is `<address> <what>` (what `prioritize` matches).
  #enqueue(address: string, what: string, priority: number, work: Effect.Effect<void, CoreError>) {
    return this.#core.scheduler.enqueue(address, `${address} ${what}`, priority, work, this.#links.get(address));
  }

  /// Asks for a task and waits on it (a write's after-effects, a call a person waits on).
  ask(address: string, what: string, work: Effect.Effect<void, CoreError>): Effect.Effect<void, CoreError> {
    return this.#core.scheduler.ask(address, `${address} ${what}`, Priority.asked, work);
  }

  #startReconnectBg(address: string, link: Link | undefined): void {
    if (this.also.length === 0) return;
    if (!this.reconnectBgSlots.take(address, this.#front(address))) return;
    const token = ++this.#reconnectBgSeq;
    this.#reconnectBgToken.set(address, token);
    const ds = this.also.map((part, i) => this.#enqueue(address, `also/${i}`, Priority.background, part.read(address)));
    const wait = Effect.ensuring(
      Effect.ignore(Effect.all(ds.map((d) => Deferred.await(d)), { mode: "result" })),
      Effect.sync(() => {
        if (this.#reconnectBgToken.get(address) === token) {
          this.#reconnectBgToken.delete(address);
          this.reconnectBgSlots.release(address);
          this.#reconnectBgPump();
        }
      }),
    );
    if (link !== undefined) this.#core.runner.fork(wait, link.scoped);
    else this.#core.runner.fork(wait);
  }

  #reconnectBgPump(): void {
    const canRun = (address: string) => !this.#links.has(address) || this.reachable(address);
    for (let turn = this.reconnectBgSlots.turns(canRun); turn.length > 0; turn = this.reconnectBgSlots.turns(canRun)) {
      for (const address of turn) {
        const link = this.#links.get(address);
        if (link !== undefined && this.reachable(address) && this.also.length > 0) {
          this.#startReconnectBg(address, link);
        }
        this.reconnectBgSlots.settle(address);
      }
    }
  }

  slackAppShown(address: string, connect: string): void {
    if (connect === "") return;
    const topic: Topic = { topic: "slackApp", station: address, connect };
    this.#enqueue(address, `slackApp/${connect}`, Priority.shown, this.#read(address, topic, `/connects/${encode(connect)}/slack-app`, undefined, null, 0, undefined, true));
  }

  #slackConnects(address: string): string[] {
    const overview = this.#core.data.shared({ topic: "overview", station: address });
    return ((get(overview, "connects") as unknown[] | undefined) ?? []).flatMap((c) => {
      const id = str(get(c, "id"));
      return id && (get(c, "kind") === "slack" || get(c, "slack") !== undefined || get(c, "surface") === "slack") ? [id] : [];
    });
  }

  /// Reads one held topic: a 4xx while nothing is held is its error (the topic says so); anything else passes, and
  /// is read again a little later (less and less often, a few times) while the station stays reached.
  /// `unread`: told where it is not read (the station read afresh: cursor.ts). `noHedge`: read in the background, never
  /// asked twice at once (requests.ts NO_HEDGE), as its asking again a little later is.
  #read(address: string, topic: Topic, path: string, shape?: (answer: unknown) => unknown, ctx: SpanContext | null = null, attempt = 0, unread?: () => void, noHedge = false, forceWhole = false): Effect.Effect<void, CoreError> {
    return this.#asked((read) => Effect.gen({ self: this }, function* () {
      if (!this.reachable(address) || !this.#links.has(address)) return unread?.();
      const link = this.#links.get(address)!;
      const epoch = link.cursor.epoch;
      const gen = this.#core.store.readGen(topic);
      const isOverview = !shape && topic.topic === "overview" && path === "/overview";
      const me = this.#me(address) ?? "";
      const wantScope = isOverview ? overviewScope(me) : "";
      const heldTag = !forceWhole && isOverview && this.#core.data.hasOverviewDoc(address) ? this.#core.data.syncTag(address, "overview") : null;
      const moves = isOverview ? this.#core.views?.local.moveSequence() : undefined;
      const startOverviewDirty = link.overviewDirtyGen;
      const useTag = heldTag !== null && heldTag.scope === wantScope ? heldTag : null;
      let responseTag: string | null = null;
      const answer = yield* Effect.result(
        shape
          ? Effect.map(this.requests.call(link.addr, "GET", path, null, { quiet: true, ctx, noHedge }), (value) => ({ value: shape(value), changed: undefined }))
          : isOverview
            ? Effect.map(
                this.requests.call(link.addr, "GET", path, null, {
                  quiet: true,
                  ctx,
                  noHedge,
                  ...(useTag !== null ? { held: { tag: useTag.etag, answer: NOT_MODIFIED } } : {}),
                  tagged: (tag) => { responseTag = tag; },
                }),
                (value) => ({ value, changed: undefined }),
              )
            : this.#whole(link, topic, path, ctx, noHedge),
      );
      if (this.#links.get(address) !== link || (isOverview && moves !== undefined && moves < link.moveReadAfter)) return;
      const key = topicKey(topic);
      if (answer._tag === "Success") {
        if (this.#core.store.readGen(topic).authGen !== gen.authGen) return;
        if (isOverview) {
          const concurrentOverview =
            link.overviewDirtyGen !== startOverviewDirty ||
            this.#retold.since(read, address).some((ev) => OVERVIEW_RETOLD.has(ev.name));
          if (answer.success.value === NOT_MODIFIED) {
            if (concurrentOverview || !this.#core.data.hasOverviewDoc(address) || this.#core.data.syncTag(address, "overview")?.etag !== useTag?.etag) {
              // In-flight SSE overview/patch arrived while 304 was in flight: re-read unconditionally so late 304 never masks or overwrites newer state.
              this.#enqueue(address, `again/${key}`, Priority.shown, this.#read(address, topic, path, shape, null, attempt, undefined, true, true));
              return;
            }
            link.errors.delete(key);
            this.#core.confirmWorkspaceAuth?.(ofAddress(address), topic, gen.authGen);
            this.#retell(address, read);
            if (moves !== undefined) this.#core.views.local.confirmAsked(address, moves);
            this.#paid(address, link, topic.topic, epoch);
            return;
          }
          link.errors.delete(key);
          const saveTag: SyncTagRecord | null = !concurrentOverview && responseTag !== null ? { etag: responseTag, scope: wantScope } : null;
          this.#core.data.putOverviewWithTag(address, answer.success.value, true, saveTag);
          this.#core.confirmWorkspaceAuth?.(ofAddress(address), topic, gen.authGen);
          this.#retell(address, read);
          if (moves !== undefined) this.#core.views.local.confirmAsked(address, moves);
          this.#paid(address, link, topic.topic, epoch);
          return;
        }
        link.errors.delete(key);
        this.#core.data.set(topic, answer.success.value, true, answer.success.changed);
        if (topic.topic === "threads" && Array.isArray(answer.success.value)) {
          // Include held rows of an incremental answer. Another read can have learned the
          // revision without ever having received its page. Do this before paying the event cursor.
          for (const view of answer.success.value) {
            if (!get(view, "entryRevision") && !get(view, "letterRevision")) continue;
            const id = u64(get(view, "id"));
            if (id !== null && !link.changedThreads.has(id)) this.#attachments(link, id, view);
          }
          this.#core.data.of(address)?.checkedAttachments(address);
        }
        this.#core.confirmWorkspaceAuth?.(ofAddress(address), topic, gen.authGen);
        if (topic.topic === "jobs" && !link.jobsRead) {
          link.jobsRead = true;
          this.onChange(address, "link");
        }
        this.#retell(address, read);
        if (topic.topic === "sessions") this.unlisted(address);
        if (topic.topic === "jobs") this.jobUnheld(address);
        this.#paid(address, link, topic.topic, epoch);
        return;
      }
      // Not answered (a station's no is how it stands, read again or not).
      if (answer.failure.status === undefined || answer.failure.status >= 500) unread?.();
      if (this.#core.data.shared(topic) === undefined && answer.failure.status !== undefined && answer.failure.status >= 400 && answer.failure.status < 500) {
        link.errors.set(key, answer.failure);
        this.onChange(address, "errors", key);
      } else if ((answer.failure.status === undefined || answer.failure.status >= 500) && attempt < READ_RETRIES) {
        const again = Effect.sleep(READ_RETRY_MS * 2 ** attempt).pipe(
          Effect.andThen(Effect.sync(() => void this.#enqueue(address, `again/${key}`, Priority.background, this.#read(address, topic, path, shape, null, attempt + 1, undefined, true)))),
        );
        this.#core.runner.fork(again, link.scoped);
      }
    }));
  }

  /// A read of a station's, asked as `work` starts: what it is known by while it is out (retold.ts), for what it brings to
  /// be told again on top of (`#retell`).
  #asked<A, E>(work: (read: number) => Effect.Effect<A, E>): Effect.Effect<A, E> {
    return Effect.suspend(() => {
      const read = this.#retold.asked();
      return work(read).pipe(Effect.ensuring(Effect.sync(() => this.#retold.over(read))));
    });
  }

  /// What `GET path` answers. A list some of which is held is asked as what changed of it (POST /changed/<list>, each
  /// held row's digest sent), and put together from what came and what is held, in the station's order: read again
  /// after a stream that could not be resumed, most of a list is as it is held, and on a slow link it was most of the
  /// wait. A station from before is asked the list whole (and tried again after CHANGES_RETRY_MS). `changed`: the keys of
  /// the rows it sent, the rest being as held (none where it was read whole), so that only those are compared with what
  /// is written (account.ts setSessions, setThreads).
  #whole(link: Link, topic: Topic, path: string, ctx: SpanContext | null, noHedge = false): Effect.Effect<{ value: unknown; changed: ReadonlySet<string> | undefined }, CoreError> {
    const whole = Effect.map(this.requests.call(link.addr, "GET", path, null, { quiet: true, ctx, noHedge }), (value) => ({ value, changed: undefined }));
    const id = LIST_ID[topic.topic];
    const refused = link.changesRefused !== null && this.#core.host.nowMs() - link.changesRefused < CHANGES_RETRY_MS;
    const held = id === undefined || refused ? undefined : this.#core.data.shared(topic);
    if (id === undefined || !Array.isArray(held) || held.length === 0) return whole;
    const rows = new Map<string, unknown>();
    const digests: Record<string, string> = {};
    for (const row of held) {
      const key = idText(get(row, id));
      if (key === null) continue;
      rows.set(key, row);
      digests[key] = digest(row);
    }
    return Effect.gen({ self: this }, function* () {
      const asked = yield* Effect.result(this.requests.call(link.addr, "POST", `/changed${path}`, { held: digests }, { quiet: true, ctx, headers: [[READS, "1"]], noHedge }));
      if (asked._tag === "Failure") {
        // Not answered: failed as a read is. Answered no (a station from before has no such route): read whole.
        if (asked.failure.status === undefined) return yield* Effect.fail(asked.failure);
        if (asked.failure.status === 404 && noRoute(asked.failure)) link.changesRefused = this.#core.host.nowMs();
        return yield* whole;
      }
      const order = get(asked.success, "order");
      const changed = get(asked.success, "rows");
      if (!Array.isArray(order) || !Array.isArray(changed)) return yield* whole;
      const sent = new Set<string>();
      for (const row of changed) {
        const key = idText(get(row, id));
        if (key === null) continue;
        rows.set(key, row);
        sent.add(key);
      }
      const list: unknown[] = [];
      for (const key of order) {
        const row = rows.get(idText(key) ?? "");
        // Neither held nor sent: read whole.
        if (row === undefined) return yield* whole;
        list.push(row);
      }
      return { value: list, changed: sent };
    });
  }

  /// The station's logins, read whole: in its link's memory, as its stream then tells them. A
  /// station from before them answers 404: it has none (the page offers none).
  #machineLogins(address: string, ctx: SpanContext | null = null, noHedge = false): Effect.Effect<void, CoreError> {
    return Effect.gen({ self: this }, function* () {
      const link = this.#links.get(address);
      if (!link || !this.reachable(address)) return;
      const answer = yield* Effect.result(this.requests.call(link.addr, "GET", "/machine-logins", null, { quiet: true, ctx, noHedge }));
      if (answer._tag === "Success") logins.putList(link, answer.success);
      else if (answer.failure.status === 404) logins.unsupported(link);
      // (the station's no: what its logins' topics answer while none is kept, till a read is answered)
      else if (answer.failure.status !== undefined) link.errors.set(logins.LIST_KEY, answer.failure);
      else return;
      if (answer._tag === "Success" || answer.failure.status === 404) link.errors.delete(logins.LIST_KEY);
      this.onChange(address, "logins");
    });
  }

  /// A login as its station says it now (an event, or a write's answer): in place; ended, its relay stops.
  putMachineLogin(address: string, login: unknown): void {
    const link = this.#links.get(address);
    if (!link || !logins.putLogin(link, login)) return;
    const id = str(get(login, "id"));
    if (id !== null && typeof get(login, "endedAt") === "number") this.relays.ended(address, id);
    this.onChange(address, "logins");
  }

  /// The station's usage changed (or may have: read again): read while a page shows it, else only marked to be read once
  /// one does. It is some 200 KB and changes with every model call an agent makes: read on each whatever was shown, it
  /// was most of what a slow link carried. `from`: when the earliest call recorded since was made, as the station said
  /// (only the days from then on are read again); null: all of it. The read asked for, if any.
  #usageChanged(address: string, ctx: SpanContext | null = null, from: number | null = null, forceWhole = false): Deferred.Deferred<void, CoreError>[] {
    const link = this.#links.get(address);
    if (link) {
      link.usageCurrent = false;
      if (forceWhole) link.usageForceWhole = true;
      link.usageFrom = from === null || link.usageFrom === null ? null : Math.min(link.usageFrom ?? Infinity, from);
    }
    if (from !== null || forceWhole) {
      const was = this.#usagePending.get(address) ?? { from: null, whole: false, seq: 0 };
      const now = this.#core.host.nowMs();
      const windowFrom = dayOf(now, this.#core.host.utcOffsetMin(now)).from - 59 * 86_400_000;
      const whole = was.whole || from === null || from < windowFrom;
      this.#usagePending.set(address, { from: whole ? was.from : Math.min(was.from ?? Infinity, from!), whole, seq: was.seq + 1 });
    }
    if (!this.#core.store.inUse({ topic: "stationUsage", station: address })) return [];
    if (this.#usageReading.get(address)?.link === link) return [];
    if (link?.usageQueued) return [];
    if (link) link.usageQueued = true;
    return [this.#enqueue(address, "usage", Priority.background, this.#usage(address, ctx))];
  }

  /// The station's archived chats may have changed: read while a page shows them (the archive), else only marked to be
  /// read once one does. Every chat ever archived: read with each snapshot and archiving, it was a large part of what a
  /// slow link carried for a page seldom opened.
  #archivedChanged(address: string, ctx: SpanContext | null = null): Deferred.Deferred<void, CoreError>[] {
    const link = this.#links.get(address);
    if (link) {
      link.archivedCurrent = false;
      link.archivedFloor = null;
    }
    if (!this.#core.store.inUse({ topic: "archivedRows", station: address })) return [];
    return [this.#enqueueArchived(address, "archived", Priority.background, this.#archived(address, ctx))];
  }

  /// A page shows the station's archived chats: read, unless what is held already covers what is shown.
  archivedShown(address: string): void {
    const link = this.#links.get(address);
    if (!link) return;
    if (link.archivedCurrent || link.archiveReading) return;
    const floor = this.#core.views.archiveFloor(address);
    if (floor !== null && link.archivedFloor !== null && link.archivedFloor <= floor) return;
    this.#enqueueArchived(address, "archived", Priority.shown, this.#archived(address));
  }

  /// No active view watches `archivedRows` for `address` any longer: stop any in-flight pagination sweep at once.
  /// If a full sweep had already finished (`!archiveReading`), `archivedCurrent` stays true so reopening does not re-read.
  archivedHidden(address: string): void {
    const link = this.#links.get(address);
    this.#archiveWaiting.delete(address);
    this.#archiveSlotToken.delete(address);
    this.archiveSlots.forget(address);
    if (link) {
      const wasReading = link.archiveReading;
      const task = link.archiveTask;
      if (wasReading || task !== null) {
        link.archiveSweep++;
        link.archiveTask = null;
        if (task !== null) this.#core.scheduler.cancel(address, task);
        if (wasReading) {
          link.archivedCurrent = false;
          link.archiveReading = false;
          this.onChange(address, "link");
        }
      }
    }
    this.#scheduleArchivePump();
  }

  /// Coalesces pump calls triggered during bulk `archivedHidden` (e.g. closing the archive view across 12 stations)
  /// so waiting stations are not woken and immediately cancelled one by one in the same synchronous teardown.
  #scheduleArchivePump(): void {
    if (this.#archivePumpScheduled || this.archiveSlots.waiting === 0) return;
    this.#archivePumpScheduled = true;
    this.#core.runner.fork(
      Effect.yieldNow.pipe(
        Effect.andThen(Effect.sync(() => {
          this.#archivePumpScheduled = false;
          this.#archivePump();
        })),
      ),
    );
  }

  #archivePump(): void {
    const canRun = (address: string) => {
      const pending = this.#archiveWaiting.get(address);
      if (pending === undefined || !this.#links.has(address)) return true;
      return this.#core.scheduler.canStart(address, `${address} ${pending.what}`, pending.priority);
    };
    for (let turn = this.archiveSlots.turns(canRun); turn.length > 0; turn = this.archiveSlots.turns(canRun)) {
      for (const address of turn) {
        const pending = this.#archiveWaiting.get(address);
        this.#archiveWaiting.delete(address);
        const link = this.#links.get(address);
        if (pending !== undefined && link !== undefined && this.#core.store.inUse({ topic: "archivedRows", station: address })) {
          this.#settleWoken(this.#enqueueArchived(address, pending.what, pending.priority, pending.work()), () => {
            this.archiveSlots.settle(address);
            this.#archivePump();
          });
        } else {
          this.archiveSlots.settle(address);
        }
      }
    }
  }

  #enqueueArchived(address: string, what: string, priority: number, work: Effect.Effect<void, CoreError>) {
    const link = this.#links.get(address);
    const prev = link?.archiveTask ?? null;
    const key = `${address} ${what}`;
    if (prev !== null && prev !== key) this.#core.scheduler.cancel(address, prev);
    if (link) link.archiveTask = key;
    return this.#enqueue(address, what, priority, work);
  }

  /// The station's archive, read a page at a time from its latest (`?page=`, its next where the one before ended): each
  /// page merged incrementally into SQLite (`mergeArchivedPage`), stopping as soon as no active view watches it
  /// (`archivedHidden`) or a bounded viewer's window (`archiveFloor`, e.g. `fleet`'s 8 days) is covered. Read whole at
  /// once, the archive of many chats took 60 s on a station, every other read of devices waiting (2026-11-03). A station
  /// from before pages none: its answer, the whole list, is put in as it was. A page not answered is asked again a
  /// little later (as `#read`); given up on, what was read stays, said to fall short (`archiveFailed`), and it is read
  /// again as it is shown again.
  #archived(address: string, ctx: SpanContext | null = null): Effect.Effect<void, CoreError> {
    return Effect.suspend(() => {
      const link = this.#links.get(address);
      const topic = { topic: "archivedRows", station: address };
      if (!link || !this.#core.store.inUse(topic)) return Effect.void;
      const sweep = ++link.archiveSweep;
      this.#archiveWaiting.delete(address);
      link.archivedCurrent = true;
      link.archiveReading = true;
      link.archiveFailed = null;
      link.archivedFloor = null;
      this.onChange(address, "link");
      return this.#archivedFrom(address, topic, "", sweep, new Set<string>(), null, null, ctx);
    });
  }

  #archivedFrom(
    address: string,
    topic: Topic,
    page: string,
    sweep: number,
    seen: Set<string>,
    prevOrd: number | null,
    upperBound: number | null,
    ctx: SpanContext | null,
    attempt = 0,
    startGen?: number,
  ): Effect.Effect<void, CoreError> {
    return this.#asked((asked) => Effect.gen({ self: this }, function* () {
      const link = this.#links.get(address);
      if (!link || link.archiveSweep !== sweep) return;
      const stopped = (why: string | null) => {
        if (this.#links.get(address) !== link || link.archiveSweep !== sweep) return;
        link.archivedCurrent = false;
        link.archiveReading = false;
        link.archiveFailed = why;
        link.archiveTask = null;
        this.onChange(address, "link");
      };
      if (!this.reachable(address) || !this.#core.store.inUse(topic)) return stopped(null);
      const ws = ofAddress(address);
      const readGen = startGen ?? this.#core.store.authGen.workspaceAuthGen(ws);
      // (the first page of a station in front of the person goes at once: what is read after it waits as any)
      if (!this.archiveSlots.take(address, page === "" && this.#front(address))) {
        this.#archiveWaiting.set(address, {
          what: `archived/${page}`,
          priority: page === "" ? Priority.shown : Priority.background,
          work: () => this.#archivedFrom(address, topic, page, sweep, seen, prevOrd, upperBound, ctx, attempt, readGen),
        });
        return;
      }
      this.#archiveWaiting.delete(address);
      const slotToken = ++this.#archiveSlotSeq;
      this.#archiveSlotToken.set(address, slotToken);
      const said = yield* Effect.result(
        this.requests.call(link.addr, "GET", `/chats?archived=1&page=${encode(page)}`, null, { quiet: true, ctx }),
      ).pipe(
        Effect.ensuring(Effect.sync(() => {
          if (this.#archiveSlotToken.get(address) === slotToken) {
            this.#archiveSlotToken.delete(address);
            this.archiveSlots.release(address);
            this.#archivePump();
          }
        })),
      );
      if (this.#links.get(address) !== link || link.archiveSweep !== sweep) return;
      if (!this.#core.store.inUse(topic)) return stopped(null);
      if (said._tag === "Failure") {
        const { status, message } = said.failure;
        if ((status !== undefined && status < 500) || attempt >= READ_RETRIES) return stopped(message);
        const again = Effect.sleep(READ_RETRY_MS * 2 ** attempt).pipe(
          Effect.andThen(Effect.sync(() => {
            if (this.#links.get(address) !== link || link.archiveSweep !== sweep || !this.#core.store.inUse(topic)) return;
            void this.#enqueueArchived(
              address,
              `archived/${page}`,
              Priority.background,
              this.#archivedFrom(address, topic, page, sweep, seen, prevOrd, upperBound, null, attempt + 1, readGen),
            );
          })),
        );
        this.#core.runner.fork(again, link.scoped);
        return;
      }
      if (this.#core.store.authGen.workspaceAuthGen(ws) !== readGen) {
        return stopped(null);
      }
      const answer = said.success;
      const key = topicKey(topic);
      link.errors.delete(key);
      if (Array.isArray(answer)) {
        link.archiveReading = false;
        link.archivedFloor = null;
        link.archiveTask = null;
        this.#core.data.set(topic, answer);
        this.#core.confirmWorkspaceAuth?.(ws, topic, readGen);
        this.#retell(address, asked);
        this.onChange(address, "link");
        return;
      }
      // A page's rows are all that its items touch, so a chat of several agents can be in more than one page: once.
      const fresh: unknown[] = [];
      for (const r of arr(get(answer, "rows"))) {
        const id = str(get(r, "id"));
        if (id === null || seen.has(id)) continue;
        seen.add(id);
        fresh.push(r);
      }
      const next = str(get(answer, "next"));
      const rawEnd = next === null ? null : Number(next.slice(0, next.indexOf(":")));
      const end = rawEnd !== null && Number.isFinite(rawEnd) ? rawEnd : null;
      const floor = next === null ? null : this.#core.views.archiveFloor(address);
      const boundedDone = floor !== null && end !== null && end < floor;
      const clearBefore = page === "" && !this.#core.store.isAuthorized(topic);
      if (next === null || boundedDone) {
        link.archiveReading = false;
        link.archiveTask = null;
        if (boundedDone) {
          link.archivedCurrent = false;
          link.archivedFloor = floor;
        } else {
          link.archivedFloor = null;
        }
      }
      const nextOrd = this.#core.data.mergeArchivedPage(address, fresh, {
        seen,
        prevOrd,
        upperBound,
        lowerBound: end,
        clearBefore,
        done: next === null,
      });
      this.#core.confirmWorkspaceAuth?.(ws, topic, readGen);
      this.#retell(address, asked);
      if (next === null || boundedDone) {
        this.onChange(address, "link");
      } else if (this.#links.get(address) === link && link.archiveSweep === sweep && this.#core.store.inUse(topic)) {
        this.#enqueueArchived(
          address,
          `archived/${next}`,
          Priority.background,
          this.#archivedFrom(address, topic, next, sweep, seen, nextOrd, end, null, 0, readGen),
        );
      } else {
        stopped(null);
      }
    }));
  }

  /// A page shows the station's usage: read, unless what is held is as the station has it.
  /// A folder of the station's drive shown: read again, ahead of what is kept current around it.
  driveShown(address: string, root: string, path: string): void {
    if (this.#links.has(address)) this.#enqueue(address, `drive/${root}/${path}`, Priority.shown, this.#drive(address, root, path));
  }

  /// A folder of the drive read: held as the station has it now. Refused (gone, out of its root, not a root any more):
  /// said so even where it was held before, which stays to be seen meanwhile. Not answered (no answer in time, the
  /// station failing, the link dropping): what is held stays; where nothing is, why is said rather than a wait that never
  /// ends (it is read again as it is shown again, and as the station's stream comes back).
  #drive(address: string, root: string, path: string, ctx: SpanContext | null = null): Effect.Effect<void, CoreError> {
    return Effect.gen({ self: this }, function* () {
      const link = this.#links.get(address);
      if (!link || !this.reachable(address)) return;
      const topic: Topic = { topic: "drive", station: address, root, path };
      const key = topicKey(topic);
      const gen = this.#core.store.readGen(topic);
      const answer = yield* Effect.result(this.requests.call(link.addr, "GET", `/drive/list?root=${encode(root)}&path=${encode(path)}`, null, { quiet: true, ctx }));
      if (answer._tag === "Success") {
        if (this.#core.store.readGen(topic).authGen !== gen.authGen) return;
        const had = link.errors.delete(key);
        this.#core.data.set(topic, answer.success);
        this.#core.confirmWorkspaceAuth?.(ofAddress(address), topic, gen.authGen);
        if (had) this.onChange(address, "errors", key);
      } else if (answer.failure.status !== undefined && answer.failure.status >= 400 && answer.failure.status < 500) {
        // Not there now: what was held of it is let go, for the refusal to be what is shown.
        link.errors.set(key, answer.failure);
        this.#core.data.forgetTopic(topic);
        this.onChange(address, "errors", key);
      } else if (this.#core.data.shared(topic) === undefined) {
        link.errors.set(key, answer.failure);
        this.onChange(address, "errors", key);
      }
    });
  }

  /// A folder of the drive shown, kept as it is on the station's disk (an agent writing there, a file renamed on the
  /// machine): the station tells of each change on a stream (GET /drive/watch as events), and the folder is read again.
  /// The stream is opened as the station is reached; one that ended is opened again, the folder read then for what
  /// changed meanwhile. A station from before streaming it, or a folder gone, refuses it: then it is read only as shown.
  /// What still.fail uses of the station's machine now (GET /resources), while shown (a fiber of the topic's,
  /// topics.ts) and a page of the app is in view: the station tells it as it looks, on a stream of its own (asked as
  /// events), opened again RESOURCES_EVERY_MS after it ends. A station from before answers it once instead, and one
  /// that has none says so (its refusal): either is what is shown, not asked again on a timer.
  resourcesWatch(address: string): Effect.Effect<void, never> {
    const key = topicKey({ topic: "stationResources", station: address });
    const attend = this.#core.attention?.attend;
    const told = (link: Link, value: unknown) => {
      link.errors.delete(key);
      link.memory.set(key, value);
      this.onChange(address, "log", key);
    };
    /// Follows the station's stream; false once there is nothing to follow (a refusal, a station from before streams).
    const follow = Effect.scoped(
      Effect.gen({ self: this }, function* () {
        const link = this.#links.get(address);
        if (!link || !this.reachable(address)) return true;
        const opened = yield* Effect.result(this.requests.stream(link.addr, "/resources", null));
        if (opened._tag === "Failure") {
          const status = opened.failure.status;
          if (status !== undefined && status < 500) {
            link.errors.set(key, opened.failure);
            this.onChange(address, "errors", key);
            return false;
          }
          return true;
        }
        const reply = opened.success;
        // From before: what it is now, once.
        if (!(replyHeader(reply, "content-type") ?? "").startsWith("text/event-stream")) {
          const bytes = yield* Effect.result(readAll(reply.body));
          const value = bytes._tag === "Success" ? parseJson(bytes.success) : undefined;
          if (value !== undefined) told(link, value);
          return false;
        }
        const parser = new SseParser();
        const silent = Effect.sleep(RESOURCES_SILENT_MS).pipe(Effect.as(null));
        for (;;) {
          const next = yield* Effect.raceFirst(Effect.result(reply.body.take), silent);
          if (next === null || next._tag === "Failure" || next.success === null) return true;
          for (const [name, data] of parser.feed(next.success)) {
            const value = name === "resources" ? parseJson(data) : undefined;
            if (value !== undefined) told(link, value);
          }
        }
      }),
    );
    // (not while no page of the app is in view: a phone in a pocket asks nothing)
    const whileShown = attend
      ? Effect.andThen(Effect.suspend(() => attend.untilShown()), Effect.raceFirst(follow, Effect.as(Effect.suspend(() => attend.untilHidden()), true)))
      : follow;
    return Effect.gen(function* () {
      while (yield* whileShown) yield* Effect.sleep(RESOURCES_EVERY_MS);
    });
  }

  driveWatch(address: string, root: string, path: string): Effect.Effect<void, never> {
    const asked = `/drive/watch?root=${encode(root)}&path=${encode(path)}`;
    // (asked when it runs: `ask` asks as it is called)
    const read = Effect.suspend(() => Effect.ignore(this.ask(address, `drive/${root}/${path}`, this.#drive(address, root, path)), { log: "Unhandled", message: "drive read" }));
    return Effect.gen({ self: this }, function* () {
      let wait = WATCH_AGAIN_MS;
      let opened = 0;
      for (;;) {
        const link = this.#links.get(address);
        if (!link || !this.reachable(address)) {
          yield* this.#linkChange(address);
          continue;
        }
        const ended = yield* Effect.scoped(
          Effect.gen({ self: this }, function* () {
            const reply = yield* Effect.result(this.requests.stream(link.addr, asked, null));
            if (reply._tag === "Failure") {
              const status = reply.failure.status;
              return status !== undefined && status >= 400 && status < 500 ? ("refused" as const) : ("failed" as const);
            }
            if (!(replyHeader(reply.success, "content-type") ?? "").startsWith("text/event-stream")) return "refused" as const;
            wait = WATCH_AGAIN_MS;
            // Opened again: what changed while none was open is read now.
            if (opened++ > 0) yield* read;
            const parser = new SseParser();
            for (;;) {
              const next = yield* Effect.result(reply.success.body.take);
              if (next._tag === "Failure" || next.success === null) return "ended" as const;
              if (parser.feed(next.success).some(([name]) => name === "changed")) yield* read;
            }
          }),
        );
        if (ended === "refused") return;
        yield* Effect.raceFirst(Effect.sleep(wait), this.#linkChange(address));
        wait = Math.min(wait * 2, WATCH_AGAIN_MAX_MS);
      }
    });
  }

  /// A folder read again for a person who asked (`drive.refresh`), answering once it is.
  driveRefresh(address: string, root: string, path: string): Effect.Effect<void, CoreError> {
    return this.ask(address, `drive/${root}/${path}`, this.#drive(address, root, path));
  }

  /// Lightweight scalar usage metadata for incremental eligibility and `fleet` `remoteRuns` checks,
  /// reading cached `usageRollup` + `station.confirmed` (or SQL `json_extract`) without parsing 60-day JSON.
  /// `withSyncTimes` (default true): with when it was confirmed and last read whole. False skips that read only where a
  /// rollup was found (what `fleet`'s `hasRemoteRuns` look needs); with none, the document's own meta is read as before.
  #usageMeta(address: string, offset?: number, withSyncTimes = true): UsageDocMeta | null {
    if (offset !== undefined) {
      // (the windows' rollups say the same of what is held: one already in memory (the 30 days' on a cold open at 30)
      // is read before the 7 days' is read of the database)
      const kept = this.#core.data.of(address)?.kept;
      let rollup: unknown;
      for (const [d, days] of [[KEPT.usageRollup, 7], [KEPT.usageRollup30, 30]] as const) {
        const known = kept?.known(d, [address], usageRollupKey(offset, days));
        if (known !== null && known !== undefined && isObject(known.value)) {
          rollup = known.value;
          break;
        }
      }
      // (none yet: the one the page shows is read, which it reads too)
      if (rollup === undefined) {
        const at30 = this.#core.store.liveTopics().find((t) => t.topic === "usage" && (t.days === 7 || t.days === 30))?.days === 30;
        rollup = kept?.one(at30 ? KEPT.usageRollup30 : KEPT.usageRollup, [address], usageRollupKey(offset, at30 ? 30 : 7));
      }
      if (rollup !== undefined && isObject(rollup)) {
        const from = typeof get(rollup, "from") === "number" ? (rollup.from as number) : null;
        // (when it was confirmed and last read whole: its few bytes beside the 60 days, read as the read is decided)
        const whole = withSyncTimes ? this.#core.data.usageConfirmedWhole(address, from) : { confirmed: null, wholeAt: null, tz: null };
        return {
          from,
          detailsPreparing: get(rollup, "detailsPreparing") === true,
          historyPending: get(rollup, "historyPending") === true,
          hasHistory: get(rollup, "hasHistory") === true,
          historyUnavailable: get(rollup, "historyUnavailable") === true,
          hasRemoteRuns: get(rollup, "hasRemoteRuns") === true,
          reading: get(rollup, "reading") === true,
          ...whole,
        };
      }
    }
    return this.#core.data.stationUsageMeta(address);
  }

  usageShown(address: string, needRemoteRuns = false): void {
    const link = this.#links.get(address);
    if (!link) return;
    if (needRemoteRuns) link.usageWantRemoteRuns = true;
    const inFlight = this.#usageReading.get(address)?.link === link;
    if (!link.usageCurrent) {
      if (!inFlight && !link.usageQueued) {
        link.usageQueued = true;
        this.#enqueue(address, "usage", Priority.shown, this.#usage(address));
      }
      return;
    }
    const wantRemoteRuns = needRemoteRuns || this.#core.store.inUse({ topic: "fleet", scope: ofAddress(address) });
    if (wantRemoteRuns) {
      if (inFlight) {
        if (!link.usageInFlightRemoteRuns) {
          link.usageCurrent = false;
          link.usageWantRemoteRuns = true;
        }
        return;
      }
      if (link.usageQueued) return;
      const now = this.#core.host.nowMs();
      const offset = this.#core.host.utcOffsetMin(now);
      // (whether the remote runs are held: the rollup says it, nothing more read)
      if (link.usageDays) {
        const db = this.#core.data.of(address);
        if (db && usageIndex(db, address)?.remote) return;
      }
      const meta = link.usageDays ? null : this.#usageMeta(address, offset, false);
      if (meta === null || !meta.hasRemoteRuns) {
        link.usageCurrent = false;
        link.usageFrom = null;
        link.usageQueued = true;
        this.#enqueue(address, "usage", Priority.shown, this.#usage(address));
      }
    }
  }

  /// A topic kept after its last viewer is eventually stopped. A preparation which is still open goes with it.
  usageHidden(address: string): void {
    const link = this.#links.get(address);
    if (link?.usageBlocks) link.usageCurrent = false;
    const active = this.#usageReading.get(address);
    if (!active) return;
    this.#usageReading.delete(address);
    active.link.usageCurrent = false;
    active.link.usageFrom = null;
    if (active.fiber) this.#core.runner.interrupt(active.fiber);
  }

  /// Conditional JSON GET for `/usage` (supports `If-None-Match` -> `304`, response `ETag`, and legacy SSE streams).
  /// Events received in between only mark the earliest changed day; after the complete answer that part is read once more.
  #usageRead(
    address: string,
    topic: Topic,
    path: string,
    options: {
      daily?: (value: unknown, tag: string | null) => "ok" | "refresh" | "error";
      shape?: (answer: unknown) => { value: unknown; saveTag?: boolean } | null;
      onNotModified?: () => "matched" | "mismatch" | "error";
      ifNoneMatch?: string | null;
      tagScope?: string | null;
      ctx?: SpanContext | null;
      attempt?: number;
      /// What is read covers (from when, ms; whole), as of what was told (`#usagePending`'s `seq`): a pending event it
      /// covers is let go of once it is taken, written down.
      covers?: { from: number; whole: boolean; seq: number };
      /// A whole read's: when and in what zone it was read, written down beside it (its `usage_meta` row).
      whole?: { at: number; tz: number };
    } = {},
  ): Effect.Effect<void, CoreError> {
    const { shape, onNotModified, ifNoneMatch = null, tagScope = null, ctx = null, attempt = 0, covers, whole } = options;
    return Effect.sync(() => {
      const link = this.#links.get(address);
      if (!link) return;
      if (!this.reachable(address) || !this.#core.store.inUse(topic)) {
        link.usageCurrent = false;
        link.usageFrom = null;
        return;
      }
      const previous = this.#usageReading.get(address);
      if (previous?.link === link) return;
      if (previous?.fiber) this.#core.runner.interrupt(previous.fiber);
      const active: { link: Link; fiber: Fiber.Fiber<void, never> | null } = { link, fiber: null };
      this.#usageReading.set(address, active);
      const streams = link.streamsOpened;
      const ws = ofAddress(address);
      const readGen = this.#core.store.authGen.workspaceAuthGen(ws);
      const stillHere = () => {
        if (this.#links.get(address) !== link || this.#usageReading.get(address) !== active) return false;
        if (this.#core.store.authGen.workspaceAuthGen(ws) !== readGen) {
          link.usageCurrent = false;
          link.usageFrom = null;
          return false;
        }
        return true;
      };
      const timeout = () => new CoreError("timeout", t("core-logic.mesh.timed_out"));
      // Whether what was read was taken: written down (or confirmed by a 304).
      let taken = false;
      const read = Effect.scoped(Effect.gen({ self: this }, function* () {
        const reply = yield* Effect.timeoutOrElse(
          this.requests.stream(link.addr, path, ctx, { accept: "application/json", ifNoneMatch }),
          { duration: JSON_IDLE_MS, orElse: () => Effect.fail(timeout()) },
        );
        if (reply.status === 304) {
          if (ifNoneMatch === null || !onNotModified) {
            return yield* Effect.fail(new CoreError("bad_response", "unexpected 304 without If-None-Match"));
          }
          if (!stillHere() || !this.#core.store.inUse(topic)) return false;
          if (link.streamsOpened !== streams && (options.daily || link.usageDays)) return true;
          const status304 = onNotModified();
          if (status304 === "error") {
            return yield* Effect.fail(new CoreError("db_error", "304 confirm write failed"));
          }
          if (status304 === "mismatch") {
            // Local baseline/sync_tag changed while 304 was in-flight: do not confirm or restore old tag; refetch once.
            link.usageCurrent = false;
            link.usageFrom = null;
            return true;
          }
          link.errors.delete(topicKey(topic));
          this.#core.confirmWorkspaceAuth?.(ws, topic, readGen);
          taken = true;
          return true;
        }
        const responseTag = replyHeader(reply, "etag") ?? null;
        const take = () => Effect.timeoutOrElse(Effect.mapError(reply.body.take, asCoreError), {
          duration: JSON_IDLE_MS, orElse: () => Effect.fail(timeout()),
        });
        const told = (value: unknown): "ok" | "stop" | "invalid" => {
          if (!stillHere() || !this.#core.store.inUse(topic)) return "stop";
          if (!isObject(value)) return "invalid";
          if (link.streamsOpened !== streams && (options.daily || link.usageDays)) return "ok";
          if (options.daily) {
            const result = options.daily(value, responseTag);
            if (result === "error") return "invalid";
            if (result === "refresh") {
              link.usageCurrent = false;
              link.usageForceWhole = true;
              if (link.usageMismatch) return "invalid";
              link.usageMismatch = true;
              return "ok";
            }
            taken = true;
            link.errors.delete(topicKey(topic));
            this.#core.confirmWorkspaceAuth?.(ws, topic, readGen);
            return "ok";
          }
          if (shape) {
            if (!Array.isArray(get(value, "rows"))) {
              return "invalid";
            }
          } else if (!Array.isArray(get(value, "rows")) && get(value, "detailsPreparing") !== true) {
            return "invalid";
          }
          link.errors.delete(topicKey(topic));
          // A station still preparing its recent totals says them as unknown: what was read whole before stands until
          // it says them, so a read again after a link came back never takes a station out of the totals meanwhile.
          if (get(value, "detailsPreparing") === true) {
            const meta = this.#usageMeta(address);
            if (meta !== null && !meta.detailsPreparing) return "ok";
          }
          if (shape) {
            const shaped = shape(value);
            if (shaped === null) return "ok";
            const tag: SyncTagRecord | null = shaped.saveTag && responseTag !== null && tagScope !== null ? { etag: responseTag, scope: tagScope } : null;
            taken = this.#core.data.putUsageWithTag(address, shaped.value, true, tag, true);
          } else {
            const tag: SyncTagRecord | null = get(value, "detailsPreparing") !== true && responseTag !== null && tagScope !== null ? { etag: responseTag, scope: tagScope } : null;
            // (read whole: when and in what zone, kept in a small row beside it (`usage_meta`), which no part read moves)
            taken = this.#core.data.putUsageWithTag(address, value, true, tag, true, get(value, "detailsPreparing") !== true ? whole : undefined);
          }
          this.#core.confirmWorkspaceAuth?.(ws, topic, readGen);
          return "ok";
        };
        if (!(replyHeader(reply, "content-type") ?? "").startsWith("text/event-stream")) {
          const chunks: Uint8Array[] = [];
          for (;;) {
            const chunk = yield* take();
            if (chunk === null) break;
            chunks.push(chunk);
          }
          const value = parseJson(concat(chunks));
          if (value === undefined) return yield* Effect.fail(new CoreError("bad_response", t("station.core.invalidReply")));
          const res = told(value);
          if (res === "invalid") return yield* Effect.fail(new CoreError("bad_response", t("station.core.invalidReply")));
          return res === "ok";
        }
        const parser = new SseParser();
        for (;;) {
          const chunk = yield* take();
          if (!stillHere() || !this.#core.store.inUse(topic)) return false;
          if (chunk === null) return yield* Effect.fail(new CoreError("bad_response", t("station.core.invalidReply")));
          for (const [name, data] of parser.feed(chunk)) {
            if (name === "error") {
              const failure = parseJson(data);
              const status = get(failure, "status");
              return yield* Effect.fail(httpError(typeof status === "number" ? status : 500, get(failure, "body")));
            }
            if (name !== "usage") continue;
            const value = parseJson(data);
            if (value === undefined) return yield* Effect.fail(new CoreError("bad_response", t("station.core.invalidReply")));
            const res = told(value);
            if (res === "invalid") return yield* Effect.fail(new CoreError("bad_response", t("station.core.invalidReply")));
            if (res === "stop") return false;
            if (get(value, "detailsPreparing") !== true) return true;
          }
        }
      }));
      const settled = () => {
        if (this.#usageHttpInFlight.get(address) !== active) return;
        this.#usageHttpInFlight.delete(address);
        this.#usagePlaceBack(address);
        this.#releaseWorkloads(address);
      };
      const work = Effect.gen({ self: this }, function* () {
        const answer = yield* Effect.result(read);
        if (!stillHere()) return settled();
        if (answer._tag === "Success" && answer.success) {
          // (a pending event this read covered is read: let go of where it was written down, nothing told since, and it
          // was not refetched whole instead)
          const pending = this.#usagePending.get(address);
          if (pending !== undefined && covers !== undefined && taken && pending.seq === covers.seq && link.usageForceWhole !== true) {
            if (covers.whole) this.#usagePending.delete(address);
            else if (!pending.whole && pending.from !== null && covers.from <= pending.from) this.#usagePending.delete(address);
          }
          const hadRemoteRuns = link.usageInFlightRemoteRuns;
          link.usageInFlightRemoteRuns = false;
          this.#usageReading.delete(address);
          const needRrFollowUp =
            !hadRemoteRuns &&
            (link.usageWantRemoteRuns || this.#core.store.inUse({ topic: "fleet", scope: ofAddress(address) }));
          if (needRrFollowUp) {
            link.usageCurrent = false;
            link.usageFrom = null;
          }
          // (what is asked again is asked before the windows held behind this read are let go: they wait for it)
          if (!link.usageCurrent && this.#core.store.inUse(topic) && !link.usageQueued) {
            link.usageQueued = true;
            this.#enqueue(address, "usage", Priority.background, this.#usage(address));
          }
          settled();
          this.#pumpBlocks();
          return;
        }
        settled();
        link.usageInFlightRemoteRuns = false;
        link.usageCurrent = false;
        link.usageFrom = null;
        if (answer._tag === "Success") { this.#usageReading.delete(address); return; }
        const key = topicKey(topic), status = answer.failure.status;
        if (status !== undefined && status >= 400 && status < 500) {
          this.#usageReading.delete(address);
          this.#core.data.forgetTopic(topic);
          link.errors.set(key, answer.failure);
          this.onChange(address, "errors", key);
        } else if (this.#core.store.inUse(topic)) {
          const delay = Math.min(READ_RETRY_MS * 2 ** Math.min(attempt, 4), 30_000);
          // Remain the one active read during the delay: usage events are coalesced instead of bypassing backoff.
          yield* Effect.sleep(delay);
          if (stillHere()) {
            this.#usageReading.delete(address);
            if (this.#core.store.inUse(topic)) this.#enqueue(address, "usage", Priority.background, this.#usage(address, null, attempt + 1));
          }
        }
      }).pipe(Effect.ensuring(Effect.sync(() => {
        if (this.#usageReading.get(address) === active) this.#usageReading.delete(address);
        settled();
      })));
      this.#usageHttpInFlight.set(address, active);
      active.fiber = this.#core.runner.fork(work, link.scoped);
    });
  }

  /// What the station's agents spent over the last 60 days, days as this device's clock has them: the usage page's 30 at
  /// most and as many before, to say its totals against (views/usage.ts); and everything since it began counting by
  /// day (`history`: the page's summary, views/usage-summary.ts). Uses conditional `If-None-Match` `304` across
  /// restarts/reconnects and live SSE incremental refreshes without parsing 60-day blobs on cold open.
  #usage(address: string, ctx: SpanContext | null = null, attempt = 0): Effect.Effect<void, CoreError> {
    return Effect.suspend(() => {
      const link = this.#links.get(address);
      if (link) link.usageQueued = false;
      if (link && this.#usageReading.get(address)?.link === link) return Effect.void;
      // Before its stream first opened it is not known whether the station reads usage by day: a whole read then would
      // put the days kept here away. Its stream opening reads it (`#goesOn`).
      if (link && link.usageDays === null && link.streamsOpened === 0) {
        const db = this.#core.data.of(address);
        if (db && usageIndex(db, address)) return Effect.void;
      }
      // One of `MAX_CONCURRENT_USAGE` places, or wait a turn (read-slots.ts), what it is to read left as it is.
      if (link && !this.usageSlots.take(address, this.#front(address))) {
        link.usageQueued = true;
        return Effect.void;
      }
      const blocks = link?.usageDays && link.usageCurrent && link.usageBlocks;
      if (blocks && (this.#deferredWorkloads.has(address) || this.#workloadsQueued || this.workloadSlots.out || this.workloadSlots.waiting)) {
        this.#usagePlaceBack(address);
        this.#releaseWorkloads(address);
        return Effect.void;
      }
      const pending = this.#usagePending.get(address);
      const changed = link?.usageFrom;
      const pendingSeq = pending?.seq ?? 0;
      const DAY_MS = 86_400_000;
      const now = this.#core.host.nowMs();
      const offset = this.#core.host.utcOffsetMin(now);
      const today = dayOf(now, offset);
      const from = today.from - 59 * DAY_MS;
      // (an event that said no day, or one before the 60 days as they are now (it may have slid out of them while it
      // waited its turn), pending: whole, which a whole read taken lets go of)
      const forceWhole = link?.usageForceWhole === true || (pending !== undefined && (pending.whole || pending.from === null || pending.from < from));
      if (link) {
        link.usageCurrent = true;
        link.usageFrom = undefined;
        link.usageForceWhole = false;
      }
      const remoteFrom = Math.max(from, today.from - 8 * DAY_MS);
      const topic: Topic = { topic: "stationUsage", station: address };
      const wantRemoteRuns =
        this.#core.store.inUse({ topic: "fleet", scope: ofAddress(address) }) ||
        link?.usageWantRemoteRuns === true;
      if (link) {
        link.usageWantRemoteRuns = false;
        link.usageInFlightRemoteRuns = wantRemoteRuns;
      }
      let metaRead = false;
      let metaVal: UsageDocMeta | null = null;
      const getMeta = () => {
        if (!metaRead) {
          metaRead = true;
          metaVal = this.#usageMeta(address, offset);
        }
        return metaVal;
      };
      // P2-3: Always pass `remoteFrom` even with `remoteRuns=0` so older stations ignoring `remoteRuns=0` keep an 8-day bound.
      const rrQuery = wantRemoteRuns ? `&remoteFrom=${remoteFrom}` : `&remoteRuns=0&remoteFrom=${remoteFrom}`;

      if (link?.usageDays) {
        const db = this.#core.data.of(address);
        if (!db) { link.usageCurrent = false; return Effect.void; }
        const range = usageHistoryRange(now, offset);
        const path = `/usage?from=${from}&tz=${offset}&history=1&historyFrom=${range.from}&historyTo=${range.to}${rrQuery}&daily=index`;
        const index = usageIndex(db, address);
        const lang = currentLang();
        const valid = () => {
          const at = this.#core.host.nowMs();
          return this.#core.data.of(address) === db && lang === currentLang() && offset === this.#core.host.utcOffsetMin(at) && today.from === dayOf(at, offset).from;
        };
        const accepted = () => {
          link.usageBlocks = usageIndex(db, address)?.complete === false;
          if (!link.usageBlocks) link.usageMismatch = false;
          return "ok" as const;
        };
        if (blocks && index && index.lang === lang && index.tz === offset && index.path === path && !forceWhole) {
          const asked = missingBlocks(db, address, index);
          if (asked.length) {
            return this.#usageRead(address, topic, `/usage?tz=${offset}&daily=blocks&parts=${asked.map(blockName).join(",")}`, {
              ctx, attempt,
              daily: (v) => {
                if (!valid()) return "refresh";
                const result = takeBlocks(db, address, index, asked, v, this.#core.host.nowMs());
                if (result !== "ok") return result;
                link.usageMismatch = false;
                return accepted();
              },
            });
          }
        }
        link.usageBlocks = false;
        const tag = !forceWhole && index?.path === path && index.lang === lang ? index.etag : null;
        // What is held of the rows before the last day and of the owners is asked with, never after a mismatch.
        const asked = forceWhole || link.usageMismatch ? "" : indexAsk(index, path, lang);
        return this.#usageRead(address, topic, path + asked, {
          ctx, attempt, covers: { from, whole: true, seq: pendingSeq }, ifNoneMatch: tag,
          onNotModified: () => {
            if (!index || !valid() || index.etag !== usageIndex(db, address)?.etag) return "mismatch";
            if (!confirmIndex(db, address, index, this.#core.host.nowMs())) return "error";
            accepted();
            return "matched";
          },
          daily: (v, etag) => {
            if (!valid()) return "refresh";
            const took = takeIndex(db, address, v, path, etag, lang, offset, this.#core.host.nowMs(), from, dayOf(from, offset).day);
            return took === "refresh" ? took : took ? accepted() : "error";
          },
        });
      }

      // 1. Only the days since what is held was last confirmed (`usageDelta`): a live `usage` event's earliest changed
      // day, or, on a cold start, a stream opened afresh or a day rolled over, the day the held read was confirmed (less a
      // minute). Read conditionally on its own `sync_tag`: an idle station answers 304 (0 B), a busy one its last days.
      // A database from before what is held was confirmed under a tag (no `sync_tag`) reads it whole, as it did, rather
      // than read what is held to find out (its `json_extract` on 60 days).
      const usageTag = this.#core.data.syncTag(address, "usage");
      const resumable = typeof changed === "number" ? changed >= from : usageTag !== null;
      if (!forceWhole && resumable) {
        const delta = usageDelta(getMeta(), {
          from,
          now,
          offset,
          changed: typeof changed === "number" ? changed : null,
          pending: pending?.from ?? null,
          wantRemoteRuns,
          tag: usageTag?.scope ?? null,
        });
        if (delta !== null) {
          const range = usageHistoryRange(now, offset);
          const historyQuery = delta.history ? `&history=1&historyFrom=${range.from}&historyTo=${range.to}` : "";
          const path = `/usage?from=${delta.part.from}&tz=${offset}${historyQuery}${rrQuery}`;
          // (what is held is known by its revision and tag, never read here: a cold open's part reads parse no 60 days
          // before their answers come)
          const beforeRev = this.#core.data.usageDocRev(address);
          const beforeTag = this.#core.data.syncTag(address, "usage");
          const beforeTagKey = beforeTag ? `${beforeTag.etag}\0${beforeTag.scope}` : "";
          const deltaTag = beforeTag !== null && beforeTag.scope === path ? beforeTag : null;
          const refetchWhole = () => {
            if (link) {
              link.usageCurrent = false;
              link.usageFrom = null;
              link.usageForceWhole = true;
            }
          };
          const put = (answer: unknown) => {
            const curTag = this.#core.data.syncTag(address, "usage");
            const curTagKey = curTag ? `${curTag.etag}\0${curTag.scope}` : "";
            const held = this.#core.data.shared(topic);
            const sameBaseline = this.#core.data.usageDocRev(address) === beforeRev && curTagKey === beforeTagKey;
            const base = sameBaseline && delta.rolled && isObject(held) ? trimHeldUsage(held as Record<string, unknown>, from, offset) : held;
            // (its history came and says of each day before the part what what is held says, where it was asked)
            const historyHolds = !delta.history || usageSameHistoryPrefix(held, answer, dayOf(from, offset).day, delta.part.day);
            // (and prices the days held before the part as what is held does: a price changed since changes their costs)
            const pricesHold = usageSamePricesPrefix(held, answer, delta.part.day);
            const sameFrom = get(answer, "from") === undefined || get(answer, "from") === delta.part.from;
            if (sameBaseline && historyHolds && pricesHold && sameFrom && holdsWhole(base, from) && sameDetailCoverage(base, answer) && sameOwnersCoverage(base, answer, delta.part.day)) {
              return { value: withPart(base, answer, delta.part.day, delta.part.from, remoteFrom, remoteFrom), saveTag: true };
            }
            // Baseline changed in-flight or coverage mismatch: read the 60 days whole instead of stitching.
            refetchWhole();
            return null;
          };
          return this.#usageRead(address, topic, path, {
            covers: { from: delta.part.from, whole: false, seq: pendingSeq },
            shape: put,
            onNotModified: () => {
              if (deltaTag === null) return "mismatch";
              const res = this.#core.data.touchStationConfirmedIfTagMatches(address, "usage", this.#core.host.nowMs(), deltaTag.etag, deltaTag.scope);
              if (res === "mismatch") refetchWhole();
              return res;
            },
            ifNoneMatch: deltaTag?.etag ?? null,
            tagScope: path,
            ctx,
            attempt,
          });
        }
      }

      // 2. Full 60-day read with conditional `If-None-Match` (`sync_tag`) -> 304 for idle stations (0 B, atomic CAS).
      // P2-5: Check small `sync_tag` PK lookup before touching `station.json` via `json_extract` so upgraded DBs do 0 json_extract.
      const range = usageHistoryRange(now, offset);
      const path = `/usage?from=${from}&tz=${offset}&history=1&historyFrom=${range.from}&historyTo=${range.to}${rrQuery}&allowPartial=1`;
      const heldTag = !forceWhole ? this.#core.data.syncTag(address, "usage") : null;
      const useTag =
        heldTag !== null && heldTag.scope === path && (() => { const m = getMeta(); return usageMetaComplete(m) && m!.from === from; })()
          ? heldTag
          : null;
      return this.#usageRead(address, topic, path, {
        covers: { from, whole: true, seq: pendingSeq },
        whole: { at: now, tz: offset },
        onNotModified: () => {
          if (useTag === null) return "mismatch";
          return this.#core.data.touchStationConfirmedIfTagMatches(address, "usage", this.#core.host.nowMs(), useTag.etag, useTag.scope);
        },
        ifNoneMatch: useTag?.etag ?? null,
        tagScope: path,
        ctx,
        attempt,
      });
    }).pipe(Effect.ensuring(Effect.sync(() => {
      this.#usagePlaceBack(address);
      this.#releaseWorkloads(address);
    })));
  }

  /// A station's history onto the device: first, in the background, the entries of its latest threads and those with
  /// something unread (PRIORITY_THREADS; the latest first, a page each in turn), then the detail (turns, threads, jobs)
  /// of the sessions at work last where it is not held or its turns changed; the rest of both after, only while the lane
  /// is idle. No transcript: one is read as it is shown (`#transcriptSpared`). A batch a run (POST /batch: some 40 reads
  /// in one request, compressed as one), the task asking itself again while there is more, so what is more urgent goes between: a read
  /// a request, a new device made some 500 of them of one station, each compressed on its own. Each read is asked once
  /// a sweep: one that brought nothing new waits for the next. A station from before batches is read a request a read.
  #historyStart(address: string): void {
    const link = this.#links.get(address);
    if (!link) return;
    const sweep = ++link.historySweep;
    this.#enqueue(address, `history/prepare/${sweep}`, Priority.background, Effect.gen({ self: this }, function* () {
      const cursor = this.#historyReads(address, false);
      let result = cursor.next();
      while (!result.done) {
        if (result.value === "busy") {
          // A busy first layer must not spin or strand the sweep. Retry in idle work.
          break;
        }
        yield* this.#core.store.turn();
        if (this.#links.get(address) !== link || link.historySweep !== sweep) return;
        result = cursor.next();
      }
      if (this.#links.get(address) !== link || link.historySweep !== sweep) return;
      link.historyAsked.clear();
      link.history = result.done ? result.value : new HistoryQueue();
      link.historyDetails = new HistoryQueue();
      link.idleHistory = new HistoryQueue();
      link.holeProbes = new HoleProbes();
      link.restCursor = null;
      link.idleHistoryOwed = true;
      this.#enqueue(address, "history", Priority.background, this.#history(address, sweep, 0));
    }));
  }

  /// What is caught up on is all asked (the first of a sweep, `#historyReads`): over, whatever is still behind (`#lull`),
  /// and the rest of the sweep asked once the lane is idle. Not before: a first batch waiting to be asked again after a
  /// failure leaves the lane empty a while, and the rest would take that for being caught up.
  /// The rest goes only while its workspace is in view (`#workspaceInView`): out of it, it waits as it is (`#idleOn` takes
  /// it up as it is switched to).
  #historyRest(address: string, sweep: number): void {
    const link = this.#links.get(address);
    if (!link || link.historySweep !== sweep) return;
    link.historyFirstDone = sweep;
    this.#lull(address);
    if (this.#workspaceInView(ofAddress(address))) this.#idleOn(address, link);
  }

  /// The rest of a station's sweep asked while the lane is idle, its first all asked: where it was left, or, where it was
  /// never looked for (its workspace out of view as the sweep was prepared: `idleHistoryOwed`), looked for first, at the
  /// same idle. A newer sweep meanwhile makes this one's nothing.
  #idleOn(address: string, link: Link): void {
    const sweep = link.historySweep;
    if (link.historyFirstDone !== sweep || !this.#workspaceInView(ofAddress(address))) return;
    if (link.idleHistory.length > 0) {
      this.#enqueue(address, "history-idle", Priority.idle, this.#history(address, sweep, 0, true));
      return;
    }
    if (!link.idleHistoryOwed && !link.holeProbes.length) return;
    this.#enqueue(address, `history/rest/${sweep}`, Priority.idle, Effect.gen({ self: this }, function* () {
      const current = () => this.#links.get(address) === link && link.historySweep === sweep && this.#workspaceInView(ofAddress(address));
      while (current() && !link.idleHistory.length) {
        if (link.holeProbes.length) {
          const read = this.#probe(address, link.holeProbes);
          if (read === undefined) return; // SQL failed. Keep the probe for the next wake.
          if (read) link.idleHistory.push(read);
        } else if (link.idleHistoryOwed) {
          const cursor = link.restCursor ??= this.#historyReads(address, true);
          let result;
          try {
            result = cursor.next();
          } catch (error) {
            // A throw closes a generator. Keep the sweep owed and never reuse a closed cursor.
            link.restCursor = null;
            throw error;
          }
          if (!result.done && result.value === "busy") return;
          if (result.done) {
            link.restCursor = null;
            link.idleHistoryOwed = false;
            link.idleHistory = result.value;
            break;
          }
        } else return;
        const cut = yield* Effect.raceFirst(Effect.as(this.#core.scheduler.preempted(address), true), Effect.as(this.#core.store.turn(), false));
        if (cut) break;
      }
      if (current()) this.#idleOn(address, link);
    }));
  }

  /// Done once `link`'s workspace goes out of view (`#idleFollowsFocus`).
  #leftView(link: Link): Effect.Effect<void> {
    return Effect.suspend(() => Deferred.await((link.idleLeft ??= Deferred.makeUnsafe<void>())));
  }

  /// A batch of a station's history of sweep `sweep` (`idle`: of the rest, `#historyReads`), asking itself again while
  /// there is more; one of a sweep after it does nothing. One of the rest runs only once the lane has nothing else
  /// (scheduler.ts Priority.idle), smaller (HISTORY_IDLE_BATCH), and anything asked meanwhile (a page shown, a message
  /// sent) stops it at once: what came stays, what did not is put back, asked when the lane is idle again.
  #history(address: string, sweep: number, attempt: number, idle = false): Effect.Effect<void, CoreError> {
    const task = idle ? "history-idle" : "history";
    const priority = idle ? Priority.idle : Priority.background;
    return this.#asked((asked) => Effect.gen({ self: this }, function* () {
      const link = this.#links.get(address);
      if (!link || !this.reachable(address) || link.historySweep !== sweep) return;
      const each = link.batchRefused !== null && this.#core.host.nowMs() - link.batchRefused < CHANGES_RETRY_MS;
      // (of the rest, its workspace out of view: left as it is till it is in view again, `#idleOn`)
      const inView = () => this.#workspaceInView(ofAddress(address));
      if (idle && !inView()) return;
      // A pre-batch station reads session details one priority below thread continuations.
      const details = !idle && (each || link.historyDetails.length) ? link.historyDetails : null;
      const queue = idle ? link.idleHistory : !link.history.length && details ? details : link.history;
      const more = () => queue.length > 0 || !!details?.length;
      const batch: HistoryRead[] = [];
      const most = each ? 1 : idle ? HISTORY_IDLE_BATCH : HISTORY_BATCH;
      let checked = 0;
      while (queue.length > 0 && batch.length < most && checked++ < HISTORY_BATCH) {
        const next = queue.take();
        if (link.historyAsked.has(next.path)) continue;
        if (details && queue !== details && next.detail) {
          details.push(next);
          continue;
        }
        link.historyAsked.add(next.path);
        batch.push(next);
      }
      if (batch.length === 0) {
        if (idle) this.#idleOn(address, link);
        else if (more()) this.#enqueue(address, task, priority, this.#history(address, sweep, 0));
        else this.#historyRest(address, sweep);
        return;
      }
      // Each answer put in as it comes (a station that streams them), a slice at a time: what came before a cut stays,
      // and only what did not come is asked again.
      let applied = 0;
      let sliceAt = this.#core.host.monotonicMs();
      let sliced = 0;
      const left = new CoreError("gone", "");
      const ws = ofAddress(address);
      const batchReadGen = this.#core.store.authGen.workspaceAuthGen(ws);
      const current = () => this.#links.get(address) === link && link.historySweep === sweep;
      const window = { used: false };
      const onItem = (i: number, item: { status: number; body: unknown }) => Effect.gen({ self: this }, function* () {
        // A link may have been let go while another task ran between answers.
        if (this.#links.get(address) !== link || this.#core.store.authGen.workspaceAuthGen(ws) !== batchReadGen) {
          return yield* Effect.fail(left);
        }
        const read = batch[i]!;
        const after = read.apply(item, batchReadGen, window);
        applied = i + 1;
        if (after !== null && current() && !link.historyAsked.has(after.path)) queue.push(after);
        sliced++;
        // A stream may have said something newer while the batch was away or between answers. Put it back before a
        // view can see this answer; later answers may overlap it too.
        this.#retell(address, asked);
        if (i + 1 < batch.length && (i === 1 || this.#core.store.firstValuesPending() || sliced >= HISTORY_SLICE_ITEMS || this.#core.host.monotonicMs() - sliceAt >= HISTORY_SLICE_MS)) {
          yield* this.#core.store.turn();
          sliceAt = this.#core.host.monotonicMs();
          sliced = 0;
        }
      });
      // A pre-batch station uses the same queues, pagination, fences and preemption as a batch of one.
      const read = each
        ? Effect.matchEffect(this.requests.call(link.addr, "GET", batch[0]!.path, null, { quiet: true, noHedge: true }), {
            onSuccess: (body) => onItem(0, { status: 200, body }),
            onFailure: (e) => e.status === undefined || e.status >= 500 ? Effect.fail(e) : onItem(0, { status: e.status, body: null }),
          })
        : this.requests.batch(link.addr, batch.map((r) => r.path), null, onItem);
      // (of the rest: given up as soon as anything else is asked of the lane, or its workspace goes out of view; `null`,
      // it gave way)
      const answered = idle
        ? yield* Effect.raceFirst(Effect.map(Effect.result(read), (r) => r as typeof r | null), Effect.as(Effect.raceFirst(this.#core.scheduler.preempted(address), this.#leftView(link)), null))
        : yield* Effect.result(read);
      if (this.#links.get(address) !== link) return;
      // What came of it is put back over what the stream told meanwhile, however it ended.
      if (applied > 0) this.#retell(address, asked);
      if (link.historySweep !== sweep) return;
      const putBack = () => {
        const rest = batch.slice(applied);
        for (const r of rest) link.historyAsked.delete(r.path);
        queue.putBack(rest);
      };
      if (answered === null) {
        putBack();
        if (inView()) this.#enqueue(address, task, priority, this.#history(address, sweep, attempt, idle));
        return;
      }
      if (answered._tag === "Failure") {
        const e = answered.failure;
        const retried = (e.status === undefined || e.status >= 500) && attempt < READ_RETRIES;
        // (of the rest, a batch its station will not answer is let go of with this sweep: put back, it would be asked
        // again as its workspace is switched to, each time)
        if (!each && e.status === 404 && noRoute(e)) {
          putBack();
          link.batchRefused = this.#core.host.nowMs();
          this.#enqueue(address, task, priority, this.#history(address, sweep, 0, idle));
          return;
        }
        if (!idle || retried) putBack();
        // Not answered (its link went, say): asked again a little later, a few times.
        if (retried) {
          const again = Effect.sleep(READ_RETRY_MS * 2 ** attempt).pipe(Effect.andThen(Effect.sync(() => void this.#enqueue(address, task, priority, this.#history(address, sweep, attempt + 1, idle))))); // timer: a retry after a failure, with a backoff
          this.#core.runner.fork(again, link.scoped);
        } else if (!idle) this.#historyRest(address, sweep);
        return;
      }
      if (applied < batch.length) this.#retell(address, asked);
      // More to bring: asked again, behind what is more urgent (of the rest, while in view); the first all asked, the rest.
      if (more()) {
        if (!idle || inView()) this.#enqueue(address, task, priority, this.#history(address, sweep, 0, idle));
      }
      else if (!idle) this.#historyRest(address, sweep);
      // (a long thread's holes left by a page that came: looked through as the rest is, a window a turn)
      else if (inView()) this.#idleOn(address, link);
    }));
  }

  /// The cursor holds the current key while the idle lane gives way. Every SQL page yields,
  /// including a page with no listed rows. A new sweep drops the cursor.
  *#historyReads(address: string, rest: boolean): Generator<void | "busy", HistoryQueue<HistoryRead>> {
    const data = this.#core.data;
    const reads = new HistoryQueue<HistoryRead>();
    const probes = new HoleProbes();
    const first = data.priorityThreads(address, PRIORITY_THREADS);
    const seen = new Set(first);
    const sessions = data.sessionKeys(address, PRIORITY_SESSIONS);
    const sessionsSeen = new Set(sessions);
    const addSessions = (keys: string[]) => {
      if (!keys.length) return;
      for (const [key, again] of data.sessionsToRead(address, keys)) {
        if (!again) continue;
        const topic = { topic: "session", station: address, key };
        reads.push({ path: sessionPath(key), detail: true, apply: (a, readGen) => (this.#took(address, topic, a, readGen), null) });
      }
    };
    for (let at = 0; at < first.length; at += HISTORY_REST_THREAD_PAGE) {
      yield* this.#threadSlice(address, first.slice(at, at + HISTORY_REST_THREAD_PAGE), reads, probes);
    }
    if (!rest) {
      let before = Number.MAX_SAFE_INTEGER;
      for (;;) {
        const page = data.unreadPage(address, before, HISTORY_REST_THREAD_PAGE);
        yield* this.#threadSlice(address, page.filter((id) => !seen.has(id)), reads, probes);
        if (page.length < HISTORY_REST_THREAD_PAGE) break;
        before = page[page.length - 1]!;
      }
    }
    for (let at = 0; at < sessions.length; at += HISTORY_SESSION_GROUP) {
      addSessions(sessions.slice(at, at + HISTORY_SESSION_GROUP));
      yield;
    }
    if (rest) {
      for (let before: number | null = null; ;) {
        const page = data.threadPage(address, before, HISTORY_REST_THREAD_PAGE);
        yield* this.#threadSlice(address, page.flatMap(([id, listed]) => listed === 1 && !seen.has(id) ? [id] : []), reads, probes);
        if (page.length < HISTORY_REST_THREAD_PAGE) break;
        before = page[page.length - 1]![0];
      }
      for (let after: string | null = null; ;) {
        const page = data.sessionPage(address, after, HISTORY_SESSION_GROUP);
        addSessions(page.flatMap(([key, listed]) => listed === 1 && !sessionsSeen.has(key) ? [key] : []));
        yield;
        if (page.length < HISTORY_SESSION_GROUP) break;
        after = page[page.length - 1]![0];
      }
    }
    while (probes.length) {
      const read = this.#probe(address, probes);
      if (read === undefined) {
        // Preserve the probe itself. Do not end this generator as if the log were complete.
        yield "busy";
        continue;
      }
      if (read) reads.push(read);
      yield;
    }
    return reads;
  }

  *#threadSlice(address: string, ids: number[], reads: HistoryQueue<HistoryRead>, probes: HoleProbes): Generator<void> {
    const data = this.#core.data;
    let start = this.#core.host.monotonicMs();
    const sums = ids.length ? data.entriesFillBatch(address, ids) : [];
    for (const sum of sums) {
      if (sum.count >= 0) data.primeLogSpan("entry", address, String(sum.id), sum.count > 0 ? { min: sum.min, max: sum.max, count: sum.count } : null);
    }
    let yielded = false;
    const window = { used: false };
    for (const sum of sums) {
      const read = yielded ? this.#entriesNext(address, sum.id, window, probes)
        : sum.count < 0 ? this.#longRead(address, sum, probes, window) : this.#channelRead(entriesOf(address, sum.id), sum.last);
      if (read) reads.push(read);
      if (this.#core.store.firstValuesPending() || this.#core.host.monotonicMs() - start >= HISTORY_SLICE_MS) {
        yield;
        yielded = true;
        start = this.#core.host.monotonicMs();
      }
    }
    yield;
  }

  #probe(address: string, probes: HoleProbes): HistoryRead | null | undefined {
    const id = probes.take();
    try {
      return this.#entriesNext(address, id, { used: false, retrying: true }, probes);
    } catch {
      probes.push(id);
      return undefined;
    }
  }

  #longRead(address: string, sum: { id: number; last: number; max: number }, probes: HoleProbes, window: { used: boolean; retrying?: boolean }): HistoryRead | null {
    const { id } = sum;
    const data = this.#core.data;
    if (sum.last > sum.max) return this.#historyReadAs(address, id, { after: sum.max });
    const hot = data.logSpanKept("entry", address, String(id));
    if (hot && hot.count === hot.max - hot.min + 1) return this.#channelRead(entriesOf(address, id), sum.last);
    if (!window.used) {
      window.used = true;
      let step;
      try {
        step = data.logUnbrokenLowStep("entry", address, String(id));
      } catch (error) {
        if (window.retrying) throw error;
        probes.push(id);
        return null;
      }
      if (step.done) {
        const to = step.low - 1;
        if (to < 1) return null;
        const below = data.numbersBelow(address, id, to, 1)[0] ?? 0;
        return this.#historyReadAs(address, id, { from: Math.max(1, below + 1, to - PAGE + 1), to });
      }
    }
    probes.push(id);
    return null;
  }

  /// `read` of a thread's entries as a read of its station's history, the read after it while items come.
  #historyReadAs(address: string, id: number, read: fill.Read): HistoryRead {
    const asked = this.channels.batchedAs(entriesOf(address, id), read);
    return {
      path: asked.path,
      apply: (a, _gen, window) => {
        asked.took(a.status >= 200 && a.status < 300 ? { _tag: "Success", success: a.body } : { _tag: "Failure", failure: httpError(a.status, a.body) });
        return asked.progressed ? this.#entriesNext(address, id, window) : null;
      },
    };
  }

  /// A thread's next read after a page of it came (`channels.ts` `next`): of its kept span where it is small, else of
  /// its summary (`entriesFillBatch`), a long one's holes a window at a time, those not looked through now left to the
  /// rest (`holeProbes`).
  #entriesNext(address: string, id: number, window: { used: boolean; retrying?: boolean }, probes = this.#links.get(address)?.holeProbes): HistoryRead | null {
    if (!probes) return null;
    const data = this.#core.data;
    const kept = data.logSpanKept("entry", address, String(id));
    if (kept === null || (kept !== undefined && (kept.max <= COUNTED_MOST && kept.min >= 0 || kept.count === kept.max - kept.min + 1))) return this.#channelRead(entriesOf(address, id));
    const [sum] = data.entriesFillBatch(address, [id]);
    if (sum === undefined) return null;
    if (sum.count >= 0) {
      data.primeLogSpan("entry", address, String(id), sum.count > 0 ? { min: sum.min, max: sum.max, count: sum.count } : null);
      return this.#channelRead(entriesOf(address, id), sum.last);
    }
    return this.#longRead(address, sum, probes, window);
  }

  /// A channel's next read (channels/channels.ts `next`) as a read of its station's history, the read after it while
  /// items come.
  #channelRead(channel: Channel, headHint?: number): HistoryRead | null {
    const read = this.channels.batched(channel, headHint);
    if (read === null) return null;
    const apply = (a: { status: number; body: unknown }, _gen: number, window: { used: boolean }) => {
      read.took(a.status >= 200 && a.status < 300 ? { _tag: "Success", success: a.body } : { _tag: "Failure", failure: httpError(a.status, a.body) });
      if (!read.progressed) return null;
      return channel.kind === ENTRIES ? this.#entriesNext(channel.station, Number(channel.id), window) : this.#channelRead(channel);
    };
    return { path: read.path, apply };
  }

  /// A read of a channel made in the background answered. A thread's: one that is gone goes with what is held of it; one
  /// not to be read (no longer this viewer's) says so while nothing of it is held.
  #channelAnswered(channel: Channel, error: CoreError | null, nothing: boolean, answer?: unknown): void {
    const link = this.#links.get(channel.station);
    if (!link) return;
    // A transcript read: what the station has of it is known (a history with nothing in it is not still loading). One
    // that failed is said, and asked again while it is shown: nothing else would ask (a stream that follows the sessions
    // at work tells nothing of one at rest, and it stays open).
    if (channel.kind === TRANSCRIPT) {
      if (error === null) this.#transcriptKnown(link, channel.id, u64(get(answer, "end")));
      else this.#transcriptFailed(link, channel.id, error);
      return;
    }
    if (channel.kind !== ENTRIES) return;
    const id = Number(channel.id);
    const topic = topicKey({ topic: "thread", station: channel.station, thread: id });
    // Not brought now (it is read again later, as the sync goes): not waited on while catching up.
    if (error !== null) this.#caughtUp(channel.station, id, true);
    if (error === null) {
      if (link.errors.delete(topic)) this.onChange(channel.station, "errors", topic);
    } else if (error.status === 404) this.#threadGone(channel.station, id);
    else if (error.status !== undefined && error.status >= 400 && error.status < 500 && nothing) {
      link.errors.set(topic, error);
      this.onChange(channel.station, "errors", topic);
    }
  }

  /// A read of a held topic answered in a batch, as #read takes its answer (a 4xx while nothing is held is its error).
  #took(address: string, topic: Topic, a: { status: number; body: unknown }, readGen: number): void {
    const link = this.#links.get(address);
    if (!link) return;
    const ws = ofAddress(address);
    if (this.#core.store.authGen.workspaceAuthGen(ws) !== readGen) return;
    const key = topicKey(topic);
    if (a.status >= 200 && a.status < 300) {
      link.errors.delete(key);
      this.#core.data.set(topic, a.body);
      this.#core.confirmWorkspaceAuth?.(ws, topic, readGen);
    } else if (a.status >= 400 && a.status < 500 && this.#core.data.shared(topic) === undefined) {
      link.errors.set(key, httpError(a.status, a.body));
      this.onChange(address, "errors", key);
    }
  }

  #session(address: string, key: string, noHedge = false): Effect.Effect<void, CoreError> {
    return this.#read(address, { topic: "session", station: address, key }, sessionPath(key), undefined, null, 0, undefined, noHedge);
  }

  /// A session's transcript entries `from` to `to` whole, in place of what is held of them in brief (`history.detail`):
  /// never pushed, read when a history's step is opened. A person waits on it (Priority.asked: never behind what is
  /// kept current), and it is tried while the station seems away too: what went wrong is theirs to see.
  detail(address: string, key: string, from: number, to: number): Effect.Effect<void, CoreError> {
    const work = Effect.suspend(() => (this.#links.has(address) ? Effect.asVoid(this.channels.read(transcriptOf(address, key), { from, to, whole: true }, { quiet: true, wake: true })) : Effect.void));
    return Deferred.await(this.#enqueue(address, `detail/${key}/${from}-${to}`, Priority.asked, work));
  }

  /// A chat its stations say is on `address` now (views/moved.ts: the station it left said it went here, this one's row
  /// says it came, or it came back), its thread here `thread`: what was kept of it here as not there (a read answered
  /// 404 while it was elsewhere: #threadGone, #onSessionRemoved, a history's failed read) is let go of, and what a page
  /// holds of it is asked again now, as it would be on its first showing.
  chatHere(address: string, session: string, thread: number | null): void {
    const link = this.#links.get(address);
    if (!link) return;
    const live = new Set(this.#core.store.liveTopics().map((t) => topicKey(t)));
    if (thread !== null) {
      const topic: Topic = { topic: "thread", station: address, thread };
      const key = topicKey(topic);
      if (link.errors.delete(key)) this.onChange(address, "errors", key);
      if (live.has(key)) {
        this.channels.bring(entriesOf(address, thread), Priority.shown, "latest");
        // (its summary, where the 404 took it: #threadGone)
        if (this.#core.data.thread(address, thread) === undefined) this.summaryOf(address, thread);
      }
    }
    const of: Topic = { topic: "session", station: address, key: session };
    if (link.errors.delete(topicKey(of))) {
      this.onChange(address, "errors", topicKey(of));
      if (live.has(topicKey(of))) this.#enqueue(address, `session/${session}`, Priority.shown, this.#session(address, session));
    }
    const history = link.lives.get(session);
    if (history?.failed !== undefined) {
      this.#transcriptMisses.delete(`${address}\u0001${session}`);
      if (live.has(topicKey({ topic: "live", station: address, key: session }))) this.channels.bring(transcriptOf(address, session), Priority.shown, "latest");
    }
  }

  /// A thread gone from its station: its row and its entries go, and its topic says so.
  /// Invalidates cached or in-flight `chatPeek` entries matching affected `sessions` or `threads` (on delete,
  /// archive/restore, hidden, or move) without reading SQLite for unpeeked sessions, and refreshes any open card.
  #dropChatPeek(address: string, match: { sessions?: readonly string[]; threads?: readonly number[] }, purgePersisted = false): void {
    const link = this.#links.get(address);
    if (!link) return;
    const targets = new Set<string>();
    for (const s of match.sessions ?? []) {
      if (s) targets.add(s);
    }
    const threadSet = new Set<number>(match.threads ?? []);
    for (const tid of threadSet) {
      targets.add(String(tid));
      targets.add(`t:${tid}`);
    }
    // Also match bounded (<= 30) already-loaded in-memory `chatPeek` entries whose cached row belongs to an affected
    // thread or session (pure in-memory scan: never calls `memory.has()` / SQLite keeper read).
    for (const mk of [...link.memory.keys()]) {
      if (!mk.startsWith(CHAT_PEEK_KEY)) continue;
      const key = mk.slice(CHAT_PEEK_KEY.length);
      if (targets.has(key)) continue;
      const v = link.memory.get(mk);
      if (!isObject(v) || !isObject(v.row)) continue;
      const rThread = u64(get(v.row, "thread"));
      const rSession = str(get(v.row, "session"));
      const rId = str(get(v.row, "id"));
      if ((rThread !== null && threadSet.has(rThread)) || (rSession !== null && targets.has(rSession)) || (rId !== null && targets.has(rId))) {
        targets.add(key);
      }
    }
    for (const k of targets) {
      const kept = chatPeekKey(k);
      const pk = join([address, k]);
      const topicObj: Topic = { topic: "chatPeek", station: address, session: k };
      const topic = topicKey(topicObj);
      const hadMem = link.memory.hasLoaded(kept);
      const hadErr = link.errors.delete(topic);
      const hasPending = this.#chatPeekVersion.has(pk);
      const inUse = this.#core.store.inUse(topicObj);
      if (hadMem) {
        link.memory.delete(kept);
      } else if (purgePersisted) {
        link.memory.clearKey(kept);
      }
      if (hadMem || hadErr || hasPending || inUse) {
        this.onChange(address, "log", topic);
        if (inUse) {
          this.chatPeekShown(address, k);
        } else if (hasPending) {
          this.#chatPeekVersion.set(pk, -1);
        }
      }
    }
  }

  #threadGone(address: string, id: number): void {
    this.#caughtUp(address, id, true);
    this.#dropChatPeek(address, { threads: [id] }, true);
    this.#links.get(address)?.changedThreads.delete(id);
    this.#links.get(address)?.dirty.delete(id);
    this.#core.data.dropThread(address, id);
    this.#remake(address, { threads: [id] });
    const link = this.#links.get(address);
    if (link) {
      const key = topicKey({ topic: "thread", station: address, thread: id });
      link.errors.set(key, new CoreError("http_404", t("station.core.noChat"), 404));
      this.onChange(address, "errors", key);
    }
  }

  // ── events ──

  /// `again`: told again as its stream resumed (link.ts), not as it happened.
  onEvent(address: string, name: string, raw: string, again = false, streamReadGen?: number): void {
    const apply = () => this.#onEvent(address, name, raw, again, streamReadGen);
    const db = this.#core.data.of(address);
    timed(`event.${name}`, () => db ? db.fromStation(address, apply) : apply());
  }

  #onEvent(address: string, name: string, raw: string, again: boolean, streamReadGen?: number): void {
    const data = parseJson(raw);
    if (data === undefined) return;
    const core = this.#core;
    const curGen = core.store.authGen.workspaceAuthGen(ofAddress(address));
    if (streamReadGen !== undefined && curGen !== streamReadGen) return;
    const effectiveReadGen = streamReadGen ?? curGen;
    if (SEARCHED.has(name)) this.#searchStale(address);
    const paceForce = name === "overview-patch" && overviewPatchTouches(data, "profiles");
    const paceBackground = name === "overview" || name === "usage";
    if ((paceForce || paceBackground) && core.store.inUse({ topic: "profilePace", station: address })) {
      this.paceShown(address, paceForce);
    }
    // An archive and restore can be coalesced: there may be no second removal in the shared-row stream.
    if (name === "session" || name === "session-removed") {
      const session = str(get(data, "key"));
      if (session !== null) {
        const couldRemove = name === "session-removed" || get(data, "archivedAt") != null;
        if (couldRemove) core.views.local.activateRestoreGuards(address, { session });
        this.checkRestores(address, { session, waitingOnly: !couldRemove });
      }
    } else if (name === "chat-changed" || name === "thread-removed") {
      const thread = u64(get(data, name === "chat-changed" ? "thread" : "id"));
      if (thread !== null) {
        core.views.local.activateRestoreGuards(address, { thread });
        this.checkRestores(address, { thread });
      }
    } else if (name === "chat-shared" || name === "chat-shared-removed") {
      const row = str(get(data, "id"));
      if (row !== null) {
        if (name === "chat-shared-removed") core.views.local.activateRestoreGuards(address, { row });
        this.checkRestores(address, { row, waitingOnly: name === "chat-shared" });
      }
    } else if (name === "chat-moved") {
      const session = str(get(data, "session"));
      const thread = u64(get(data, "thread"));
      this.#dropChatPeek(address, { sessions: session ? [session] : [], threads: thread !== null ? [thread] : [] });
    }
    if (RETOLD.has(name)) {
      this.#retold.told(address, name, data, effectiveReadGen);
      // The station sends replay-end before recomputing the overview for this device (events.ts).
      // Neither a replay nor reapplying an event over an HTTP response establishes current progress.
      this.#held(address, name, data, true, effectiveReadGen, !again);
      // A session at work: what a message sent to it waited for (send-trace.ts), as its live events said it before the
      // stream told those of the sessions shown alone (`spare`).
      if (!again && name === "session" && (get(data, "running") === true || get(data, "process") === "running")) {
        const key = str(get(data, "key"));
        if (key !== null) core.sendTrace.onLive(address, key);
      }
      return;
    }
    switch (name) {
      case "thread": {
        const id = u64(get(data, "id"));
        if (id === null) return;
        const entries = (get(data, "entries") as unknown[] | undefined) ?? [];
        const items = ENTRIES.items(data, { latest: true });
        const newest = Math.max(-1, ...items.map(([n]) => n));
        // Its summary as held before what was said goes into its channel (which takes its `last` on to it).
        const was = this.#core.data.of(address)?.thread(address, id);
        const before = isObject(was) ? { ...was } : undefined;
        // A summary can get ahead of its entries. Only suppress arrivals for real
        // replacements, using the comparison already made by the log writer. A channel
        // let go for room still announces what was said even though it writes nothing.
        let replaced: Set<number> | undefined;
        this.channels.told(entriesOf(address, id), items, null, n => (replaced ??= new Set()).add(n));
        const fresh = replaced ? entries.filter(e => !replaced?.has(u64(get(e, "n")) ?? 0)) : entries;
        if (!again && fresh.length > 0) {
          this.onTold(address, id, fresh);
          if (fresh.some((e) => {
            const authorKind = str(get(e, "authorKind"));
            const role = str(get(e, "role"));
            const from = str(get(e, "from"));
            const kind = str(get(e, "kind"));
            return authorKind === "agent" || role === "assistant" || from === "agent" || kind === "assistant";
          })) {
            this.#core.sendTrace.onThreadReply(address, id);
          }
        }
        // Its rows, as what was said makes them (told again on top of a read asked before it, as the station's own were).
        if (fresh.length > 0) {
          const said = fresh.length === entries.length ? data : { id, entries: fresh };
          this.#retold.told(address, "said", said, effectiveReadGen);
          this.#held(address, "said", said, true, effectiveReadGen);
        }
        if (before && replaced) {
          const files = revisions.tail(before, items);
          if (files && files !== "merged" && replaced.has(files.last)) {
            const update = { id, ...files };
            this.#retold.told(address, "thread-files", update, effectiveReadGen);
            this.#held(address, "thread-files", update, true, effectiveReadGen);
          }
        }
        // Its summary for the viewer, brought on by what was said (thread-after.ts): the station leaves it to the device.
        // Where it cannot be made here, read.
        const link = this.#links.get(address);
        const me = this.#me(address);
        const next = me === null ? null : threadAfter(before, entries, me);
        if (next !== null && link) {
          // (`before` a copy of what is held: the summary told again unchanged is not written again)
          if (next !== before) this.putThread(address, next);
          link.viewed.set(id, Math.max(link.viewed.get(id) ?? 0, u64(get(next, "last")) ?? 0));
          if (!link.changedThreads.has(id)) link.dirty.delete(id);
          return;
        }
        const viewed = link?.viewed.get(id);
        if (viewed === undefined || viewed < newest) this.#markDirty(address, id);
        return;
      }
      case "letters": {
        // A thread's letters kept in their own log (channel-kinds.ts LETTERS): into it, as entries into theirs; how many
        // it has, its summary.
        const id = u64(get(data, "id"));
        if (id === null) return;
        this.channels.told(lettersOf(address, id), LETTERS.items(data, { latest: true }));
        // How many it has and how far its log goes, in its summary (thread-after.ts); read where that cannot be said.
        const held = this.#core.data.of(address)?.thread(address, id);
        if (held === undefined) return;
        const next = threadAfterLetters(held, (get(data, "letters") as unknown[] | undefined) ?? []);
        if (next === null) this.#markDirty(address, id);
        else if (next !== held) this.putThread(address, next);
        return;
      }
      case "live": {
        const key = str(get(data, "key"));
        if (key) this.#onLive(address, key, data);
        return;
      }
      case "job-log": {
        const id = str(get(data, "id"));
        const lines = u64(get(data, "lines"));
        const link = this.#links.get(address);
        if (id && lines !== null && link) {
          // (its lines numbered on from what it said before: log-lines.ts)
          const key = logKey(id, lines);
          const tKey = topicKey({ topic: "jobLog", station: address, job: id, lines });
          link.errors.delete(tKey);
          link.memory.set(key, logged(link.memory.get(key), str(get(data, "text")) ?? "", get(data, "outputAt") ?? null));
          this.onChange(address, "log", tKey);
        }
        return;
      }
      case "made":
      case "chat-mark":
      case "chat-changed":
        return this.#held(address, name, data, true, effectiveReadGen);
      // The stream that took over could not be told all that came since the last its predecessor gave: read again.
      case "missed":
        return this.snapshot(address);
      case "host": {
        const link = this.#links.get(address);
        if (link) {
          const had = link.memory.has("host");
          const wasUnreadable = link.hostUnreadable;
          link.memory.set("host", data);
          // (the system it runs on, kept: what shows it where it has no mark, station-os.ts)
          const at = address.lastIndexOf("/");
          if (at > 0) keepOs(this.#core.data, address.slice(0, at), address.slice(at + 1), get(data, "os"));
          this.onChange(address, "host");
          const unreadable = !present.hostFits(data);
          if (unreadable !== link.hostUnreadable) {
            link.hostUnreadable = unreadable;
            this.onChange(address, "link");
          }
          // Once an initial or recovered readable sample is cached, hand over back to ?host=0 if no live meter view is open.
          if (!unreadable && (!had || wasUnreadable)) this.openEvents(address, false);
        }
        return;
      }
      case "usage": {
        const from = get(data, "from");
        const validFrom = typeof from === "number" && Number.isFinite(from) ? from : null;
        this.#usageChanged(address, null, validFrom, validFrom === null);
        return;
      }
      // Its screens came or went, or who is on them changed.
      case "screens": {
        const gen = effectiveReadGen ?? this.#core.store.authGen.workspaceAuthGen(ofAddress(address));
        if (this.#core.store.authGen.workspaceAuthGen(ofAddress(address)) === gen) {
          this.#nextSeq(this.#screensSeq, address);
          // (the whole list, as a read would bring it)
          this.#links.get(address)?.owed.delete("screens");
          this.#heldScreens(address, { screens: Array.isArray(get(data, "screens")) ? (get(data, "screens") as unknown[]) : [], outdated: false, ...(get(data, "browser") === true ? { browser: true } : {}) }, gen);
        }
        return;
      }
      // Its terminals came, went, or who is on them changed.
      case "terminals": {
        const gen = effectiveReadGen ?? this.#core.store.authGen.workspaceAuthGen(ofAddress(address));
        if (this.#core.store.authGen.workspaceAuthGen(ofAddress(address)) === gen) {
          this.#nextSeq(this.#terminalsSeq, address);
          this.#links.get(address)?.owed.delete("terminals");
          this.#heldTerminals(address, { terminals: Array.isArray(get(data, "terminals")) ? (get(data, "terminals") as unknown[]) : [], outdated: false }, gen);
        }
        return;
      }
      // A login of the station's.
      case "machine-logins": {
        const link = this.#links.get(address);
        if (!link) return;
        if (isObject(get(data, "login"))) this.putMachineLogin(address, get(data, "login"));
        return;
      }
      // What moves to another station changed (an item moved, went on, stopped, how far one is): read again where shown.
      case "move":
        this.#movesShown(address);
        return;
      // Windowed concurrency or whole-machine 15m sample changed: read again where shown.
      case "workload":
        this.#workloadsShown(address);
        return;
      // The presets, or the folders offered for one, changed (one made on another device, the machine's repositories
      // found after they were asked for): read again where shown or held.
      case "presets":
        if (this.#core.store.inUse({ topic: "presets", station: address }) || this.#links.get(address)?.memory.has(PRESETS)) this.presetsShown(address);
        // (and the person's records carried again: views/presets.ts)
        for (const part of this.also) part.event(address, name, data, effectiveReadGen);
        return;
      // A login's terminal as it changes (while one is shown).
      case "login-screen": {
        const link = this.#links.get(address);
        const id = link ? logins.putScreen(link, data) : null;
        if (id !== null) this.onChange(address, "loginScreen", id);
        return;
      }
      default:
        for (const part of this.also) part.event(address, name, data, effectiveReadGen, again);
    }
  }

  /// What a stream told of what reads bring too (RETOLD) into what is held: as it is told, and again on top of what a
  /// read asked before it brought (`#retell`).
  #held(address: string, name: string, data: unknown, details = true, streamReadGen?: number, live = false): void {
    const core = this.#core;
    if (streamReadGen !== undefined && core.store.authGen.workspaceAuthGen(ofAddress(address)) !== streamReadGen) return;
    switch (name) {
      case "session":
        return this.#onSession(address, data, details);
      case "session-pending": {
        // Its messages taken (how many it has yet to take): in its summary at once, its summary told after.
        const key = str(get(data, "key"));
        const pending = u64(get(data, "pending"));
        const held = key === null ? undefined : this.#core.data.of(address)?.summary(address, key);
        if (key === null || pending === null || !isObject(held) || get(held, "pending") === pending) return;
        // Fewer: taken by its agent, into the turn it runs (begun, or steered), which the summary told after says. Its
        // last turn held may be one that ended asking a person: not standing asking again until then.
        const taken = pending < (u64(get(held, "pending")) ?? 0);
        const now = taken ? { ...held, pending, process: "running", startFailed: false } : { ...held, pending, startFailed: false };
        this.#core.data.putSummary(address, now);
        return;
      }
      case "session-removed": {
        const key = str(get(data, "key"));
        if (key) this.#onSessionRemoved(address, key);
        return;
      }
      case "thread-removed": {
        const id = u64(get(data, "id"));
        if (id === null) return;
        this.#threadGone(address, id);
        // Its rows go with it.
        for (const row of core.data.chatsOf(address, { thread: id })) this.#dropRow(address, row);
        return;
      }
      case "read": {
        const thread = u64(get(data, "thread"));
        const n = u64(get(data, "n"));
        if (thread !== null && n !== null) this.putRead(address, thread, n);
        return;
      }
      case "hidden": {
        const thread = u64(get(data, "thread"));
        const hidden = get(data, "hidden");
        if (thread === null || typeof hidden !== "boolean") return;
        this.#dropChatPeek(address, { threads: [thread] });
        const link = this.#links.get(address);
        if (link?.own) {
          link.marksDirtyGen++;
          const whole = link.own.threadMark("hidden", thread, hidden);
          link.pendingMarks.set(`hidden\0${thread}`, { kind: "hidden", k: String(thread), v: hidden ? "1" : null });
          return this.#remake(address, whole ? { whole: true } : { threads: [thread] });
        }
        for (const row of core.data.chatsOf(address, { thread })) if (isObject(row)) core.data.putChat(address, { ...row, hidden });
        return;
      }
      case "muted": {
        const thread = u64(get(data, "thread"));
        const muted = get(data, "muted");
        if (thread === null || typeof muted !== "boolean") return;
        const link = this.#links.get(address);
        if (link?.own) {
          link.marksDirtyGen++;
          const whole = link.own.threadMark("muted", thread, muted);
          link.pendingMarks.set(`muted\0${thread}`, { kind: "muted", k: String(thread), v: muted ? "1" : null });
          return this.#remake(address, whole ? { whole: true } : { threads: [thread] });
        }
        for (const row of core.data.chatsOf(address, { thread })) if (isObject(row)) core.data.putChat(address, { ...row, muted });
        return;
      }
      case "pin": {
        // What the viewer pinned (or let go), into the marks the sidebar is made of.
        const session = str(get(data, "session"));
        const at = u64(get(data, "at"));
        const link = this.#links.get(address);
        if (link?.own && session !== null) {
          link.marksDirtyGen++;
          link.own.pin(session, at);
          link.pendingMarks.set(`pin\0${session}`, { kind: "pin", k: session, v: at === null ? null : String(at) });
          // (a row of the list its station makes is its agent's, by its key)
          return this.#remake(address, { ids: [session] });
        }
        return;
      }
      case "dismiss": {
        // What waits in a chat the viewer will not take up (its card, its agent's need), in its rows.
        const thread = u64(get(data, "thread"));
        const n = u64(get(data, "n"));
        if (thread === null || n === null) return;
        const link = this.#links.get(address);
        if (link?.own) {
          link.marksDirtyGen++;
          link.own.letGo(thread, n);
          link.pendingMarks.set(`dismissed\0${thread}:${n}`, { kind: "dismissed", k: `${thread}:${n}`, v: "1" });
          return this.#remake(address, { threads: [thread] });
        }
        return;
      }
      case "kept": {
        // A chat the viewer kept from being offered for archiving, or let be again.
        const thread = u64(get(data, "thread"));
        if (thread === null || typeof get(data, "kept") !== "boolean") return;
        const link = this.#links.get(address);
        if (link?.own) {
          link.marksDirtyGen++;
          const kept = get(data, "kept") === true;
          link.own.threadMark("kept", thread, kept);
          link.pendingMarks.set(`kept\0${thread}`, { kind: "kept", k: String(thread), v: kept ? "1" : null });
          return this.#remake(address, { threads: [thread] });
        }
        return;
      }
      case "thread-files": {
        // A complete push can correct the latest message while a summary is out. Retell
        // only its public file metadata and only over the very same summary.
        const id = u64(get(data, "id"));
        if (id === null) return;
        const held = core.data.of(address)?.thread(address, id);
        if (!held?.lastMessage || held.last !== get(data, "last") || held.lastMessage.seq !== get(data, "seq") ||
            held.entryRevision !== get(data, "revision") || equal(held.lastMessage.attachments, get(data, "attachments"))) return;
        const lastMessage = { ...held.lastMessage, attachments: get(data, "attachments") };
        return core.data.putThread(address, { ...held, lastMessage });
      }
      case "said": {
        // What was said in a chat: the viewer's marks read again where they may have changed, and its row made again.
        const link = this.#links.get(address);
        const id = u64(get(data, "id"));
        if (link?.own && id !== null) {
          const entries = ((get(data, "entries") as unknown[] | undefined) ?? []).filter(isObject);
          if (entries.some((e) => get(e, "card") !== undefined || get(e, "authorKind") === "person" || get(e, "kind") === "edit")) this.#marksRead(address, { threads: [id] });
          this.#remake(address, { threads: [id] });
        }
        return;
      }
      case "made": {
        // Every station since build 7143 makes the shared chat list and keeps the viewer's marks beside it.
        const link = this.#links.get(address);
        if (!link) return;
        // (not while a read of them is under way already: a station read afresh reads them as its stream opens)
        if (link.own === null && !this.#core.scheduler.queued(address, `${address} chats`)) this.#enqueue(address, "chats", Priority.shown, this.#marksWhole(address));
        if (link.sharedRows === null && !this.#core.scheduler.queued(address, `${address} shared`)) this.#enqueue(address, "shared", Priority.shown, this.#sharedWhole(address));
        return;
      }
      case "chat-shared": {
        // A row of the chat list as it is now, as the station made it for everyone who sees it.
        const id = str(get(data, "id"));
        const link = this.#links.get(address);
        if (id !== null && link?.sharedRows) {
          const prev = link.sharedRows.get(id);
          if (prev !== undefined) {
            if (digest(prev) === digest(data)) return;
          } else if (link.sidecarIds.has(id)) {
            const sc = this.#core.data.sharedSidecar(address, id);
            if (sc !== null && sc.digest === digest(data)) return;
          }
        }
        if (id !== null) this.#dropChatPeek(address, { sessions: [id] });
        if (link) link.sharedDirtyGen++;
        if (id === null || !link?.sharedRows) return;
        this.#sharedPut(link, id, data as Record<string, any>);
        return this.#remake(address, { ids: [id] });
      }
      case "chat-shared-removed": {
        const id = str(get(data, "id"));
        const link = this.#links.get(address);
        if (id !== null) this.#dropChatPeek(address, { sessions: [id] });
        if (link) link.sharedDirtyGen++;
        if (id === null || !link?.sharedRows) return;
        this.#sharedPut(link, id, undefined);
        return this.#remake(address, { ids: [id] });
      }
      case "chat-changed": {
        // What changes which rows there are and what they say, and only the station can say (a chat's sessions, its
        // settings, who the viewer is on Slack): those of a chat read again, or all of them.
        const thread = u64(get(data, "thread"));
        if (thread !== null) {
          this.#dropChatPeek(address, { threads: [thread] });
          // Remember the read in the very burst which advances the stream cursor.
          if (streamReadGen !== undefined) this.#retold.told(address, "attachment-check", data, streamReadGen);
          const changed = this.#links.get(address)?.changedThreads;
          if (!changed?.has(thread)) {
            changed?.add(thread);
            const db = core.data.of(address);
            if (db) revisions.check(db, address, thread);
          }
          this.#markDirty(address, thread);
        }
        if (this.#links.get(address)?.own) {
          // Its sessions or shares changed: its summary and marks read again; or anything (settings): all the marks.
          if (thread === null) return this.#marksRead(address, { whole: true });
          return this.#marksRead(address, { threads: [thread] });
        }
        // Its marks not read yet: all of it read as they are.
        this.#enqueue(address, "chats", Priority.shown, this.#chats(address));
        return;
      }
      case "chat-mark": {
        // What was written of a chat beside what is said in it (the review's marks, who it is shared with, a chat opened
        // from it): its rows as the station has them now, where it leaves them to the device.
        const session = str(get(data, "session"));
        const thread = u64(get(data, "thread"));
        if (this.#links.get(address)?.own && session !== null) this.#marksRead(address, { sessions: [session], threads: thread === null ? [] : [thread] });
        return;
      }
      case "job": {
        if (streamReadGen === undefined || core.store.authGen.workspaceAuthGen(ofAddress(address)) !== streamReadGen) return;
        return this.onJob(address, data, streamReadGen);
      }
      case "job-removed": {
        const id = str(get(data, "id"));
        const key = str(get(data, "session"));
        if (id && key) {
          core.data.patchDetail(address, key, (detail) => {
            if (isObject(detail) && Array.isArray(detail.jobs)) detail.jobs = detail.jobs.filter((j) => get(j, "id") !== id);
          });
        }
        // (off the station's open ones too, at once: left there, it stayed listed as up till the list was read again)
        if (id) core.data.dropJob(address, id);
        return;
      }
      case "overview": {
        const t = { topic: name, station: address };
        const ws = ofAddress(address);
        const curGen = core.store.authGen.workspaceAuthGen(ws);
        if (streamReadGen === undefined || curGen !== streamReadGen) return;
        const ovLink = this.#links.get(address);
        if (ovLink) ovLink.overviewDirtyGen++;
        core.data.set(t, data);
        if (live && isObject(data)) core.views?.local.movesCurrent(address);
        core.confirmWorkspaceAuth?.(ws, t, streamReadGen);
        return;
      }
      case "overview-patch": {
        const t: Topic = { topic: "overview", station: address };
        const ws = ofAddress(address);
        const curGen = core.store.authGen.workspaceAuthGen(ws);
        if (streamReadGen === undefined || curGen !== streamReadGen) return;
        const set = isObject(get(data, "set")) ? (get(data, "set") as Record<string, unknown>) : null;
        const rawDel = get(data, "del");
        const del = Array.isArray(rawDel) ? rawDel.filter((k): k is string => typeof k === "string") : null;
        const rawPP = get(data, "profilesPatch");
        const malformedPP = rawPP !== undefined && rawPP !== null && (!isObject(rawPP) || !Array.isArray(rawPP.set));
        const profilesPatch = isObject(rawPP) && Array.isArray(rawPP.set) ? { set: rawPP.set as unknown[] } : null;
        const prev = core.data.syncTag(address, "overview");
        if (!malformedPP && core.data.patchOverview(address, set, del, profilesPatch)) {
          if (live && overviewPatchTouches(data, "move")) core.views?.local.movesCurrent(address);
          // If patchOverview modified the doc it already cleared sync_tag; bump overviewDirtyGen whenever sync_tag went away.
          if (prev !== null && core.data.syncTag(address, "overview") === null) {
            const ovLink = this.#links.get(address);
            if (ovLink) ovLink.overviewDirtyGen++;
          }
          core.confirmWorkspaceAuth?.(ws, t, streamReadGen);
        } else if (!this.#core.scheduler.queued(address, `${address} overview`)) {
          const ovLink = this.#links.get(address);
          if (ovLink) ovLink.overviewDirtyGen++;
          this.#enqueue(address, "overview", Priority.shown, this.#read(address, t, "/overview"));
        }
        return;
      }
    }
  }

  /// What `address`'s stream told since `read` was asked, on top of what it brought (retold.ts).
  /// `details`: whether a summary told again may ask its session's detail read again. Not after a read of the marks,
  /// which brings no detail: the summary asked its detail as it was first told (a session new to the device was read
  /// twice so, the second while the first was on its way).
  #retell(address: string, read: number, shared = false, details = true): void {
    // Only a shared-list read replaces sharedRows. Replaying its events after an unrelated, slower read could put an
    // older row back over a newer shared-list answer. Drop any cached event whose readGen no longer matches current authGen.
    const curGen = this.#core.store.authGen.workspaceAuthGen(ofAddress(address));
    for (const { name, data, readGen } of this.#retold.since(read, address)) {
      if (readGen === undefined || readGen !== curGen) continue;
      if (SHARED_RETOLD.has(name) === shared) this.#held(address, name, data, details, readGen);
    }
  }

  /// A session's summary changed: in place among the listed (and in its detail); its detail is read again when its
  /// turns changed.
  #onSession(address: string, summary: unknown, details = true): void {
    const key = str(get(summary, "key"));
    if (!key) return;
    this.#dropChatPeek(address, { sessions: [key] });
    const again = this.#core.data.putSummary(address, summary);
    // (a station makes its list apart: the detail of a session nobody has open waits behind what is shown, ahead of
    // the background; opened, it is raised as any is, topics.ts `#raise`)
    const unseen = !this.#core.store.inUse({ topic: "session", station: address, key });
    if (again && details) this.#enqueue(address, `session/${key}`, unseen ? Priority.detail : Priority.shown, this.#session(address, key));
    // How far its transcript goes: what the device lacks of it after what it holds is read (channels.ts `settle`).
    const length = u64(get(summary, "transcriptLength"));
    if (length !== null && length > 0) this.channels.goesTo(transcriptOf(address, key), length - 1);
  }

  /// The viewer's marks beside the shared chat list (GET /chats?marks=1).
  #chats(address: string, ctx: SpanContext | null = null, unread?: () => void): Effect.Effect<void, CoreError> {
    return this.#marksWhole(address, ctx, unread);
  }

  /// Reconcile a completed optimistic restore when it answers, its own chat changes, or the stream reconnects. The
  /// station's scoped read is bounded to that chat. A tell during the read queues a new one and invalidates its answer.
  checkRestores(address: string, match: { change?: number; session?: string; thread?: number; row?: string; waitingOnly?: boolean } = {}, attempt = 0): void {
    const link = this.#links.get(address);
    if (!link || !this.reachable(address)) return;
    for (const c of this.#core.views.local.restores(address)) {
      if (match.change !== undefined && c.id !== match.change) continue;
      if (match.session !== undefined && c.session !== match.session) continue;
      if (match.thread !== undefined && c.thread !== match.thread) continue;
      if (match.row !== undefined && get(c.restore, "id") !== match.row) continue;
      const key = join([address, String(c.id)]);
      if (match.waitingOnly && c.restoreGuard && !this.#restoreVersions.has(key)) continue;
      this.#restoreVersions.set(key, (this.#restoreVersions.get(key) ?? 0) + 1);
      this.#enqueue(address, `restore/${c.id}`, Priority.shown, Effect.gen({ self: this }, function* () {
        const current = this.#core.views.local.restores(address).find((r) => r.id === c.id);
        const l = this.#links.get(address);
        if (!current || !l || !this.reachable(address)) { this.#restoreVersions.delete(key); return; }
        const version = this.#restoreVersions.get(key);
        const ws = ofAddress(address);
        const readGen = this.#core.store.authGen.workspaceAuthGen(ws);
        const query = `session=${encode(current.session)}${current.thread === null ? "" : `&thread=${current.thread}`}`;
        const answer = yield* Effect.result(this.requests.call(l.addr, "GET", `/chats?shared=1&${query}`, null, { quiet: true }));
        if (this.#restoreVersions.get(key) !== version) return;
        if (this.#links.get(address) !== l) { this.#restoreVersions.delete(key); return; }
        this.#restoreVersions.delete(key);
        if (this.#core.store.authGen.workspaceAuthGen(ws) !== readGen) return;
        if (answer._tag === "Failure") {
          if ((answer.failure.status === undefined || answer.failure.status >= 500) && attempt < READ_RETRIES) {
            // timer: retry after a failed read, bounded and cancelled with the link.
            const again = Effect.sleep(READ_RETRY_MS * 2 ** attempt).pipe(
              Effect.andThen(Effect.sync(() => this.checkRestores(address, { change: c.id }, attempt + 1))),
            );
            this.#core.runner.fork(again, l.scoped);
          }
          return;
        }
        if (!Array.isArray(get(answer.success, "rows"))) return;
        const rowId = str(get(current.restore, "id"));
        if (rowId === null) return;
        if (!this.#core.views.local.restores(address).some((r) => r.id === current.id)) return;
        const present = arr(get(answer.success, "rows")).some((row) => str(get(row, "id")) === rowId);
        if (present) {
          // If the row is not held yet, keep the optimistic copy until its shared-row tell arrives. If it is held,
          // the station has confirmed it: leave a quiet guard for an older removal still on its way.
          if (!l.sharedRows?.has(rowId) && !l.sidecarIds.has(rowId)) return;
          this.#made(address, { ids: [rowId] });
          const listed = current.thread === null ? this.#core.data.chatForSession(address, current.session) : this.#core.data.chatOfThread(address, current.thread);
          if (listed !== undefined) this.#core.views.local.guardRestore(address, current.id);
          return;
        }
        // A full shared-list read may have started before this scoped answer: replay this removal over its result.
        l.sharedDirtyGen++;
        this.#retold.told(address, "chat-shared-removed", { id: rowId }, readGen);
        if (l.sharedRows?.has(rowId) || l.sidecarIds.has(rowId)) this.#sharedPut(l, rowId, undefined);
        l.rows.rows.delete(rowId);
        this.#core.data.dropChat(address, rowId);
        this.#core.views.local.restoreSettled(address, current.id);
      }));
    }
  }

  /// The chat list as the station makes it for everyone (`POST /changed/shared` when a matching persisted baseline
  /// exists, else `GET /chats?shared=1`), what the viewer sees of it; the sidebar made of it.
  #sharedWhole(address: string, ctx: SpanContext | null = null, unread?: () => void, attempt = 0, forceWhole = false): Effect.Effect<void, CoreError> {
    return this.#asked((asked) => Effect.gen({ self: this }, function* () {
      const link = this.#links.get(address);
      if (!link || !this.reachable(address) || this.#core.data.of(address) === undefined) return unread?.();
      const epoch = link.cursor.epoch;
      const seq = ++link.sharedReadSeq;
      const ws = ofAddress(address);
      const readGen = this.#core.store.authGen.workspaceAuthGen(ws);
      const stale = () =>
        this.#links.get(address) !== link ||
        link.sharedReadSeq !== seq ||
        this.#core.data.of(address) === undefined ||
        this.#core.store.authGen.workspaceAuthGen(ws) !== readGen;
      const sameStrings = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((v, i) => v === b[i]);
      const me = this.#me(address);
      const meta = this.#core.data.sharedMeta(address);
      const confirmedSelvesMatch = (m: SharedMeta): boolean =>
        link.own === null || link.marksPending || sameStrings(link.own.selves, m.selves);
      const identityValid = (m: SharedMeta | null): boolean =>
        m !== null && me !== null && m.me === me && confirmedSelvesMatch(m);
      // Skip POST /changed/shared when this verified station build already returned 404 "no route " (re-probes on build
      // change), or while bounded in-memory refusal is active for an unknown-build station.
      const refusedByBuild = link.build !== null && meta?.noRouteBuild === link.build;
      const refusedInMemory = link.sharedChangesRefused !== null && this.#core.host.nowMs() - link.sharedChangesRefused < CHANGES_RETRY_MS;
      const refused = refusedByBuild || (link.build === null && refusedInMemory) || (link.build !== null && meta?.noRouteBuild === null && refusedInMemory);
      const startSharedDirty = link.sharedDirtyGen;
      const hasConcurrentShared = () =>
        link.sharedDirtyGen !== startSharedDirty ||
        this.#retold.since(asked, address).some((ev) => SHARED_RETOLD.has(ev.name));
      const scheduleRetry = () => {
        if (stale()) return;
        if (attempt < READ_RETRIES) {
          const again = Effect.sleep(READ_RETRY_MS * 2 ** attempt).pipe(
            Effect.andThen(Effect.sync(() => void this.#enqueue(address, "shared", Priority.background, this.#sharedWhole(address, null, undefined, attempt + 1, forceWhole)))),
          );
          this.#core.runner.fork(again, link.scoped);
        }
      };
      const applyWholeArray = (rows: unknown[], etag: string | null) => {
        link.sharedRows = new Map();
        link.sharedThreads.clear();
        link.sidecarIds = new Set();
        link.sharedDelta = null;
        for (const r of rows) if (isObject(r) && typeof get(r, "id") === "string") this.#sharedPut(link, get(r, "id") as string, r as Record<string, any>);
        const currentSelves = link.own?.selves ?? meta?.selves ?? [];
        const scopeMe = this.#me(address);
        link.pendingSharedTag =
          !hasConcurrentShared() && etag !== null && scopeMe !== null && (!link.marksPending && link.own !== null)
            ? { etag, scope: sharedScope(scopeMe, currentSelves) }
            : !hasConcurrentShared() && etag !== null && scopeMe !== null && meta !== null
              ? { etag, scope: sharedScope(scopeMe, meta.selves) }
              : null;
        this.#retell(address, asked, true);
        this.#made(address, { whole: true });
        this.#core.confirmWorkspaceAuth?.(ws, { topic: "chatRows", station: address }, readGen);
        this.#paid(address, link, "shared", epoch);
      };

      const savedSharedTag = this.#core.data.syncTag(address, "shared");
      const listedChats = this.#core.data.of(address)?.listed(address, "chats") === true;
      const canCheckConditional =
        !forceWhole &&
        !refused &&
        identityValid(meta) &&
        me !== null &&
        listedChats &&
        savedSharedTag !== null &&
        savedSharedTag.scope === sharedScope(me, meta!.selves) &&
        link.pendingMarks.size === 0 &&
        this.#core.views.local.restores(address).length === 0;

      if (canCheckConditional) {
        let checkTag: string | null = null;
        const checked = yield* Effect.result(
          this.requests.call(link.addr, "GET", "/chats?shared=1&check=1", null, {
            quiet: true,
            ctx,
            headers: [[READS, "1"]],
            held: { tag: savedSharedTag.etag, answer: NOT_MODIFIED },
            tagged: (tag) => { checkTag = tag; },
          }),
        );
        if (stale()) return;
        if (checked._tag === "Failure") {
          const status = checked.failure.status;
          if (status === 404) {
            // Smooth fallback when an older station rejects &check=1 with 404.
          } else if (status === undefined || status >= 500) {
            unread?.();
            scheduleRetry();
            return;
          } else {
            unread?.();
            return;
          }
        } else if (checked.success === NOT_MODIFIED) {
          const raceDirty =
            hasConcurrentShared() ||
            link.pendingMarks.size > 0 ||
            this.#core.views.local.restores(address).length > 0 ||
            this.#core.data.syncTag(address, "shared")?.etag !== savedSharedTag.etag ||
            !identityValid(this.#core.data.sharedMeta(address));
          if (!raceDirty) {
            const digests = this.#core.data.sharedDigests(address);
            link.sharedChangesRefused = null;
            link.sharedRows = new Map();
            link.sharedThreads.clear();
            link.sidecarIds = new Set(digests.keys());
            link.sharedDelta = { changed: new Set(), gone: new Set() };
            link.pendingSharedTag = savedSharedTag;
            this.#retell(address, asked, true);
            this.#made(address, { whole: true });
            this.#core.confirmWorkspaceAuth?.(ws, { topic: "chatRows", station: address }, readGen);
            this.#paid(address, link, "shared", epoch);
            return;
          }
          // Concurrent change arrived while 304 check was in flight: fall through to POST /changed/shared or GET /chats?shared=1.
        } else if (Array.isArray(checked.success)) {
          // Legacy station ignored &check=1 and answered the whole array directly: use it without a second round trip.
          applyWholeArray(checked.success, checkTag);
          return;
        }
        // Any non-array object (e.g. {"changed":true}) falls through smoothly to POST /changed/shared delta or whole GET.
      }

      if (!forceWhole && !refused && identityValid(meta)) {
        const digests = this.#core.data.sharedDigests(address);
        if (link.sharedRows !== null) {
          for (const id of link.rowsWanted.ids) {
            const row = link.sharedRows.get(id);
            if (row !== undefined) digests.set(id, digest(row));
            else if (!link.sidecarIds.has(id)) digests.delete(id);
          }
        }
        if (digests.size > 0) {
          let changedTag: string | null = null;
          const changed = yield* Effect.result(this.requests.call(link.addr, "POST", "/changed/shared", { held: Object.fromEntries(digests) }, { quiet: true, ctx, headers: [[READS, "1"]], tagged: (tag) => { changedTag = tag; } }));
          if (stale()) return;
          if (changed._tag === "Failure") {
            const status = changed.failure.status;
            if (status === 404 && noRoute(changed.failure)) {
              link.sharedChangesRefused = this.#core.host.nowMs();
              if (link.build !== null) this.#core.data.setSharedNoRouteBuild(address, link.build);
              // Fall through to whole GET /chats?shared=1.
            } else if (status === 413) {
              // Payload too large: fall back to a single whole GET /chats?shared=1 without setting sharedChangesRefused.
            } else if (status === undefined || status >= 500) {
              unread?.();
              scheduleRetry();
              return;
            } else {
              // Auth / permission / other 4xx: never degrade to whole GET /chats?shared=1.
              unread?.();
              return;
            }
          } else {
            link.sharedChangesRefused = null;
            if (meta?.noRouteBuild != null) this.#core.data.setSharedNoRouteBuild(address, null);
            const order = get(changed.success, "order");
            const rows = get(changed.success, "rows");
            const stillSameIdentity = this.#me(address) === me && confirmedSelvesMatch(meta!);
            if (!stillSameIdentity) {
              this.#core.data.clearSharedBaseline(address);
              link.sidecarIds.clear();
              link.sharedDelta = null;
              link.pendingSharedTag = null;
              // Fall through to whole GET /chats?shared=1.
            } else if (Array.isArray(order) && Array.isArray(rows)) {
              const changedMap = new Map<string, Record<string, any>>();
              for (const r of rows) {
                const key = str(get(r, "id"));
                if (isObject(r) && key !== null) changedMap.set(key, r as Record<string, any>);
              }
              const orderIds: string[] = [];
              let complete = true;
              for (const k of order) {
                const key = idText(k);
                if (key === null || (!changedMap.has(key) && !digests.has(key))) {
                  complete = false;
                  break;
                }
                orderIds.push(key);
              }
              if (complete) {
                const orderSet = new Set(orderIds);
                const gone = new Set<string>();
                for (const id of digests.keys()) if (!orderSet.has(id)) gone.add(id);
                link.sharedRows = new Map();
                link.sharedThreads.clear();
                link.sidecarIds = orderSet;
                link.sharedDelta = { changed: new Set(changedMap.keys()), gone };
                link.pendingSharedTag =
                  !hasConcurrentShared() && changedTag !== null && me !== null
                    ? { etag: changedTag, scope: sharedScope(me, meta!.selves) }
                    : null;
                for (const [id, r] of changedMap) this.#sharedPut(link, id, r);
                this.#retell(address, asked, true);
                this.#made(address, { whole: true });
                this.#core.confirmWorkspaceAuth?.(ws, { topic: "chatRows", station: address }, readGen);
                this.#paid(address, link, "shared", epoch);
                return;
              }
            }
          }
        }
      } else if (meta !== null && !identityValid(meta)) {
        this.#core.data.clearSharedBaseline(address);
        link.sidecarIds.clear();
        link.sharedDelta = null;
        link.pendingSharedTag = null;
      }

      let wholeTag: string | null = null;
      const answer = yield* Effect.result(this.requests.call(link.addr, "GET", "/chats?shared=1", null, { quiet: true, ctx, tagged: (tag) => { wholeTag = tag; } }));
      if (stale()) return;
      if (answer._tag === "Failure") {
        unread?.();
        if (answer.failure.status === undefined || answer.failure.status >= 500) scheduleRetry();
        return;
      }
      if (!Array.isArray(answer.success)) return unread?.();
      applyWholeArray(answer.success, wholeTag);
    }));
  }

  #marksWhole(address: string, ctx: SpanContext | null = null, unread?: () => void, attempt = 0, forceWhole = false): Effect.Effect<void, CoreError> {
    return this.#asked((asked) => Effect.gen({ self: this }, function* () {
      const link = this.#links.get(address);
      if (!link || !this.reachable(address)) return unread?.();
      const gen = link.generation;
      const epoch = link.cursor.epoch;
      const readGen = this.#core.store.authGen.workspaceAuthGen(ofAddress(address));
      const me = this.#me(address);
      const savedMarksTag = !forceWhole && me !== null ? this.#core.data.syncTag(address, "marks") : null;
      const savedMarksSnapshot = me !== null ? this.#core.data.sharedMarksSnapshot(address) : null;
      const canConditionalMarks =
        me !== null &&
        savedMarksTag !== null &&
        savedMarksTag.scope === marksScope(me) &&
        savedMarksSnapshot !== null &&
        savedMarksSnapshot.me === me &&
        link.pendingMarks.size === 0 &&
        link.pendingScopedMarks.sessions.size === 0 &&
        link.pendingScopedMarks.threads.size === 0;
      const startMarksDirty = link.marksDirtyGen;
      let responseTag: string | null = null;
      const answer = yield* Effect.result(
        this.requests.call(link.addr, "GET", "/chats?marks=1&own=1", null, {
          quiet: true,
          ctx,
          ...(canConditionalMarks ? { held: { tag: savedMarksTag.etag, answer: NOT_MODIFIED } } : {}),
          tagged: (tag) => { responseTag = tag; },
        }),
      );
      if (this.#links.get(address) !== link || this.#core.data.of(address) === undefined) return;
      if (this.#core.store.authGen.workspaceAuthGen(ofAddress(address)) !== readGen) return;
      if (answer._tag === "Failure") {
        const status = answer.failure.status;
        if (status === undefined || status >= 500) {
          unread?.();
          if (attempt < READ_RETRIES && link.generation === gen) {
            const again = Effect.sleep(READ_RETRY_MS * 2 ** attempt).pipe(
              Effect.andThen(Effect.sync(() => {
                if (this.#links.get(address) === link && link.generation === gen && link.marksPending) {
                  this.#enqueue(address, "chats", Priority.background, this.#marksWhole(address, null, undefined, attempt + 1));
                }
              })),
            );
            this.#core.runner.fork(again, link.scoped);
          }
        } else {
          // Auth/permission failure: never commit a staged delta under a previously cached identity.
          link.sharedDelta = null;
        }
        return yield* Effect.fail(answer.failure);
      }
      const concurrentMarks =
        link.marksDirtyGen !== startMarksDirty ||
        link.pendingMarks.size > 0 ||
        link.pendingScopedMarks.sessions.size > 0 ||
        link.pendingScopedMarks.threads.size > 0 ||
        this.#retold.since(asked, address).some((ev) => MARKS_RETOLD.has(ev.name));
      if (answer.success === NOT_MODIFIED) {
        if (
          concurrentMarks ||
          me === null ||
          savedMarksTag === null ||
          savedMarksSnapshot === null ||
          this.#core.data.syncTag(address, "marks")?.etag !== savedMarksTag.etag
        ) {
          // In-flight mark event or local write arrived while 304 was in flight: re-read unconditionally without losing or overwriting new state.
          if (link.generation === gen) {
            link.pendingMarksTag = null;
            this.#enqueue(address, "chats", Priority.background, this.#marksWhole(address, null, unread, attempt, true));
          }
          return;
        }
        link.marksPending = false;
        link.own = new OwnHeld(savedMarksSnapshot.marks, me);
        link.pendingMarksTag = savedMarksTag;
        this.#retell(address, asked, false, false);
        this.#made(address, { whole: true });
        this.#paid(address, link, "chats", epoch);
        return;
      }
      const marks = marksOf(answer.success);
      if (marks === null) return yield* Effect.fail(new CoreError("bad_response", t("station.core.invalidReply")));
      const nowMe = this.#me(address) ?? "";
      link.marksPending = false;
      link.own = new OwnHeld(marks, nowMe);
      link.pendingMarksTag = !concurrentMarks && responseTag !== null && nowMe !== "" ? { etag: responseTag, scope: marksScope(nowMe) } : null;
      this.#retell(address, asked, false, false);
      this.#made(address, { whole: true });
      this.#paid(address, link, "chats", epoch);
    }));
  }

  /// A list of a station read afresh read, by a read begun in its reading `epoch` (cursor.ts `paid`): where it was the
  /// last that reading could not read (tried again since), where the device is in its events is written down now.
  #paid(address: string, link: Link, list: string, epoch: number): void {
    const keep = link.cursor.paid(list, epoch);
    if (keep !== null && this.#links.get(address) === link) this.#core.data.put("heard", address, keep);
  }

  /// What the station keeps beside the summaries of some chats (or all: `whole`), read again: what it asks is gathered
  /// over the burst of events asking it (`EVENTS_COALESCE_MS`) and while the read waits, one read for all of it. Then
  /// the sidebar made again.
  #marksRead(address: string, of: { sessions?: string[]; threads?: number[]; whole?: boolean }): void {
    const link = this.#links.get(address);
    if (!link?.own) return;
    for (const key of of.sessions ?? []) link.marksWanted.sessions.add(key);
    for (const id of of.threads ?? []) link.marksWanted.threads.add(id);
    if (of.whole) link.marksWanted.whole = true;
    if (link.marksFlushing) return;
    link.marksFlushing = true;
    const wait = this.#workspaceInView(ofAddress(address)) ? EVENTS_COALESCE_MS : MARKS_AWAY_COALESCE_MS;
    // (the link's scope ends with it: a link made again gathers afresh, and reads all its marks as its stream opens)
    this.#core.runner.fork(
      Effect.sleep(wait).pipe( // timer: debounce a burst of events naming the viewer's marks
        Effect.andThen(
          Effect.sync(() => {
            link.marksFlushing = false;
            if (this.#links.get(address) === link) this.#marksAsk(address);
          }),
        ),
      ),
      link.scoped,
    );
  }

  /// The viewer's marks gathered (`#marksRead`) read: behind what a UI shows of a workspace in view, in the background
  /// of one not (asked again as it comes into view, `focusMoved`).
  #marksAsk(address: string): void {
    const priority = this.#workspaceInView(ofAddress(address)) ? Priority.shown : Priority.background;
    this.#enqueue(address, "marks", priority, this.#asked((asked) => Effect.gen({ self: this }, function* () {
      const link = this.#links.get(address);
      if (!link?.own || !this.reachable(address)) return;
      const epoch = link.cursor.epoch;
      const whole = link.marksWanted.whole;
      const scope = { sessions: [...link.marksWanted.sessions], threads: [...link.marksWanted.threads] };
      link.marksWanted.sessions.clear();
      link.marksWanted.threads.clear();
      link.marksWanted.whole = false;
      if (!whole && scope.sessions.length === 0 && scope.threads.length === 0) return;
      const query = whole ? "" : [...scope.sessions.map((k) => `&session=${encode(k)}`), ...scope.threads.map((id) => `&thread=${id}`)].join("");
      const readGen = this.#core.store.authGen.workspaceAuthGen(ofAddress(address));
      const startMarksDirty = link.marksDirtyGen;
      let responseTag: string | null = null;
      const read = marksOf(yield* this.requests.call(link.addr, "GET", `/chats?marks=1&own=1${query}`, null, { quiet: true, ...(whole ? { tagged: (tag) => { responseTag = tag; } } : {}) }));
      if (read === null || !link.own || this.#links.get(address) !== link || this.#core.data.of(address) === undefined) return;
      if (this.#core.store.authGen.workspaceAuthGen(ofAddress(address)) !== readGen) return;
      let remakeWhole = whole;
      if (whole) {
        const nowMe = this.#me(address) ?? "";
        link.marksPending = false;
        link.own = new OwnHeld(read, nowMe);
        const concurrentMarks =
          link.marksDirtyGen !== startMarksDirty ||
          link.pendingMarks.size > 0 ||
          this.#retold.since(asked, address).some((ev) => MARKS_RETOLD.has(ev.name));
        link.pendingMarksTag = !concurrentMarks && responseTag !== null && nowMe !== "" ? { etag: responseTag, scope: marksScope(nowMe) } : null;
        // (all the marks: what a reading's read of them could not bring, as `#marksWhole`'s)
        this.#paid(address, link, "chats", epoch);
      } else {
        link.marksDirtyGen++;
        if (!link.own.scoped(read, scope)) remakeWhole = true;
        for (const s of scope.sessions) link.pendingScopedMarks.sessions.add(s);
        for (const t of scope.threads) link.pendingScopedMarks.threads.add(t);
      }
      this.#retell(address, asked, false, false);
      this.#made(address, remakeWhole ? { whole: true } : { ids: scope.sessions, threads: scope.threads });
    })));
  }

  /// The sidebar made again from what is held, once what is being told now is in (rows-made.ts): only `rows` (none
  /// where it names none).
  #remake(address: string, rows: Rows): void {
    const link = this.#links.get(address);
    if (!link?.own || !this.#wanted(link, rows)) return;
    this.#enqueue(address, "remake", Priority.shown, Effect.sync(() => this.#made(address, {})));
  }

  /// `rows` gathered with those wanted already of a list its station makes: whether any is.
  #wanted(link: Link, rows: Rows): boolean {
    const w = link.rowsWanted;
    if (rows.whole) w.whole = true;
    for (const id of rows.ids ?? []) w.ids.add(id);
    for (const thread of rows.threads ?? []) w.threads.add(thread);
    return w.whole || w.ids.size > 0 || w.threads.size > 0;
  }

  /// A row of the list its station makes, as read or told (undefined: gone), and which row(s) belong to its thread.
  #sharedPut(link: Link, id: string, row: Record<string, any> | undefined): void {
    const prev = link.sharedRows!.get(id);
    const was = u64(prev?.thread) ?? u64(get(prev?.origin, "thread"));
    if (was !== null) {
      const ids = link.sharedThreads.get(was);
      if (ids !== undefined) {
        ids.delete(id);
        if (ids.size === 0) link.sharedThreads.delete(was);
      }
    }
    if (row === undefined) {
      link.sharedRows!.delete(id);
      link.sidecarIds.delete(id);
      if (link.sharedDelta !== null) {
        link.sharedDelta.changed.delete(id);
        link.sharedDelta.gone.add(id);
      }
    } else {
      link.sharedRows!.set(id, row);
      link.sidecarIds.add(id);
      if (link.sharedDelta !== null) {
        link.sharedDelta.gone.delete(id);
        link.sharedDelta.changed.add(id);
      }
    }
    const thread = u64(row?.thread) ?? u64(get(row?.origin, "thread"));
    if (thread !== null) {
      let ids = link.sharedThreads.get(thread);
      if (ids === undefined) {
        ids = new Set();
        link.sharedThreads.set(thread, ids);
      }
      ids.add(id);
    }
  }

  #made(address: string, rows: Rows): void {
    const link = this.#links.get(address);
    const me = this.#me(address);
    if (!link?.own || me === null) return;
    const data = this.#core.data;
    // Of the chat list the station makes for everyone, once it is read: till then the rows held stand.
    this.#wanted(link, rows);
    if (link.sharedRows === null) return;
    // Never commit or publish a delta before the current reconciliation's marks have confirmed identity (`selves`).
    if (link.sharedDelta !== null && link.marksPending) return;
    const sameStrings = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((v, i) => v === b[i]);
    const hasSidecarOnly = link.sharedDelta !== null || link.sidecarIds.size > link.sharedRows.size;
    const meta = data.sharedMeta(address);
    if (hasSidecarOnly && (meta === null || meta.me !== me || !sameStrings(meta.selves, link.own.selves))) {
      // Viewer identity (`me` or `selves`) changed while some rows are only backed by the minimal sidecar:
      // discard the baseline and fetch whole `GET /chats?shared=1`.
      data.clearSharedBaseline(address);
      link.sharedRows = null;
      link.sharedThreads.clear();
      link.sidecarIds.clear();
      link.sharedDelta = null;
      link.rows.whole = "";
      link.rows.rows.clear();
      this.#enqueue(address, "shared", Priority.shown, this.#sharedWhole(address, null, undefined, 0, true));
      return;
    }
    const w = link.rowsWanted;
    const wantedThreads = new Set(w.threads);
    const ids = new Set(w.ids);
    for (const thread of wantedThreads) {
      const mapped = link.sharedThreads.get(thread);
      if (mapped !== undefined) {
        for (const id of mapped) ids.add(id);
      }
      if (hasSidecarOnly) {
        const direct = data.chatOfThread(address, thread);
        const directId = str(get(direct, "id"));
        if (directId !== null) ids.add(directId);
        for (const row of data.chatsOfOriginThread(address, thread)) {
          const found = str(get(row, "id"));
          if (found !== null) ids.add(found);
        }
      }
    }
    const extraReproject = { ids, threads: wantedThreads };
    const whole = w.whole;
    w.ids.clear();
    w.threads.clear();
    w.whole = false;
    link.own.forViewer(me);
    const lang = currentLang();
    const words = rowWords();
    const wholeKey = sharedWhole(me, link.own.selves, words);
    const noRouteBuild = link.sharedChangesRefused !== null && link.build !== null ? link.build : (meta?.noRouteBuild ?? null);
    const nextMeta: SharedMeta = {
      me,
      selves: [...link.own.selves],
      lang,
      hiddenKnown: link.own.hidden !== undefined,
      mutedKnown: link.own.muted !== undefined,
      noRouteBuild,
    };
    const own = link.own;
    const reprojectRow = (existing: Record<string, any>, sc: SharedSidecar) => {
      work.chatRowsMade++;
      const next = Object.freeze(reprojectChatRow(existing, sc, own, words));
      return { row: next, place: sharedPlace(next) };
    };
      const clearPendingMarks = () => {
      link.pendingMarks.clear();
      link.pendingScopedMarks.sessions.clear();
      link.pendingScopedMarks.threads.clear();
      link.pendingSharedTag = undefined;
      link.pendingMarksTag = undefined;
    };

    if (link.sharedDelta !== null) {
      const delta = link.sharedDelta;
      const tags = { shared: link.pendingSharedTag ?? null, marks: link.pendingMarksTag ?? null };
      link.sharedDelta = null;
      const reprojectAll = meta === null || meta.lang !== lang || meta.hiddenKnown !== nextMeta.hiddenKnown || meta.mutedKnown !== nextMeta.mutedKnown;
      const changed: { row: Record<string, any>; place: number; sidecar: SharedSidecar }[] = [];
      for (const id of delta.changed) {
        const shared = link.sharedRows.get(id);
        if (shared === undefined) continue;
        const row = rowShared(shared, link.own, words, link.rows);
        changed.push({ row, place: sharedPlace(row), sidecar: sidecarOf(shared, digest(shared)) });
      }
      link.rows.whole = wholeKey;
      data.applySharedChanged(address, changed, [...delta.gone], reprojectAll, reprojectRow, link.own, nextMeta, extraReproject, tags);
      clearPendingMarks();
      return;
    }

    // Whole where what every row reads changed (the marks read whole, whose rows they are, the words) or the list was
    // read; else each row by its key, at its place (sharedPlace), nothing else looked at.
    if (whole || link.rows.whole !== wholeKey) {
      const tags = { shared: link.pendingSharedTag ?? null, marks: link.pendingMarksTag ?? null };
      if (!hasSidecarOnly) {
        const list = rowsShared(link.sharedRows.values(), link.own, me, words, link.rows);
        const sidecars = new Map<string, SharedSidecar>();
        for (const [id, shared] of link.sharedRows) sidecars.set(id, sidecarOf(shared, digest(shared)));
        data.setSharedChats(address, list, list.map(sharedPlace), sidecars, link.own, nextMeta, tags);
        clearPendingMarks();
        return;
      }
      const changed: { row: Record<string, any>; place: number; sidecar: SharedSidecar }[] = [];
      for (const shared of link.sharedRows.values()) {
        const row = rowShared(shared, link.own, words, link.rows);
        changed.push({ row, place: sharedPlace(row), sidecar: sidecarOf(shared, digest(shared)) });
      }
      const reprojectAll = meta === null || meta.lang !== lang || meta.hiddenKnown !== nextMeta.hiddenKnown || meta.mutedKnown !== nextMeta.mutedKnown || link.rows.whole !== wholeKey;
      link.rows.whole = wholeKey;
      data.applySharedChanged(address, changed, [], reprojectAll, reprojectRow, link.own, nextMeta, extraReproject, tags);
      clearPendingMarks();
      return;
    }

    const updates: { row: Record<string, any>; place: number; sidecar: SharedSidecar | null }[] = [];
    const drops: string[] = [];
    for (const id of ids) {
      const shared = link.sharedRows.get(id);
      if (shared !== undefined) {
        const row = rowShared(shared, link.own, words, link.rows);
        updates.push({ row, place: sharedPlace(row), sidecar: sidecarOf(shared, digest(shared)) });
        continue;
      }
      if (link.sidecarIds.has(id)) {
        const existing = data.chat(address, id);
        const sc = data.sharedSidecar(address, id);
        if (isObject(existing) && sc !== null) {
          work.chatRowsMade++;
          const row = Object.freeze(reprojectChatRow(existing, sc, link.own, words));
          updates.push({ row, place: sharedPlace(row), sidecar: null });
        }
        continue;
      }
      link.rows.rows.delete(id);
      drops.push(id);
    }
    const markUpdates = [...link.pendingMarks.values()];
    const scopedMarks = link.pendingScopedMarks.sessions.size > 0 || link.pendingScopedMarks.threads.size > 0
      ? { scope: { sessions: [...link.pendingScopedMarks.sessions], threads: [...link.pendingScopedMarks.threads] }, marks: link.own }
      : null;
    if (updates.length > 0 || drops.length > 0 || markUpdates.length > 0 || scopedMarks !== null) {
      data.putSharedBatch(address, updates, drops, markUpdates, scopedMarks);
    }
    clearPendingMarks();
  }

  /// A chat's row of a station made again of what is held of it (views/moved.ts: one it may list again, its chat back on
  /// it or another station's row of it gone): by its id (a row's id is its agent's session).
  remakeRows(address: string, session: string): void {
    this.#dropChatPeek(address, { sessions: [session] });
    this.#remake(address, { ids: [session] });
  }

  /// A row gone from the list, by its id.
  #dropRow(address: string, row: unknown): void {
    const id = str(get(row, "id"));
    if (id !== null) this.#core.data.dropChat(address, id);
  }

  #onSessionRemoved(address: string, key: string): void {
    const core = this.#core;
    const threads = core.data.chatsOf(address, { session: key })
      .map((r) => u64(get(r, "thread")))
      .filter((n): n is number => n !== null);
    this.#dropChatPeek(address, { sessions: [key], threads }, true);
    core.data.dropSession(address, key);
    // (its jobs go with it: no longer among the station's open ones)
    core.data.closeSessionJobs(address, key);
    this.#remake(address, { ids: [key] });
    const link = this.#links.get(address);
    if (link) {
      const topic = topicKey({ topic: "session", station: address, key });
      link.errors.set(topic, new CoreError("http_404", t("station.core.sessionDeleted"), 404));
      this.onChange(address, "errors", topic);
    }
  }

  /// A job as it is now: in place in its session's jobs, and among the station's open ones while it is open.
  onJob(address: string, job: unknown, readGen: number): void {
    const id = str(get(job, "id"));
    const key = str(get(job, "session"));
    if (!id || !key) return;
    const core = this.#core;
    const ws = ofAddress(address);
    if (core.store.authGen.workspaceAuthGen(ws) !== readGen) return;
    core.data.patchDetail(address, key, (detail) => {
      if (!isObject(detail) || !Array.isArray(detail.jobs)) return;
      const i = detail.jobs.findIndex((j) => get(j, "id") === id);
      if (i >= 0) detail.jobs[i] = job as never;
      else detail.jobs.unshift(job as never);
    });
    const state = get(job, "state");
    const open = state === "running" || (state === "exited" && (get(job, "port") ?? null) !== null);
    // Events carry the full job record (`shown`) and views resolve its chat from the sidebar; putJob places newly
    // open jobs directly once the station's list is loaded so a job start does not stampede `/jobs?chats=0`. One over
    // that was never held here is written only while its card is shown (read as one is: `jobShown`).
    if (core.data.putJob(address, job, open, core.data.jobShown(address, id))) this.#enqueue(address, "jobs", Priority.shown, this.#read(address, { topic: "jobs", station: address }, JOBS));
    core.confirmWorkspaceAuth?.(ws, { topic: "job", station: address, id }, readGen);
  }

  /// A thread's summary into the station's threads, and the details of the sessions taking part. It says how far the
  /// thread goes: its channel is read if the device is behind on it.
  putThread(address: string, view: unknown): void {
    this.#core.data.putThread(address, view);
    const id = u64(get(view, "id"));
    const last = u64(get(view, "last"));
    if (id !== null && last !== null) this.channels.goesTo(entriesOf(address, id), last);
    // One the sync brings first that none of is held (said in, it became one of the latest): its latest page now, not
    // with the next sweep.
    if (id !== null && this.#core.data.logEnds("entry", address, String(id)) === null && this.#core.data.threadFirst(address, id, PRIORITY_THREADS)) {
      this.channels.bring(entriesOf(address, id), Priority.background, "latest");
    }
    // (its letters' own log, as far as it goes: read if the device holds some of it and is behind)
    const letters = u64(get(view, "lettersLast"));
    if (id !== null && letters !== null) this.channels.goesTo(lettersOf(address, id), letters);
    // Found further while catching up (its summary read again after what was missed): one more to catch up on, where
    // the sync brings it first (PRIORITY_THREADS).
    const catching = this.#links.get(address)?.catching;
    if (id !== null && catching?.tallied && !catching.behind.has(id) && this.#behind(address, id) && this.#core.data.threadFirst(address, id, PRIORITY_THREADS)) {
      catching.behind.add(id);
      this.onChange(address, "link");
    }
  }

  /// The viewer read a thread up to entry `n`: its read position moves there, nothing unread once it covers the last
  /// entry (otherwise the count is read again).
  putRead(address: string, thread: number, n: number): void {
    if (this.#core.data.setRead(address, thread, n)) this.#markDirty(address, thread);
    // Where the viewer read to, theirs on the chat list's rows: as it is read here, not only once the station's stream
    // says it again (a read whose event never came left its row unread, 2026-11-10).
    const link = this.#links.get(address);
    if (link?.own) {
      link.marksDirtyGen++;
      link.own.read(thread, n);
      link.pendingMarks.set(`read\0${thread}`, { kind: "read", k: String(thread), v: String(link.own.reads.get(thread) ?? n) });
    }
    this.#remake(address, { threads: [thread] });
  }

  /// The email the viewer reaches `address`'s workspace with: whose messages there are their own.
  #me(address: string): string | null {
    let workspace: string;
    try {
      workspace = StationAddr.parse(address).workspace;
    } catch {
      return null;
    }
    const sub = this.#core.workspaces.of(workspace).owner;
    return sub === null ? null : (this.#core.accounts.list().find((a) => a.sub === sub)?.email ?? null);
  }

  /// A thread's summary read again once the burst of events is over.
  #markDirty(address: string, thread: number): void {
    const link = this.#links.get(address);
    if (!link) return;
    link.dirty.add(thread);
    if (link.flushing) return;
    link.flushing = true;
    this.#core.runner.fork(
      Effect.sleep(EVENTS_COALESCE_MS).pipe(
        Effect.andThen(
          Effect.sync(() => {
            link.flushing = false;
            const dirty = [...link.dirty];
            link.dirty.clear();
            for (const id of dirty) this.#enqueue(address, `thread/${id}`, Priority.shown, this.#threadSummary(address, id));
          }),
        ),
      ),
      link.scoped,
    );
  }

  /// A chat opened with no summary held (made since the threads were read, elsewhere or while away; opened from a
  /// link): its summary read at once, as its entries are (topics.ts `start`).
  summaryOf(address: string, id: number): void {
    if (this.#links.has(address)) this.#enqueue(address, `thread/${id}`, Priority.shown, this.#threadSummary(address, id));
  }

  /// Jobs' cards shown (or the one of `id`) of which nothing is held, its station's open ones known: read now, what each
  /// is or that the station has none (`#shown` says it is gone). A job over is held only while it was told here and
  /// is among the latest kept (db/jobs.ts CLOSED_JOBS_KEPT); the station keeps every one.
  jobUnheld(address: string, id: string | null = null): void {
    const link = this.#links.get(address);
    if (!link || !this.reachable(address) || !link.jobsRead) return;
    const ids = id !== null ? [id] : this.#core.store.liveTopics().filter((t) => t.topic === "job" && t.station === address && typeof t.id === "string" && this.#core.store.inUse(t)).map((t) => t.id as string);
    for (const j of ids) {
      const topic = { topic: "job", station: address, id: j };
      // (a station's no stays its answer; one not answered, read again as it is shown again)
      const said = link.errors.get(topicKey(topic))?.status;
      if (this.#core.data.shared(topic) !== undefined || (said !== undefined && said >= 400 && said < 500) || link.jobsAsked.has(j)) continue;
      link.jobsAsked.add(j);
      this.#jobAsk(address, link, j, 0);
    }
  }

  /// A read of a job's card (`jobUnheld`), being read till it ends in an answer: the job, the station's no (a 404: gone),
  /// or, not answered after READ_RETRIES tries a while apart, why not. Between tries it is still being read (its card
  /// waits, not said gone); its lane dropped (the station not reached), it is not (its card says the station is down).
  #jobAsk(address: string, link: Link, id: string, attempt: number): void {
    const topic = { topic: "job", station: address, id };
    const key = topicKey(topic);
    const over = () => {
      if (link.jobsAsked.delete(id)) this.onChange(address, "errors", key);
    };
    const work = this.#asked((read) => Effect.gen({ self: this }, function* () {
      if (this.#links.get(address) !== link || !this.reachable(address)) return over();
      const gen = this.#core.store.readGen(topic);
      const answer = yield* Effect.result(this.requests.call(link.addr, "GET", `/jobs/${encode(id)}`, null, { quiet: true }));
      if (this.#links.get(address) !== link) return over();
      if (answer._tag === "Success") {
        if (this.#core.store.readGen(topic).authGen === gen.authGen) {
          link.errors.delete(key);
          this.#core.data.set(topic, answer.success, true);
          this.#core.confirmWorkspaceAuth?.(ofAddress(address), topic, gen.authGen);
        }
        this.#retell(address, read);
        return over();
      }
      const status = answer.failure.status;
      if ((status === undefined || status >= 500) && attempt < READ_RETRIES) {
        const again = Effect.sleep(READ_RETRY_MS * 2 ** attempt).pipe(Effect.andThen(Effect.sync(() => this.#jobAsk(address, link, id, attempt + 1)))); // timer: a retry after a failure, with a backoff
        this.#core.runner.fork(again, link.scoped);
        return;
      }
      if (this.#core.data.shared(topic) === undefined) link.errors.set(key, answer.failure);
      over();
    }));
    const done = this.#enqueue(address, `job/${id}`, attempt === 0 ? Priority.shown : Priority.background, work);
    // (dropped with its lane or cancelled, never run to an answer: no longer being read)
    this.#core.runner.fork(Effect.flatMap(Effect.exit(Deferred.await(done)), (exit) => Effect.sync(() => {
      if (exit._tag === "Failure") over();
    })), link.scoped);
  }

  /// Whether a job's card is being read (`jobUnheld`).
  jobAsked(address: string, id: string): boolean {
    return this.#links.get(address)?.jobsAsked.has(id) === true;
  }

  /// An agent's session asked for (a chat opened by it) with no detail held of it, or an unlisted session (archived
  /// or absent from the active list) not yet reconciled on this link: read once on open so stale cached turns/status
  /// refresh against the station without re-reading every list sweep (2026-11-12). Asked as the topic starts
  /// (topics.ts `start`) and as the list comes, of those shown then.
  unlisted(address: string, key: string | null = null): void {
    const data = this.#core.data;
    const link = this.#links.get(address);
    if (!link || !data.listed(address, "sessions")) return;
    const keys = key !== null ? [key] : this.#core.store.liveTopics().filter((t) => t.topic === "session" && t.station === address && this.#core.store.inUse(t)).map((t) => t.key as string);
    for (const k of keys) {
      const held = data.shared({ topic: "session", station: address, key: k }) !== undefined;
      if (held && (data.listedSummary(address, k) !== undefined || link.unlistedRead.has(k))) continue;
      if (data.listedSummary(address, k) === undefined) link.unlistedRead.add(k);
      this.#enqueue(address, `session/${k}`, Priority.shown, this.#session(address, k));
    }
  }

  /// Recover only unfinished reads. Keyset paging keeps a failed read from blocking another.
  #resumeAttachments(link: Link, after = revisions.prefix): void {
    const { address } = link;
    this.#enqueue(address, "attachment-pending", Priority.background, Effect.sync(() => {
      const db = this.#core.data.of(address);
      if (!db || this.#links.get(address) !== link || !this.reachable(address)) return;
      const rows = db.sql.all("SELECT kind FROM station WHERE address = ? AND kind > ? AND kind < ? ORDER BY kind LIMIT 16", [address, after, revisions.prefixEnd]);
      for (const [key] of rows) {
        const id = Number(String(key).slice(revisions.prefix.length));
        if (!Number.isSafeInteger(id) || id < 1) continue;
        const target = revisions.goal(db, address, id);
        if (revisions.any(target)) this.#queueAttachments(link, id, target);
        else {
          link.changedThreads.add(id);
          if (!link.dirty.has(id)) this.#enqueue(address, `thread/${id}`, Priority.background, this.#threadSummary(address, id));
        }
      }
      if (rows.length === 16) this.#resumeAttachments(link, String(rows[15]![0]));
    }));
  }

  #attachments(link: Link, id: number, view: unknown, checked = false): void {
    const { address } = link;
    const db = this.#core.data.of(address);
    if (!db) return;
    const target = revisions.remember(db, address, id, view, checked);
    if (target) this.#queueAttachments(link, id, target);
  }

  #queueAttachments(link: Link, id: number, target: revisions.Revisions, only?: revisions.Log): void {
    const { address } = link;
    for (const log of [0, 1] as const) {
      if (!target[log] || (only !== undefined && log !== only)) continue;
      // Same prefix as the summary: an opened chat raises this task too. One page per turn.
      this.#enqueue(address, `thread/${id}/revise/${log}`, Priority.background, Effect.gen({ self: this }, function* () {
        const db = this.#core.data.of(address);
        if (!db || this.#links.get(address) !== link || !this.reachable(address)) return;
        const goal = revisions.goal(db, address, id)[log];
        const after = revisions.done(db, address, id)[log];
        if (after >= goal) return;
        const table = revisions.logs[log];
        const key = String(id);
        // No local copy: the channel's first normal read already includes the corrections.
        if (db.evicted(table, address, key) || !db.logEnds(table, address, key)) {
          revisions.apply(db, address, id, log, null, goal);
          return;
        }
        const topic = { topic: "thread", station: address, thread: id };
        const gen = this.#core.store.readGen(topic);
        const revision = db.rewriteOf(table, address, key);
        const path = `/threads/${id}/${log ? "letters" : "entries"}?revisedAfter=${after}&limit=${revisions.limit}`;
        const result = yield* Effect.result(this.requests.call(link.addr, "GET", path, null, { quiet: true, noHedge: true }));
        if (this.#links.get(address) !== link || this.#core.data.of(address) !== db ||
            this.#core.store.readGen(topic).authGen !== gen.authGen || result._tag === "Failure") return;
        const current = revisions.goal(db, address, id);
        if (current[log] !== goal || revisions.done(db, address, id)[log] !== after) return;
        if (db.rewriteOf(table, address, key) !== revision) return this.#queueAttachments(link, id, current, log);
        const page = revisions.page(result.success, id, log, after);
        if (!page) return;
        if (revisions.apply(db, address, id, log, page.items, page.through, page.last)) {
          link.changedThreads.add(id);
          this.summaryOf(address, id);
        }
        if (page.through < goal && revisions.done(db, address, id)[log] === page.through) this.#queueAttachments(link, id, current, log);
      }));
    }
  }

  #threadSummary(address: string, id: number): Effect.Effect<void, CoreError> {
    return this.#asked((read) => Effect.gen({ self: this }, function* () {
      const link = this.#links.get(address);
      if (!link) return;
      const ws = ofAddress(address);
      const readGen = this.#core.store.authGen.workspaceAuthGen(ws);
      const view = yield* Effect.result(this.requests.call(link.addr, "GET", `/threads/${id}`, null, { quiet: true }));
      if (this.#links.get(address) !== link || this.#core.store.authGen.workspaceAuthGen(ws) !== readGen) return;
      if (this.#retold.since(read, address).some(e =>
        (e.name === "attachment-check" && get(e.data, "thread") === id) || (e.name === "thread-removed" && get(e.data, "id") === id))) return;
      if (view._tag === "Success") {
        if (get(view.success, "id") !== id) return;
        this.putThread(address, view.success);
        const changed = link.changedThreads.delete(id);
        if (changed || revisions.any(revisions.versions(view.success))) this.#attachments(link, id, view.success, changed);
        this.#core.confirmWorkspaceAuth?.(ws, { topic: "thread", station: address, thread: id }, readGen);
      } else if (view.failure.status === 404) this.#threadGone(address, id);
      this.#retell(address, read);
    }));
  }

  /// One message of the live stream: transcript items into the records, steps and phase into the live view.
  #onLive(address: string, key: string, message: unknown): void {
    {
      const core = this.#core;
      const link = this.#links.get(address);
      if (!link) return;
      let view = link.lives.get(key);
      if (!view) {
        view = { steps: [], phase: null, rate: null, usage: null, loaded: false };
        link.lives.set(key, view);
      }
      const now = core.host.nowMs();
      const kind = str(get(message, "type")) ?? "";
      if (kind === "timeline") {
        const start = u64(get(message, "start")) ?? 0;
        const entries = (get(message, "entries") as unknown[] | undefined) ?? [];
        // How far it goes, said whether or not its items are taken here: what is held must reach it before the steps
        // in flight are shown after it (topics.ts `live`).
        view.told = start + entries.length;
        if (this.#transcriptLetGo(address, key)) {
          core.data.skipTranscript(address, key, start, view.told);
        } else {
          // Written anew from before what is held ends: what came after it goes. Past what is held (the latest page
          // only): it is put as it is, and the topic shows the run that ends the transcript.
          const held = core.data.logEnds("transcript", address, key);
          const top = held ? held.max + 1 : 0;
          this.channels.told(transcriptOf(address, key), entries.map((e, i) => [start + i, e] as [number, unknown]), start < top ? view.told - 1 : null);
          // Where it stands, told as a stream opens or as its usage changes (nothing of it): the device reads what it
          // lacks before there.
          if (entries.length === 0 && start > 0) this.channels.goesTo(transcriptOf(address, key), start - 1);
          view.usage = get(message, "usage") ?? null;
        }
      } else if (kind === "steps") {
        view.steps = ((get(message, "steps") as unknown[] | undefined) ?? []).slice();
        const phase = get(message, "phase");
        view.phase = phase === null || phase === undefined ? null : { phase: get(phase, "phase") ?? null, since: Math.round(now - (typeof get(phase, "elapsedMs") === "number" ? (get(phase, "elapsedMs") as number) : 0)) };
        view.loaded = true;
      } else if (kind === "clear") {
        Object.assign(view, { steps: [], phase: null, rate: 0 });
        if (link.rates.delete(key)) this.seen.touch(address, "rates");
      } else if (kind === "rate") {
        view.rate = u64(get(message, "tokensPerSecond")) ?? 0;
        const before = link.rates.get(key) ?? 0;
        if (view.rate > 0) link.rates.set(key, view.rate);
        else link.rates.delete(key);
        if (before !== view.rate) this.seen.touch(address, "rates");
      } else if (kind === "work") {
        // Whole each time: how long each task has run, as since when on this device's clock.
        view.tasks = ((get(message, "tasks") as unknown[] | undefined) ?? []).map((task) => ({ ...(task as object), since: Math.round(now - (typeof get(task, "elapsedMs") === "number" ? (get(task, "elapsedMs") as number) : 0)) }));
        view.plan = ((get(message, "plan") as unknown[] | undefined) ?? []).slice();
      } else if (kind === "step") {
        const event = get(message, "event");
        if (event !== undefined) {
          const span = core.data.logEnds("transcript", address, key);
          const held = span ? span.max + 1 : 0;
          // A step that ends is recorded after where the transcript goes now: as the station said it, not as far as
          // what is held here goes (behind it, or let go, what is held stays put and would keep the step forever).
          applyStep(view, event, now, Math.max(held, view.told ?? 0));
          // Those the transcript recorded since are let go; all that ended, where its transcript is not taken here
          // (its records come with the read that shows it).
          const letGo = this.#transcriptLetGo(address, key);
          view.steps = view.steps.filter((s) => (letGo ? get(s, "ended") !== true : stepShown(s, held)));
        }
      } else return;
      if (kind !== "clear") this.#core.sendTrace.onLive(address, key);
      this.onChange(address, "live", key);
    }
  }

  /// A session's transcript was read, or told as it stands: its history is loaded (`loaded`), what it holds what there is.
  /// `end`: how many entries the read said it has (none: it did not say).
  #transcriptKnown(link: Link, key: string, end: number | null = null): void {
    let view = link.lives.get(key);
    if (!view) link.lives.set(key, (view = { steps: [], phase: null, rate: null, usage: null, loaded: false }));
    this.#transcriptMisses.delete(`${link.address}\u0001${key}`);
    // Read, it goes no further than the station said it goes now, whatever its stream said before (written anew
    // shorter, a stream says nothing till it gains): the steps that ended past it have no record to wait there.
    // (not below what is held: a read the station answered before its stream said more may come after that)
    const span = this.#core.data.logEnds("transcript", link.address, key);
    const goes = end === null ? null : Math.max(end, span ? span.max + 1 : 0);
    const shorter = goes !== null && view.told !== undefined && view.told > goes;
    if (shorter) {
      view.told = goes;
      view.steps = view.steps.filter((s) => !(get(s, "ended") === true && typeof get(s, "held") === "number" && (get(s, "held") as number) > goes!));
    }
    if (view.loaded && view.failed === undefined && !shorter) return;
    view.loaded = true;
    delete view.failed;
    this.onChange(link.address, "live", key);
  }

  /// A read of a session's transcript failed: why, for its history to say, and read again after a while, less often each
  /// time it fails in a row, while its history is shown.
  #transcriptFailed(link: Link, key: string, error: CoreError): void {
    let view = link.lives.get(key);
    if (!view) link.lives.set(key, (view = { steps: [], phase: null, rate: null, usage: null, loaded: false }));
    if (view.failed !== error.message) {
      view.failed = error.message;
      this.onChange(link.address, "live", key);
    }
    const topic: Topic = { topic: "live", station: link.address, key };
    if (!this.#core.store.inUse(topic)) return;
    const miss = `${link.address}\u0001${key}`;
    // (one read again at a time: two that failed together wait as one)
    if (this.#transcriptAgain.has(miss)) return;
    this.#transcriptAgain.add(miss);
    const n = this.#transcriptMisses.get(miss) ?? 0;
    this.#transcriptMisses.set(miss, n + 1);
    // timer: retry after a failure, with a backoff
    const again = Effect.sleep(retryAfter(n)).pipe(
      Effect.andThen(Effect.sync(() => {
        this.#transcriptAgain.delete(miss);
        if (this.#core.store.inUse(topic)) this.channels.bring(transcriptOf(link.address, key), Priority.shown, "latest");
      })),
      Effect.onInterrupt(() => Effect.sync(() => this.#transcriptAgain.delete(miss))),
    );
    this.#core.runner.fork(again, link.scoped);
  }

  /// What the chat shows of a session at work (activity.ts), from its live view.
  activity(view: Record<string, unknown>, stations?: ReadonlyMap<string, string>): unknown {
    return historyActivity(view, stations, this.#core.host.utcOffsetMin(this.#core.host.nowMs()));
  }

  // ── writes ──

  /// An operation on a station: its request (its fallback where the station is from before it), and once it
  /// succeeded what it changed brought up to date — from its answer where it says, else read again — before it answers.
  perform(op: Request, ctx: SpanContext | null): Effect.Effect<unknown, CoreError> {
    return Effect.gen({ self: this }, function* () {
      const address = "station" in op.target ? op.target.station : "";
      const addr = StationAddr.parse(address);
      if (op.method === "POST" && op.path === "/updates/all") return yield* this.#updateAll(addr, ctx);
      let current: Request = op;
      // A tab opened by the id made here: listed at once (a view of it waits for the station), until the station lists
      // it as it makes it, or refuses it.
      const tab = op.effect.kind === "tab" ? op.effect.screen : null;
      if (tab !== null) this.#tabOpening(address, tab, true);
      for (;;) {
        const readGen = this.#core.store.authGen.workspaceAuthGen(ofAddress(address));
        const result = yield* Effect.result(this.requests.call(addr, current.method, current.path, current.body, { ctx }));
        if (tab !== null) {
          if (result._tag === "Success") yield* Effect.ignore(this.readScreens(address));
          this.#tabOpening(address, tab, false);
        }
        if (result._tag === "Failure") {
          if (result.failure.status === 404 && current.fallback) {
            current = current.fallback;
            continue;
          }
          // A file of the memory changed since it was read (`memory.put`'s 409): the memory read again, so the page
          // offering to read it again has the newer version, the station telling nothing of it otherwise.
          if (result.failure.status === 409 && current.effect.kind === "memory") yield* Effect.ignore(this.afterWrite(address, current.effect, null, readGen));
          if (result.failure.status === 409 && current.path === "/copies/settings") {
            const expected = get(current.body, "expectedS3Version");
            const cleanupConfirmation = result.failure.coded?.key === "station.refused.copies.cleanupPending" && !!result.failure.forceToken;
            if (get(current.body, "forceRemovePending") === true || (typeof expected === "string" && expected !== "" && !cleanupConfirmation)) {
              this.#core.runner.fork(this.afterWrite(address, current.effect, null, readGen), this.#links.get(address)?.scoped);
            }
          }
          return yield* Effect.fail(result.failure);
        }
        yield* this.afterWrite(address, current.effect, result.success, readGen);
        return result.success;
      }
    });
  }

  /// Clears cached protected memory (`presets`, `jobLog`, `screens`, `terminals`) and optimistic `#openingTabs`
  /// for stations matching `ws` (or all stations when `ws === null`).
  clearProtectedMemory(ws: string | null): void {
    if (ws === null) this.requests.etagCache.clear();
    else this.requests.etagCache.deleteWhere((k) => k.startsWith(`${ws}/`));
    const protectedPrefixes = [PRESETS, LOG_KEY, "screens", "terminals"] as const;
    // Best-effort persisted cleanup for writable DBs (ephemeral keys never read/write keeper; screens/terminals require current-gen confirmation).
    this.#core.data.clearStationMemory(ws, protectedPrefixes);
    for (const addr of [...this.#openingTabs.keys()]) {
      if (ws === null || ofAddress(addr) === ws) this.#openingTabs.delete(addr);
    }
    for (const addr of [...this.#screensWithOpening.keys()]) {
      if (ws === null || ofAddress(addr) === ws) this.#screensWithOpening.delete(addr);
    }
    for (const addr of [...this.#screensDeniedGen.keys()]) {
      if (ws === null || ofAddress(addr) === ws) this.#screensDeniedGen.delete(addr);
    }
    for (const addr of [...this.#terminalsDeniedGen.keys()]) {
      if (ws === null || ofAddress(addr) === ws) this.#terminalsDeniedGen.delete(addr);
    }
    for (const link of this.#links.values()) {
      const address = link.addr.toString();
      if (ws !== null && ofAddress(address) !== ws) continue;
      const presetsKey = topicKey({ topic: "presets", station: address });
      link.memory.deletePrefix(PRESETS);
      link.memory.deletePrefix(LOG_KEY);
      // Use clearKey for screens/terminals so #looked stays set and read-only DBs cannot lazy-reload pre-boundary rows.
      link.memory.clearKey("screens");
      link.memory.clearKey("terminals");
      this.#nextSeq(this.#screensSeq, address);
      this.#nextSeq(this.#terminalsSeq, address);
      this.#nextSeq(this.#screensConfirmSeq, address);
      this.#nextSeq(this.#terminalsConfirmSeq, address);
      link.errors.delete(presetsKey);
      for (const k of [...link.errors.keys()]) {
        const parsed = parseJson(k);
        if (isObject(parsed) && parsed.topic === "jobLog") link.errors.delete(k);
      }
      this.onChange(address, "screens");
      this.onChange(address, "terminals");
    }
  }

  /// Re-enqueues currently in-use protected topics (`screens`, `terminals`, `presets`, `jobLog`) on reachable stations
  /// of `ws` (or all workspaces when `ws === null`) after any auth boundary so non-downgrade transitions recover immediately.
  #refetchProtectedInUse(ws: string | null): void {
    for (const link of this.#links.values()) {
      const address = link.addr.toString();
      const linkWs = ofAddress(address);
      if (ws !== null && linkWs !== ws) continue;
      if (!this.reachable(address)) continue;
      const gen = this.#core.store.authGen.workspaceAuthGen(linkWs);
      for (const t of this.#core.store.liveTopics()) {
        if (t.station !== address || !this.#core.store.inUse(t)) continue;
        switch (t.topic) {
          case "screens":
            this.#enqueue(address, `screens/${gen}`, Priority.shown, this.#screens(address));
            break;
          case "terminals":
            this.#enqueue(address, `terminals/${gen}`, Priority.shown, this.#terminals(address));
            break;
          case "presets":
            this.#enqueue(address, this.#presetsQueueKey(address), Priority.shown, this.#presets(address));
            break;
          case "jobLog":
            if (typeof t.job === "string" && typeof t.lines === "number") {
              this.readLog(address, t.job, t.lines);
            }
            break;
        }
      }
    }
  }

  /// Proactively re-reads `overview`, `chatRows`, `sessions`, `threads`, and all currently active
  /// held station topics (`jobs`, `archivedRows`, `stationUsage`, `session`, `thread`, `drive`,
  /// `slackApp`, `job`, `presets`, `jobLog`) on all reachable stations of `ws` after a downgrade/safe-mode boundary so UI
  /// recovers without requiring a link reconnect.
  refreshWorkspace(ws: string): void {
    this.clearProtectedMemory(ws);
    for (const link of this.#links.values()) {
      const address = link.addr.toString();
      if (ofAddress(address) !== ws || !this.reachable(address)) continue;
      // Rebuild active SSE stream under the new workspaceAuthGen (keeping handover so it doesn't trigger cold-connect side effects).
      this.openEvents(address, true, true);
      this.#enqueue(address, "overview", Priority.shown, this.#read(address, { topic: "overview", station: address }, "/overview"));
      this.#enqueue(address, "shared", Priority.shown, this.#sharedWhole(address, null, undefined, 0, true));
      this.#enqueue(address, "sessions", Priority.shown, this.#read(address, { topic: "sessions", station: address }, "/sessions"));
      this.#enqueue(address, "threads", Priority.shown, this.#read(address, { topic: "threads", station: address }, THREADS));
      for (const t of this.#core.store.liveTopics()) {
        if (t.station !== address) continue;
        switch (t.topic) {
          case "jobs":
            this.#enqueue(address, "jobs", Priority.shown, this.#read(address, t, JOBS));
            break;
          case "archivedRows":
            link.archivedCurrent = false;
            link.archivedFloor = null;
            if (this.#core.store.inUse(t)) this.#enqueueArchived(address, "archived", Priority.shown, this.#archived(address));
            break;
          case "stationUsage":
            link.usageCurrent = false;
            link.usageFrom = null;
            link.usageForceWhole = true;
            this.#core.data.of(address)?.clearSyncTag(address, "usage");
            this.usageShown(address);
            break;
          case "session":
            if (typeof t.key === "string" && t.key.length > 0) {
              this.#enqueue(address, `session/${t.key}`, Priority.shown, this.#session(address, t.key));
            }
            break;
          case "thread":
            if (typeof t.thread === "number") {
              this.#enqueue(address, `thread/${t.thread}`, Priority.shown, this.#threadSummary(address, t.thread));
            }
            break;
          case "drive":
            if (typeof t.root === "string" && typeof t.path === "string") {
              this.#enqueue(address, `drive/${t.root}/${t.path}`, Priority.shown, this.#drive(address, t.root, t.path));
            }
            break;
          case "slackApp":
            if (typeof t.connect === "string" && t.connect.length > 0) {
              this.#enqueue(address, `slackApp/${t.connect}`, Priority.shown, this.#read(address, t, `/connects/${encode(t.connect)}/slack-app`));
            }
            break;
          case "job":
            if (typeof t.id === "string" && t.id.length > 0) {
              this.#enqueue(address, `job/${t.id}`, Priority.shown, this.#read(address, t, `/jobs/${encode(t.id)}`));
            }
            break;
          case "presets": {
            this.#enqueue(address, this.#presetsQueueKey(address), Priority.shown, this.#presets(address));
            break;
          }
          case "jobLog":
            if (typeof t.job === "string" && typeof t.lines === "number") {
              this.readLog(address, t.job, t.lines);
            }
            break;
          case "screens": {
            const gen = this.#core.store.authGen.workspaceAuthGen(ws);
            this.#enqueue(address, `screens/${gen}`, Priority.shown, this.#screens(address));
            break;
          }
          case "terminals": {
            const gen = this.#core.store.authGen.workspaceAuthGen(ws);
            this.#enqueue(address, `terminals/${gen}`, Priority.shown, this.#terminals(address));
            break;
          }
        }
      }
    }
  }

  /// Read once after the station accepts a move. Retries follow the same path as every other overview read.
  overviewNow(address: string): Effect.Effect<void, CoreError> {
    return this.#read(address, { topic: "overview", station: address }, "/overview");
  }

  /// Brings what a successful write changed up to date before it answers.
  afterWrite(address: string, effect: OpEffect, answer: unknown, readGen: number): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      const reads: [string, Effect.Effect<void, CoreError>][] = [];
      const read = (what: string, topic: Topic, path: string) => reads.push([what, this.#read(address, topic, path)]);
      // Another station the write changed (`overview`'s `also`): its overview read beside, never failing the write.
      let also: string | null = null;
      const rows = () => reads.push(["chats", this.#chats(address)]);
      // The archive: read again before the call answers only while a page shows it, else marked to be (#archivedChanged).
      const archived = () => {
        const link = this.#links.get(address);
        if (link) {
          link.archivedCurrent = false;
          link.archivedFloor = null;
        }
        if (this.#core.store.inUse({ topic: "archivedRows", station: address })) reads.push(["archived", this.#archived(address)]);
      };
      switch (effect.kind) {
        case "none":
        // (its list read before it answered: perform's)
        case "tab":
          return;
        // A screen closed, a view of one ended: gone from what is held of the station's screens at once (its station
        // tells its list as it goes, `screens` on its stream).
        case "screenGone":
          if (readGen !== this.#core.store.authGen.workspaceAuthGen(ofAddress(address))) return;
          this.#screensWithout(address, effect.screen, effect.view, readGen);
          return;
        case "session": {
          if (effect.key !== null) reads.push([`session/${effect.key}`, this.#session(address, effect.key)]);
          read("sessions", { topic: "sessions", station: address }, "/sessions");
          rows();
          archived();
          const thread = get(answer, "thread");
          if (isObject(thread)) this.putThread(address, thread);
          break;
        }
        // Its process warmed, stopped or let go: its own detail before the call answers; the lists that show it (its
        // summary, its chat's row, the overview's counts) its station tells as they change. Read whole again, they were
        // most of what warming a chat as it opened cost on a slow link.
        case "process":
          if (effect.key !== "") reads.push([`session/${effect.key}`, this.#session(address, effect.key)]);
          break;
        case "thread": {
          let rowsRead = false;
          if (get(answer, "surface") !== undefined) {
            this.putThread(address, answer);
            rowsRead = true;
          } else {
            const thread = u64(get(answer, "thread"));
            const n = u64(get(answer, "n"));
            if (thread !== null && n !== null) this.putRead(address, thread, n);
          }
          if (get(answer, "dismissed") !== undefined) rowsRead = true;
          if (rowsRead || effect.archived) rows();
          if (effect.archived) archived();
          break;
        }
        case "connect":
          read("overview", { topic: "overview", station: address }, "/overview");
          read("sessions", { topic: "sessions", station: address }, "/sessions");
          if (effect.id !== null) read(`slackApp/${effect.id}`, { topic: "slackApp", station: address, connect: effect.id }, `/connects/${encode(effect.id)}/slack-app`);
          break;
        case "overview":
          read("overview", { topic: "overview", station: address }, "/overview");
          if (effect.also !== undefined && effect.also !== address) also = effect.also;
          break;
        case "slack":
          read("overview", { topic: "overview", station: address }, "/overview");
          for (const id of this.#slackConnects(address)) read(`slackApp/${id}`, { topic: "slackApp", station: address, connect: id }, `/connects/${encode(id)}/slack-app`);
          break;
        case "job":
          if (get(answer, "id") !== undefined && get(answer, "state") !== undefined) this.onJob(address, answer, readGen);
          break;
        // What the agents' memory says of it changed (a skill shared or no longer): read again where it is shown or held.
        case "memory":
          if (this.#core.store.inUse({ topic: "memory", station: address }) || this.#links.get(address)?.memory.has(MEMORY)) reads.push(["memory", this.#memory(address)]);
          break;
        case "presets":
          reads.push([this.#presetsQueueKey(address), this.#presets(address)]);
          break;
        // A move or a move back asked: what it stands at read again where shown (its station tells the rest as it goes).
        case "move":
          this.#movesShown(address);
          break;
        case "identity":
          read("overview", { topic: "overview", station: address }, "/overview");
          rows();
          break;
        // A login started, cancelled or given its callback: as it is now, at once (its station tells the rest).
        case "machineLogins":
          this.putMachineLogin(address, isObject(get(answer, "login")) ? get(answer, "login") : answer);
          break;
        // A sign-in for a new profile started, given its code or dropped: as the station answered, at once, until its
        // overview says as much (a dropped one's answer has no job: let go).
        case "login": {
          const id = effect.id ?? str(get(answer, "id"));
          if (id !== null) this.#core.data.stepLogin(address, id, get(answer, "job"), effect.from);
          break;
        }
        // The folders a change of the drive was in: read again where they are held or shown.
        case "drive":
          for (const path of new Set(effect.paths)) {
            const topic = { topic: "drive", station: address, root: effect.root, path };
            if (this.#core.store.inUse(topic) || this.#core.data.shared(topic) !== undefined) reads.push([`drive/${effect.root}/${path}`, this.#drive(address, effect.root, path)]);
          }
          break;
      }
      // Profile and connect edits answer the overview as it is now (the Feishu routes beside what they made, as
      // `overview`).
      const told = get(answer, "connects") !== undefined && get(answer, "profiles") !== undefined ? answer : get(get(answer, "overview"), "connects") !== undefined && get(get(answer, "overview"), "profiles") !== undefined ? get(answer, "overview") : undefined;
      if (told !== undefined) {
        const ws = ofAddress(address);
        if (this.#core.store.authGen.workspaceAuthGen(ws) === readGen) {
          const ovLink = this.#links.get(address);
          if (ovLink) ovLink.overviewDirtyGen++;
          const t = { topic: "overview", station: address };
          this.#core.data.set(t, told);
          this.#core.confirmWorkspaceAuth?.(ws, t, readGen);
          reads.splice(0, reads.length, ...reads.filter(([what]) => what !== "overview"));
        }
      }
      const asked = reads.map(([what, work]) => Effect.ignore(this.ask(address, what, work), { log: "Unhandled", message: "station read" }));
      if (also !== null) {
        const other = also;
        asked.push(Effect.ignore(this.ask(other, "overview", this.#read(other, { topic: "overview", station: other }, "/overview")), { log: "Unhandled", message: "station read" }));
      }
      yield* Effect.all(asked, { concurrency: "unbounded", discard: true });
    });
  }

  /// Runtimes first, the station last: one at a time, each awaited to its end: the overview as the station's events
  /// tell it (its updates' progress is pushed as it goes, as the pages see it), never asked again on a timer.
  #updateAll(addr: StationAddr, ctx: SpanContext | null): Effect.Effect<unknown, CoreError> {
    const topic: Topic = { topic: "overview", station: addr.toString() };
    // (each change of the overview counted, and whoever waits for the next woken: held from the first update to the end)
    let changes = 0;
    let next: Deferred.Deferred<void> | null = null;
    let watch: { drop(): void } | null = null;
    // A replacement may arrive while runtimes update. A late reply cannot put the station back in this batch.
    const replacement = (v: unknown) => get(v, "id") === "station" && get(v, "overridden") === true;
    let skipStation = false;
    const observe = (updates: unknown) => {
      if (Array.isArray(updates) && updates.some(replacement)) skipStation = true;
    };
    const changed = () => {
      observe(get(this.#core.data.get(topic), "updates"));
      changes++;
      if (next) Deferred.doneUnsafe(next, Exit.void);
    };
    return Effect.gen({ self: this }, function* () {
      const address = addr.toString();
      watch = this.#core.store.watch(topic, changed);
      const overview = yield* this.requests.call(addr, "GET", "/overview", null, { ctx });
      const updates = get(overview, "updates");
      if (!Array.isArray(updates)) return yield* Effect.fail(CoreError.invalid(t("station.core.updatesUnsupported")));
      if (updates.some((v) => get(v, "state") === "updating")) return yield* Effect.fail(CoreError.invalid(t("station.core.updateBusy")));
      const selected = updates.filter((v) =>
        get(v, "installed") === true && get(v, "updatable") === true &&
        !replacement(v) &&
        (get(v, "newer") === true || get(v, "downgrade") === true || get(v, "state") === "failed")
      );
      // A stable sort: the station last.
      selected.sort((a, b) => Number(get(a, "id") === "station") - Number(get(b, "id") === "station"));
      let answer: unknown = updates;
      for (const item of selected) {
        const id = str(get(item, "id"));
        if (id === null) return yield* Effect.fail(CoreError.invalid(t("station.core.noSoftwareId")));
        if (id === "station" && skipStation) break;
        const updateReadGen = this.#core.store.authGen.workspaceAuthGen(ofAddress(address));
        answer = yield* this.requests.call(addr, "POST", "/updates", { id }, { ctx });
        observe(answer);
        yield* this.afterWrite(address, { kind: "overview" }, answer, updateReadGen);
        if (id === "station") break;
        const deadline = this.#core.host.nowMs() + 15 * 60_000;
        let seen = changes;
        for (;;) {
          const status = Array.isArray(answer) ? answer.find((v) => get(v, "id") === id) : undefined;
          if (status === undefined) return yield* Effect.fail(CoreError.invalid(t("station.core.progressUnreadable")));
          if (get(status, "state") === "failed") {
            const name = str(get(item, "name")) ?? id;
            const message = str(get(status, "message")) ?? t("station.core.retryInDetails");
            return yield* Effect.fail(CoreError.invalid(t("station.core.updateFailed", { name, error: message })));
          }
          if (get(status, "state") !== "updating") break;
          const left = deadline - this.#core.host.nowMs();
          if (left <= 0) return yield* Effect.fail(CoreError.invalid(t("station.core.updateUnfinished")));
          // (the next change the station tells, unless one came since this one was looked at)
          if (changes === seen) {
            next = Deferred.makeUnsafe<void>();
            yield* Effect.raceFirst(Deferred.await(next), Effect.sleep(left));
            next = null;
          }
          seen = changes;
          answer = get(this.#core.data.get(topic), "updates") ?? answer;
        }
      }
      return answer;
    }).pipe(Effect.ensuring(Effect.sync(() => watch?.drop())));
  }

  sleeping(address: string): boolean {
    return this.requests.wire.sleeping?.(StationAddr.parse(address)) === true;
  }

  /// A person's message into a thread; answers its entry number as the station takes it.
  post(address: string, thread: number, message: unknown, ctx: SpanContext | null, idempotency?: string): Effect.Effect<number, CoreError> {
    return Effect.gen({ self: this }, function* () {
      const addr = StationAddr.parse(address);
      const headers: [string, string][] = idempotency ? [[IDEMPOTENCY_KEY, idempotency]] : [];
      const answer = yield* this.requests.call(addr, "POST", `/threads/${thread}/messages`, message, { ctx, headers });
      const n = u64(get(answer, "n"));
      if (n === null) return yield* Effect.fail(new CoreError("bad_response", t("station.core.noMessageNumber")));
      // Sent: the station has it. The thread goes that far now, and its entry comes as anything said in it does (its
      // stream tells it; else it is read once the burst is over), not waited on here.
      this.channels.goesTo(entriesOf(address, thread), n);
      return n;
    });
  }

  /// Records how far the viewer has read a thread; nothing is sent when it is read that far already.
  read(address: string, thread: number, n: number, ctx: SpanContext | null): Effect.Effect<void, CoreError> {
    // (a chat its station said went to another: read there, views/moved.ts)
    const now = this.#core.data.chatNow(address, { thread });
    if (now !== null && now.thread !== null) return this.read(now.station, now.thread, n, ctx);
    return Effect.gen({ self: this }, function* () {
      const key = `${address}\u0001${thread}`;
      const position = this.readPosition(address, thread);
      // (read so far as the station has it: not as far as a read held here that it has not taken yet)
      const held = this.#heldReads.get(key);
      if (position !== null && position >= n && !(held !== undefined && held >= n)) return;
      // Held read here as it is asked, not once the station answers: the list's row and its workspace's mark were
      // unread for that round trip, and read again after it (2026-11-08). The station's next summary says otherwise
      // if it does not take it, and the read is asked again (attend.ts `failed`).
      this.#heldReads.set(key, Math.max(held ?? 0, n));
      this.putRead(address, thread, n);
      const answer = yield* this.requests.call(StationAddr.parse(address), "PUT", `/threads/${thread}/read`, { n }, { ctx });
      if ((this.#heldReads.get(key) ?? 0) <= n) this.#heldReads.delete(key);
      this.putRead(address, thread, u64(get(answer, "n")) ?? n);
    });
  }

  /// How far the viewer has read a thread. A shared sidebar uses the viewer's marks, which may be behind an optimistic
  /// thread summary after an interrupted write and a restart: a read is not confirmed past either of them.
  readPosition(address: string, thread: number): number | null {
    const position = this.#core.data.readPosition(address, thread);
    const link = this.#links.get(address);
    const hasShared = link?.sharedThreads.has(thread) || (link !== undefined && link.sidecarIds.size > 0 && (this.#core.data.chatOfThread(address, thread) !== undefined || this.#core.data.chatsOfOriginThread(address, thread).length > 0));
    if (position === null || !hasShared || link?.own == null) return position;
    return Math.min(position, link.own.reads.get(thread) ?? 0);
  }

  /// Uploads, files, previews (station/transport.rs), by address.
  upload(address: string, name: string, bytes: Uint8Array, ctx: SpanContext | null) {
    return Effect.flatMap(Effect.try({ try: () => StationAddr.parse(address), catch: asCoreError }), (addr) => this.requests.upload(addr, name, bytes, ctx));
  }

  /// A station's error as this module says one.
  static error(status: number, data: unknown): CoreError {
    return httpError(status, data);
  }

  /// The body of a reply, whole (for those who hold a reply).
  static body = readAll;

  /// Lets go of every link (the core closes).
  close(): void {
    this.#cancelFreshDeadline();
    this.#chatPeekVersion.clear();
    this.requests.etagCache.clear();
    this.reconnectBgSlots.forgetWhere(() => true);
    this.#reconnectBgToken.clear();
    this.#archiveWaiting.clear();
    this.#archiveSlotToken.clear();
    this.archiveSlots.forgetWhere(() => true);
    this.relays.close();
    this.#links.close();
  }

  /// A link scope's fibers are interrupted with it.
  static scope = Scope;
  static exit = Exit;
  static join = join;
}

/// Synthesizes a minimal raw chat row from `GET /sessions/<key>?turns=0&jobs=now` when an older station ignores
/// `archived=1` on scoped `GET /chats?archived=1&session=<key>`, so archived hover previews work without upgrading.
function chatRowFromSession(detail: unknown, fallbackKey: string): Record<string, any> | null {
  if (!isObject(detail) || !isObject(detail.session)) return null;
  const s = detail.session as Record<string, any>;
  const id = typeof s.key === "string" && s.key !== "" ? s.key : fallbackKey;
  const threads = Array.isArray(detail.threads) ? (detail.threads as Record<string, any>[]) : [];
  const own = threads.find((t) => isObject(t) && (t.surface === "chat" || t.surface === "stillfail" || t.surface === "ember")) ?? threads[0];
  const lm = isObject(own?.lastMessage) ? (own.lastMessage as Record<string, any>) : null;
  let last: Record<string, any> | null = null;
  if (lm !== null) {
    const text0 = typeof lm.text === "string" ? lm.text.trim() : "";
    const quotedOnly = text0 === "" && Array.isArray(lm.quotes) && lm.quotes.length > 0;
    last = {
      seq: typeof lm.seq === "number" ? lm.seq : 0,
      authorKind: lm.authorKind ?? "agent",
      author: lm.author ?? id,
      authorName: lm.authorName ?? "",
      text: typeof lm.text === "string" ? text0.slice(0, 200) : null,
      createdAt: typeof lm.createdAt === "number" ? lm.createdAt : 0,
      ...(quotedOnly ? { quotedOnly: true } : {}),
    };
  }
  const named = isObject(own)
    ? { thread: own, firstText: typeof own.firstText === "string" ? own.firstText : null, channelName: typeof own.channelName === "string" ? own.channelName : null }
    : undefined;
  const title = typeof own?.title === "string" && own.title.trim() !== ""
    ? own.title.trim()
    : typeof own?.autoTitle === "string" && own.autoTitle.trim() !== ""
      ? own.autoTitle.trim()
      : typeof s.title === "string" && s.title.trim() !== ""
        ? s.title.trim()
        : "";
  const lastActiveAt = Math.max(
    typeof s.lastActiveAt === "number" ? s.lastActiveAt : 0,
    typeof lm?.createdAt === "number" ? lm.createdAt : 0,
    typeof own?.createdAt === "number" ? own.createdAt : 0,
  );
  const archived = (s.archivedAt !== null && s.archivedAt !== undefined)
    ? { at: s.archivedAt, by: s.archivedBy ?? "manual", alone: false }
    : (own?.hiddenAt !== null && own?.hiddenAt !== undefined)
      ? { at: own.hiddenAt, by: own.hiddenBy ?? "manual", alone: false }
      : undefined;
  const agent = {
    key: id,
    runtime: typeof s.runtime === "string" ? s.runtime : "claude",
    model: s.model ?? null,
    effort: s.effort ?? null,
    process: typeof s.process === "string" ? s.process : "cold",
    pending: typeof s.pending === "number" ? s.pending : 0,
    lastTurn: s.lastTurn ?? null,
  };
  return {
    id,
    session: id,
    ...(typeof own?.id === "number" ? { thread: own.id } : {}),
    title,
    ...(named !== undefined ? { named } : {}),
    agents: [agent],
    last,
    unread: false,
    lastActiveAt,
    ...(archived !== undefined ? { archived } : {}),
    ...(own?.creator !== undefined ? { creator: own.creator } : s.creator !== undefined ? { creator: s.creator } : {}),
    ...(Array.isArray(own?.people) ? { people: own.people } : {}),
  };
}

/// Synthesizes a `ChatRow` for `chatPeek` from a legacy `GET /threads/<id>` response when an older station ignored
/// `archived=1` on scoped `/chats?archived=1&thread=<id>`.
function chatRowFromThread(view: unknown, threadId: number, fallbackKey: string): Record<string, any> | null {
  if (!isObject(view)) return null;
  const id = typeof view.home === "string" && view.home !== "" ? view.home : fallbackKey;
  const lm = isObject(view.lastMessage) ? (view.lastMessage as Record<string, any>) : null;
  let last: Record<string, any> | null = null;
  if (lm !== null) {
    const text0 = typeof lm.text === "string" ? lm.text.trim() : "";
    const quotedOnly = text0 === "" && Array.isArray(lm.quotes) && lm.quotes.length > 0;
    last = {
      seq: typeof lm.seq === "number" ? lm.seq : 0,
      authorKind: lm.authorKind ?? "agent",
      author: lm.author ?? id,
      authorName: lm.authorName ?? "",
      text: typeof lm.text === "string" ? text0.slice(0, 200) : null,
      createdAt: typeof lm.createdAt === "number" ? lm.createdAt : 0,
      ...(quotedOnly ? { quotedOnly: true } : {}),
    };
  }
  const title = typeof view.title === "string" && view.title.trim() !== ""
    ? view.title.trim()
    : typeof view.autoTitle === "string" && view.autoTitle.trim() !== ""
      ? view.autoTitle.trim()
      : "";
  const lastActiveAt = Math.max(
    typeof lm?.createdAt === "number" ? lm.createdAt : 0,
    typeof view.createdAt === "number" ? view.createdAt : 0,
  );
  const archived = (view.hiddenAt !== null && view.hiddenAt !== undefined)
    ? { at: view.hiddenAt, by: view.hiddenBy ?? "manual", alone: false }
    : undefined;
  return {
    id,
    ...(typeof view.home === "string" && view.home !== "" ? { session: view.home } : {}),
    thread: typeof view.id === "number" ? view.id : threadId,
    title,
    agents: Array.isArray(view.agents) ? view.agents : [],
    last,
    unread: false,
    lastActiveAt,
    ...(archived !== undefined ? { archived } : {}),
    ...(view.creator !== undefined ? { creator: view.creator } : {}),
    ...(Array.isArray(view.people) ? { people: view.people } : {}),
  };
}
