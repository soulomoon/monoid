// The station topics (Topics), read from what the sync holds (rule 6): the data center's records,
// a thread's or a transcript's items, and what a link holds beyond them (its state, the sessions at work, host samples,
// jobs' logs). A topic subscribed makes what it shows more urgent in the sync; it never asks for anything itself. A
// thread's window and a transcript's page are the topic's own state: where the reader is.
import { Deferred, Effect, Fiber } from "effect";
import type { Inner } from "../core.ts";
import { membersOf } from "../db/account.ts";
import { CoreError } from "../error.ts";
import { nOf } from "../entries.ts";
import { beginsItem } from "../history.ts";
import { t } from "../i18n.ts";
import { topicKey, topicStation, type Topic } from "../protocol.ts";
import { terms } from "../refs.ts";
import type { Owner } from "../core/routing.ts";
import type { Value } from "../store.ts";
import { Priority } from "../sync/scheduler.ts";
import { equal, get, isObject, parseJson } from "../util.ts";
import { ofAddress } from "../workspace.ts";
import { StationAddr } from "./addr.ts";
import { PAGE, TRANSCRIPT_PAGE, entriesOf, lettersOf, transcriptOf } from "./channel-kinds.ts";
import { type StationsSync, retryAfter, stepShown } from "./sync.ts";
import type { LinkNet } from "./wire.ts";
import { screenCard, screensChanged, screensView } from "../screens.ts";
import { terminalCard, terminalsChanged, terminalsView } from "../terminals.ts";
import { isStationAuthor } from "../titles.ts";
import { down, downWords, isLetter, members } from "../views/views.ts";
import { type Link, MEMORY, chatPeekKey, filePeekKey, linkPreviewKey, logKey, messagePeekKey, workloadKey } from "./link.ts";
import * as logins from "./machine-logins.ts";
import { laterSleep } from "../runtime.ts";
import { timed } from "../spent.ts";
import * as looks from "../looks.ts";
import { freeText, moveShown, moveWhy } from "../move.ts";

/// A chat shows a window of its thread's entries: at most this many of what it shows (shownTo).
export const WINDOW = 3 * PAGE;
/// How many entries a message found is to have on either side of it in the window, for the window to be left as it is.
const AROUND = 10;

/// What a chat's message takes at least on its page, in rows of the least a message takes (a folded notice's 38 pt, what
/// the page's `chat.window` rows are counted in): never more than it takes at the chat's widest (760 pt, about 100
/// characters a line). A notice is folded to its one line; a message's text, each line of it past its first and each
/// 100 characters a line wraps at, takes a line of words (about 22 pt, 0.55 of a row: blank lines and paragraphs' room
/// not counted, below what they take); its files at least two rows; six rows at most, as one message alone never
/// holds a screen open past what shows.
export function entryMinRows(e: Record<string, unknown>): number {
  if (isObject(e.notice) || isStationAuthor(typeof e.authorKind === "string" ? e.authorKind : "")) return 1;
  const text = typeof e.text === "string" ? e.text : "";
  let lines = 0;
  for (const line of text.split("\n")) {
    const length = line.trim().length;
    if (length > 0) lines += 1 + Math.floor(length / 100);
  }
  const extra = Math.floor(Math.max(0, lines - 1) * 0.55);
  const files = Array.isArray(e.attachments) && e.attachments.length > 0 ? 2 : 0;
  return Math.min(1 + extra + files, 6);
}

/// The fewest messages a chat opens on by what they take (`#firstShown` weighed): a screen of them however long.
const FIRST_SHOWN_FEWEST = 6;
/// How often a station's connection is sampled while its card shows it, and how many samples are kept.
export const NET_EVERY_MS = 2_000;
const NET_KEPT = 30;

/// Packets sent and lost between two samples, on the way in use: none counted across a change of way (or of
/// connection), whose counts are another way's.
export function packetsSince(was: LinkNet["packets"], now: LinkNet["packets"]): { sent: number; lost: number } {
  if (was === null || now === null || was.path !== now.path || now.sent < was.sent || now.lost < was.lost) return { sent: 0, lost: 0 };
  return { sent: now.sent - was.sent, lost: now.lost - was.lost };
}

const STATION_TOPICS = new Set(["link", "overview", "sessions", "host", "hostLive", "net", "way", "threads", "chatRows", "jobs", "archivedRows", "stationUsage", "stationWorkload", "stationRates", "stationResources", "session", "live", "thread", "letters", "slackApp", "jobLog", "job", "drive", "screens", "terminals", "screenCard", "terminalCard", "machineLogins", "machineLogin", "machineLoginScreen", "stationSearch", "memory", "presets", "profilePace", "stationMove", "linkPreview", "filePeek", "messagePeek", "chatPeek"]);

const u64 = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null);

/// Where a chat was left (`chat.place`).
export type LeftAt = { at: number; offset: number | null };

/// A thread topic's window: entries `first ..= last` (`last` null: up to the end as it grows), opened `at` an entry.
type Window = { first: number; last: number | null; at: number | null; atOffset: number | null; caught: number };

export function placeKey(station: string, thread: number): string {
  return `place/${station}/${thread}`;
}

/// The station topics made from how its link is (up, down, why): made again as it changes.
const LINKED = new Set(["link", "live", "stationRates", "stationWorkload", "screens", "terminals", "screenCard", "terminalCard", "drive", "presets", "profilePace", "memory", "stationMove", "linkPreview", "filePeek", "messagePeek", "chatPeek", "job", "machineLogins", "machineLogin"]);

export class StationTopics implements Owner {
  readonly #core: Inner;
  readonly #sync: StationsSync;
  /// Each open thread topic's window.
  readonly #windows = new Map<string, Window>();
  /// Each live topic's first item shown (history.older moves it back).
  readonly #firsts = new Map<string, number>();
  /// Each live topic's last frozen timeline slice, reused across pure steps/phase/usage/rate flushes when the
  /// transcript log has not changed (`logPutSince`), avoiding O(N) `logRange` rebuilds and unlocking O(1) memoization
  /// in `history.ts` `pageOf` and `activity`.
  readonly #liveTimelines = new Map<string, { db: unknown; rev: number; first: number; end: number; from: number; timeline: readonly unknown[] }>();
  /// Each live topic's page before what it shows, while it is read or after its read failed (why, and how many times in a
  /// row): asked for once at a time, and not again till a while after a failure, the history saying which.
  readonly #olders = new Map<string, { reading: boolean; failed: string | null; misses: number }>();
  /// Each open `letters` topic: how far its chat went when all of it was last asked for.
  readonly #wholes = new Map<string, number>();
  /// What each topic shown makes urgent in the sync now (`#urgent`), as it was last said to the scheduler.
  readonly #raised = new Map<string, string>();
  /// Where chats were left (`chat.place`), as told this run or read from the database.
  readonly #places = new Map<string, LeftAt | null>();
  /// The chats whose place cores before kept in the host's storage was looked for this run.
  readonly #oldPlaces = new Set<string>();
  /// The thread topics whose window's entries are being read to open it (#thread): asked once while it reads, again
  /// once it ended (a stream back says to read it again).
  readonly #bringing = new Set<string>();
  /// Entries told as they were said (an event), by thread: they come in with a motion; the rest is caught up on.
  readonly told = new Map<string, Set<number>>();
  /// What runs for a topic while it is started (a drive folder kept as it is), by topic.
  readonly #samplers = new Map<string, Fiber.Fiber<void, never>>();
  /// Each station's connection sampler, while its `net` or `way` is started (which of the two are).
  readonly #sampling = new Map<string, { fiber: Fiber.Fiber<void, never>; by: Set<string>; sample: () => void }>();
  /// The stations sampled this run (a reading of each is in its link's memory: its `net`), and how each is reached by
  /// its reading (its `way`).
  readonly #sampled = new Set<string>();
  readonly #ways = new Map<string, unknown>();
  /// Stations whose single-station detail or diagnostics view is currently open, and those for which a P2P warm-up
  /// has already been kicked off once Hub confirmed the station online during this open session.
  readonly #p2pWarmWanted = new Set<string>();
  readonly #p2pWarmFibers = new Map<string, Fiber.Fiber<void>>();

  constructor(core: Inner, sync: StationsSync) {
    this.#core = core;
    this.#sync = sync;
    sync.wanted = (address) => this.#wanted(address);
    sync.onTouched = (address, what) => {
      if (what === "screens") screensChanged(core, address);
      if (what === "terminals") terminalsChanged(core, address);
    };
    sync.onTold = (address, id, entries) => this.tell(address, id, entries);
  }

  owns(topic: Topic): boolean {
    return STATION_TOPICS.has(topic.topic);
  }

  /// What the station topics shown want of each station's stream: host samples, the logs shown, open live sessions, and rates.
  #wanted(address: string): { host: boolean; logs: [string, number][]; logins: string[]; open: string[]; rates: boolean } {
    const topics = this.#core.store.liveTopics().filter((t) => t.station === address);
    const liveHost =
      this.#core.store.subscribed({ topic: "host", station: address }) ||
      this.#core.store.inUse({ topic: "net", station: address }) ||
      this.#core.store.inUse({ topic: "hostLive", station: address });
    const link = this.#sync.link(address);
    // Passive `stations` list readers only need an initial/recovered host reading when none is cached yet;
    // continuous ?host=1 streaming runs only while a live host-meter view (`station`, `stationNet`, `fleet`) or direct `host` subscriber is open.
    const needInitialHost =
      topics.some((t) => t.topic === "host") &&
      (link === undefined || !link.memory.has("host") || link.hostUnreadable);
    return {
      host: liveHost || needInitialHost,
      logs: topics.filter((t) => t.topic === "jobLog").map((t) => [t.job as string, t.lines as number] as [string, number]),
      logins: [...new Set(topics.filter((t) => t.topic === "machineLoginScreen").map((t) => t.id as string))],
      open: [...new Set(topics.filter((t) => t.topic === "live" && this.#core.store.watched(t)).map((t) => t.key as string))].sort(),
      rates: this.#core.store.inUse({ topic: "stationRates", station: address }),
    };
  }

  /// What a topic shown makes urgent in the sync (the scheduler's keys' prefixes): a chat's messages, its summary and
  /// its agents' sessions; an agent's session; its history and session; the jobs a job's card shows; the logins a
  /// login's card does.
  #urgent(topic: Topic, station: string): string[] {
    switch (topic.topic) {
      case "thread":
        return [`${station} entries/${topic.thread}`, `${station} thread/${topic.thread}`, ...membersOf(this.summary(station, topic.thread as number)).map((k) => `${station} session/${k}`)];
      case "session":
        return [`${station} session/${topic.key}`];
      case "live":
        return [`${station} transcript/${topic.key}`, `${station} session/${topic.key}`];
      case "job":
        return [`${station} jobs`];
      case "machineLogin":
        return [`${station} machineLogins`];
      default:
        return [];
    }
  }

  /// What a topic shown makes urgent said to the scheduler, where it changed (a chat's summary come after it opened,
  /// naming its agents): ahead of what is kept current around it, and in the room a station's lane keeps for the urgent
  /// (scheduler.ts URGENT_ROOM), so a slow read of a list never holds it up.
  #raise(topic: Topic, station: string): void {
    const key = topicKey(topic);
    const urgent = this.#urgent(topic, station);
    const said = urgent.join("\n");
    if (urgent.length === 0 || this.#raised.get(key) === said) return;
    this.#raised.set(key, said);
    this.#core.scheduler.prioritize(key, urgent, Priority.focused);
  }

  /// The station a topic of a station's is of: a job's names it as the others do, though no list of the station's is it.
  #stationOf(topic: Topic): string | null {
    return topicStation(topic) ?? (topic.topic === "job" && typeof topic.station === "string" ? topic.station : null);
  }

  start(topic: Topic): void {
    const station = this.#stationOf(topic);
    if (station === null) return;
    try {
      StationAddr.parse(station);
    } catch {
      return;
    }
    // What a UI has open (a chat's messages, its agent, a history, a job's or a login's card): urgent (#raise).
    this.#raise(topic, station);
    this.#core.meshNow()?.refreshIdle?.(station);
    if (topic.topic === "thread") {
      const id = topic.thread as number;
      // Opened: the most recently used, kept while shown. Let go for room before, or a chat no list has (opened from an
      // old notification's link): the sync brings it.
      const evicted = this.#core.data.opened("entry", station, String(id), true);
      const entries = entriesOf(station, id);
      const known = this.summary(station, id) !== null;
      const openingBring = !evicted && known ? this.#opening(station, id).bring : null;
      if (evicted || !known) this.#sync.channels.bring(entries, Priority.shown);
      // Its latest not on the device yet: that page alone, at once. What is before it comes with the station's history,
      // in batches behind (sync.ts #history), or as it is scrolled back to.
      // Not where it opens to be read itself (#opening's `bring`, read at once by #thread): that read goes alone.
      // One the sync has not brought yet (sync.ts PRIORITY_THREADS): what it opens to the same way, what is before as it
      // is scrolled back to, the rest of it while the lane is idle.
      else if (this.#sync.channels.latestMissing(entries) && openingBring === null) this.#sync.channels.bring(entries, Priority.shown, "latest");
      // No summary held: the chat waits on it (views.ts `#chat`), read with its entries.
      if (!known) this.#sync.summaryOf(station, id);
      // Opened while the station is catching up: prioritize its summary and bounded continuation pages on the existing
      // lane (deduplicated per catching epoch and thread) without altering the opening window or unread line.
      else this.#sync.prioritizeOpenedThread(station, id, !evicted && openingBring === null);
      this.#moveOldPlace(station, id);
    }
    // An agent's session its station's list has not: read now, what it is or that the station has none (sync.ts
    // `unlisted`).
    if (topic.topic === "session") this.#sync.unlisted(station, topic.key as string);
    // A job's card none of which is held (one over its station told of before, or let go of here): read now (sync.ts
    // `jobUnheld`).
    if (topic.topic === "job" && typeof topic.id === "string") this.#sync.jobUnheld(station, topic.id);
    // Shown: read from now on (`resume`); let go for room before, it is the sync's again from now on.
    if (topic.topic === "live") this.#core.data.opened("transcript", station, topic.key as string, true);
    if (topic.topic === "net" || topic.topic === "way") this.#sampleNet(station, topic.topic);
    // A folder of the drive: kept as it is on the station's disk while shown.
    if (topic.topic === "drive") this.#samplers.set(topicKey(topic), this.#core.runner.fork(this.#sync.driveWatch(station, topic.root as string, topic.path as string)));
    // What still.fail uses of the station's machine: told as the station looks, while shown.
    if (topic.topic === "stationResources") this.#samplers.set(topicKey(topic), this.#core.runner.fork(this.#sync.resourcesWatch(station)));
    this.resume(topic);
    // A job's log: what it is now read once; from then on the station says how it grows, on its stream.
    if (topic.topic === "jobLog") this.#sync.readLog(station, topic.job as string, topic.lines as number);
    // (`live`, `host`, `hostLive`, `net` and `stationRates`: opened by resume above, not again)
    if (topic.topic === "jobLog" || topic.topic === "machineLoginScreen") this.#sync.openEvents(station, false);
  }

  /// Shown, as it starts or again while kept after the last showed it: what is read only while shown is brought up to
  /// date.
  resume(topic: Topic): void {
    const station = topicStation(topic);
    if (station === null) return;
    this.#core.meshNow()?.refreshIdle?.(station);
    // What the agents spent, and the archive: read as a page shows them, not with each change while none does.
    if (topic.topic === "stationUsage") this.#sync.usageShown(station);
    if (topic.topic === "archivedRows") this.#sync.archivedShown(station);
    // A folder of the drive: read again each time it is shown (what is held is shown meanwhile); while shown, the station
    // says when something in it changes (sync.ts `driveWatch`).
    if (topic.topic === "drive") this.#sync.driveShown(station, topic.root as string, topic.path as string);
    // Its screens, terminals and logins: read as its stream opens only where shown then, else once shown (sync.ts
    // `SHOWN_BY`).
    if (topic.topic === "screens" || topic.topic === "screenCard") this.#sync.owedShown(station, "screens");
    if (topic.topic === "terminals" || topic.topic === "terminalCard") this.#sync.owedShown(station, "terminals");
    if (topic.topic === "machineLogins" || topic.topic === "machineLogin" || topic.topic === "machineLoginScreen") this.#sync.owedShown(station, "machineLogins");
    // What a search finds there: asked once its words settle, while shown (sync.ts `searchShown`).
    if (topic.topic === "stationSearch") this.#sync.searchShown(topic);
    // The agents' memory: read each time it is shown (agents write it as they work), what was read last shown meanwhile.
    if (topic.topic === "memory") this.#sync.memoryShown(station);
    // The presets: read each time shown (the directories offered move as chats work), and as one changes.
    if (topic.topic === "presets") this.#sync.presetsShown(station);
    // The accounts' last hours: read each time the Profile overview shows them, and as the station tells they changed.
    if (topic.topic === "profilePace") this.#sync.paceShown(station);
    // What moves to another station: read each time shown, and as its station says it changed.
    // `targetsOnly` reads the workspace's other stations locally without triggering GET /move.
    if (topic.topic === "stationMove" && topic.targetsOnly !== true) this.#sync.moveShown(topic);
    // Windowed concurrency and machine resource curves: read while shown, and as the station tells `workload`.
    if (topic.topic === "stationWorkload") this.#sync.workloadShown(topic);
    // What a web link in a message is: read each time its card shows (a pull request's state moves), what was read
    // last shown meanwhile.
    if (topic.topic === "linkPreview") this.#sync.linkPreviewShown(station, topic.url as string);
    // What a file a message names is: read each time its card shows (it is written as agents work), the same.
    if (topic.topic === "filePeek") this.#sync.filePeekShown(station, topic.key as string, topic.path as string, typeof topic.line === "number" ? topic.line : null);
    // One message of a chat a link names: read each time its card shows, the same.
    if (topic.topic === "messagePeek") this.#sync.messagePeekShown(station, topic.thread as number, topic.seq as number);
    // One chat's row (archived or unlisted) a link names: read on demand unless this run already cached an archived
    // row in the link's memory or the device already holds its archived record locally.
    if (topic.topic === "chatPeek") {
      const session = topic.session as string;
      const link = this.#sync.link(station);
      const kept = chatPeekKey(session);
      const cached = link?.memory.get(kept);
      const haveFreshArchived = link?.memory.fresh(kept) === true && isObject(cached) && isObject(cached.row) && cached.archived === true;
      const local = this.#core.data.chatNamed(station, session);
      const haveLocalArchived = local !== undefined && local.archived === true;
      if (!haveFreshArchived && !haveLocalArchived) {
        this.#sync.chatPeekShown(station, session);
      }
    }
    // A transcript shown, or shown again: bring its latest page (what came after what is held, or a hole: nothing
    // tells of a transcript not shown, sync.ts `spare`). Earlier pages load on demand via `history.older`.
    // Asked on a turn of its own once the page has what it waits on (the chat it is opened with made and gone out
    // first: store.ts `turn`, `answered`), and only while still shown: a page left meanwhile asks nothing.
    if (topic.topic === "live") {
      const core = this.#core;
      core.runner.fork(Effect.andThen(core.store.turn(), Effect.sync(() => {
        if (!core.store.inUse(topic)) return;
        this.#sync.channels.bring(transcriptOf(station, topic.key as string), Priority.shown, "latest");
        this.#sync.openEvents(station, false);
      })));
    }
    if (topic.topic === "stationRates" || topic.topic === "hostLive" || topic.topic === "host" || topic.topic === "net") this.#sync.openEvents(station, false);
  }

  idle(topic: Topic): void {
    if (topic.topic === "stationSearch") this.#sync.searchPaused(topic);
    if (topic.topic === "archivedRows") {
      const station = this.#stationOf(topic);
      if (station !== null) this.#sync.archivedHidden(station);
    }
    if (topic.topic === "chatPeek") {
      const station = this.#stationOf(topic);
      if (station !== null) this.#sync.link(station)?.errors.delete(topicKey(topic));
    }
    if (topic.topic === "live" || topic.topic === "stationRates" || topic.topic === "hostLive" || topic.topic === "host" || topic.topic === "net") {
      const station = this.#stationOf(topic);
      if (station !== null) this.#sync.openEvents(station, false);
    }
  }

  stop(topic: Topic): void {
    const station = this.#stationOf(topic);
    if (station === null) return;
    const key = topicKey(topic);
    this.#raised.delete(key);
    if (topic.topic === "thread") this.#core.data.opened("entry", station, String(topic.thread), false);
    this.#wholes.delete(key);
    if (topic.topic === "live") this.#core.data.opened("transcript", station, topic.key as string, false);
    if (topic.topic === "stationSearch") this.#sync.searchHidden(topic);
    if (topic.topic === "stationUsage") this.#sync.usageHidden(station);
    if (topic.topic === "archivedRows") this.#sync.archivedHidden(station);
    if (topic.topic === "net" || topic.topic === "way") this.#unsampleNet(station, topic.topic);
    if (topic.topic === "chatPeek") this.#sync.link(station)?.errors.delete(key);
    this.#core.scheduler.prioritize(key, null);
    this.#windows.delete(key);
    this.#bringing.delete(key);
    this.#firsts.delete(key);
    this.#liveTimelines.delete(key);
    this.#olders.delete(key);
    const sampler = this.#samplers.get(key);
    if (sampler) {
      this.#core.runner.interrupt(sampler as Fiber.Fiber<unknown, unknown>);
      this.#samplers.delete(key);
    }
    if (["host", "hostLive", "net", "live", "jobLog", "machineLoginScreen", "stationRates"].includes(topic.topic)) this.#sync.openEvents(station, false);
  }

  /// Whether a topic with no value yet waits on its station for what it shows (store.ts `waits`): a chat's messages
  /// none of which it opens with are on the device, or a login/job card whose station has not answered yet.
  waits(topic: Topic): boolean {
    if (topic.topic === "thread" && typeof topic.station === "string" && typeof topic.thread === "number") {
      return this.#waits(topic);
    }
    if (topic.topic === "machineLogin" && typeof topic.station === "string") {
      const link = this.#sync.link(topic.station);
      const held = logins.held(link);
      return held.supported === null && link !== undefined && !down(link.state) && !link.errors.has(logins.LIST_KEY);
    }
    if (topic.topic === "job" && typeof topic.station === "string" && typeof topic.id === "string") {
      const link = this.#sync.link(topic.station);
      return (
        this.#core.data.shared(topic) === undefined &&
        link !== undefined &&
        !link.errors.has(topicKey(topic)) &&
        !down(link.state) &&
        ((!link.jobsRead && !(link.state.state !== "online" && this.#core.data.listed(topic.station, "jobs"))) || this.#sync.jobAsked(topic.station, topic.id))
      );
    }
    return false;
  }

  compute(topic: Topic): Value | undefined {
    // (a job's by its `station`: protocol.ts topicStation names none for it)
    const station = topicStation(topic) ?? String(topic.station);
    try {
      StationAddr.parse(station);
    } catch (e) {
      if (!(e instanceof CoreError)) throw e;
      return { err: e };
    }
    const link = this.#sync.link(station);
    const seen = this.#sync.seen;
    // (its log or error as the sync keeps it; and what of the station each reads below: made again as that changes)
    seen.read(station, "log", topicKey(topic));
    if (LINKED.has(topic.topic)) seen.read(station, "link");
    const error = link?.errors.get(topicKey(topic));
    switch (topic.topic) {
      case "link":
        if (!link) return { ok: { state: "offline", message: t("core-views.station.not_listed") } };
        // While catching up on what was missed: how many chats are left to (-1 while that is not known yet).
        // And while the archive's pages are read, or why that stopped short (views/archive.ts).
        if (link.catching === null && !link.archiveReading && link.archiveFailed === null && !link.hostUnreadable) return { ok: link.state };
        return { ok: { ...link.state, ...(link.hostUnreadable ? { hostUnreadable: true } : {}), ...(link.catching === null ? {} : { catching: link.catching.tallied ? link.catching.behind.size : -1 }), ...(link.archiveReading ? { archiveReading: true } : {}), ...(link.archiveFailed !== null ? { archiveFailed: link.archiveFailed } : {}) } };
      case "host": {
        seen.read(station, "host");
        const v = link?.memory.get("host");
        return v === undefined ? undefined : { ok: v };
      }
      case "hostLive":
        return undefined;
      case "screens":
        seen.read(station, "screens");
        // As the station said them last (kept: there as the app opens again, while it is reached anew); none while it
        // is down. `confirmed` is true only once the station replied in the current auth generation.
        return { ok: screensView(this.#core, station, this.#sync.screens(station), link !== undefined && !down(link.state), this.#sync.isConfirmed("screens", station), this.#sync.isDenied("screens", station)) };
      case "terminals":
        seen.read(station, "terminals");
        return { ok: terminalsView(this.#core, station, this.#sync.terminals(station), this.#sync.isConfirmed("terminals", station), this.#sync.isDenied("terminals", station)) };
      case "screenCard": {
        seen.read(station, "screens");
        if (typeof topic.screen !== "string" || topic.screen === "") return { err: CoreError.invalid(t("core-misc.params.missing", { field: "screen" })) };
        return { ok: screenCard(this.#core, station, topic.screen, this.#sync.screens(station), link?.state.state === "online") };
      }
      case "terminalCard": {
        seen.read(station, "terminals");
        if (typeof topic.terminal !== "string" || topic.terminal === "") return { err: CoreError.invalid(t("core-misc.params.missing", { field: "terminal" })) };
        return { ok: terminalCard(this.#core, station, topic.terminal, this.#sync.terminals(station), link?.state.state === "online") };
      }
      case "jobLog": {
        if (error) return { err: error };
        const v = link?.memory.get(logKey(topic.job as string, topic.lines as number));
        return v === undefined ? undefined : { ok: v };
      }
      case "stationResources":
      case "stationSearch": {
        if (error) return { err: error };
        const v = link?.memory.get(topicKey(topic));
        return v === undefined ? undefined : { ok: v };
      }
      case "net": {
        // As it was last sampled (this run, or before it: kept in the link's memory); null once sampled with none.
        const v = link?.memory.get("net");
        return v !== undefined ? { ok: v } : this.#sampled.has(station) ? { ok: null } : undefined;
      }
      case "way":
        return this.#ways.has(station) ? { ok: this.#ways.get(station) } : undefined;
      case "live":
        seen.read(station, "live", topic.key as string);
        return this.#live(topic);
      case "stationRates":
        seen.read(station, "rates");
        return { ok: { online: link?.state.state === "online", supported: link?.ratesSupported === true, items: link?.state.state === "online" && link.ratesSupported === true ? [...link.rates].map(([key, rate]) => ({ key, rate })) : [] } };
      case "machineLogins":
      case "machineLogin":
        seen.read(station, "logins");
        return this.#logins(topic, link);
      case "machineLoginScreen": {
        seen.read(station, "logins");
        seen.read(station, "loginScreen", topic.id as string);
        const held = logins.held(link);
        const screen = link?.memory.get(logins.screenKey(topic.id as string));
        if (screen !== undefined) return { ok: screen };
        return held.supported === null ? undefined : { ok: null };
      }
      case "thread":
        if (error) return { err: error };
        return timed("thread.make", () => this.#thread(topic));
      case "letters":
        if (error) return { err: error };
        return this.#letters(topic);
      case "drive":
        // Nothing held (what is goes out first): a station down says so, not a wait until it is back; else why it was
        // not read, once known.
        if (link && down(link.state)) return { err: new CoreError("offline", downWords(link.state, this.#core.views.stationName(station))) };
        return error ? { err: error } : undefined;
      case "presets": {
        if (error) return { err: error };
        const v = this.#sync.presets(station);
        if (v !== undefined) return { ok: structuredClone(v) as never };
        if (link && down(link.state)) return { err: new CoreError("offline", downWords(link.state, this.#core.views.stationName(station))) };
        return undefined;
      }
      case "profilePace": {
        // As the station said them last; none while a station is down or has not said (the overview draws what it
        // has of the allowances alone meanwhile).
        const v = this.#sync.pace(station);
        return { ok: (v ?? { profiles: {} }) as never };
      }
      case "stationMove": {
        // As the station said it last (move.ts shapes it), with the stations it may go to as the workspace has them now;
        // nothing read yet, as `memory`. With `targetsOnly`, only the workspace's other stations are needed (computed
        // locally from overviews without triggering GET /move).
        if (topic.targetsOnly === true) {
          if (link && down(link.state)) return { err: new CoreError("offline", downWords(link.state, this.#core.views.stationName(station))) };
          return { ok: this.#moveShown(topic, {}) };
        }
        const v = link?.memory.get(topicKey(topic));
        if (v !== undefined) return { ok: this.#moveShown(topic, v) };
        if (link && down(link.state)) return { err: new CoreError("offline", downWords(link.state, this.#core.views.stationName(station))) };
        return error ? { err: error } : undefined;
      }
      case "stationWorkload": {
        const v = link?.memory.get(workloadKey(topic.from as number, topic.to as number, topic.stepMs as number));
        if (v !== undefined) return { ok: v };
        if (link && down(link.state)) return { err: new CoreError("offline", downWords(link.state, this.#core.views.stationName(station))) };
        return error ? { err: error } : undefined;
      }
      case "memory": {
        // As the station said it last (kept: there as the app opens again), with what the clients show of it; nothing
        // read yet, as `drive`.
        const v = link?.memory.get(MEMORY);
        if (v !== undefined) {
          const shown = structuredClone(v);
          const now = this.#core.host.nowMs();
          looks.answer("GET", "/memory", shown, now, this.#core.host.utcOffsetMin(now));
          return { ok: shown };
        }
        if (link && down(link.state)) return { err: new CoreError("offline", downWords(link.state, this.#core.views.stationName(station))) };
        return error ? { err: error } : undefined;
      }
      case "linkPreview":
      case "filePeek":
      case "messagePeek": {
        // As the station said it last (kept: there as the app opens again; its times in words: present.ts); nothing read
        // yet, as `memory`.
        const kept = topic.topic === "linkPreview"
          ? linkPreviewKey(topic.url as string)
          : topic.topic === "messagePeek"
          ? messagePeekKey(topic.thread as number, topic.seq as number)
          : filePeekKey(topic.key as string, topic.path as string, typeof topic.line === "number" ? topic.line : null);
        const v = link?.memory.get(kept);
        if (v !== undefined) return { ok: v };
        if (link && down(link.state)) return { err: new CoreError("offline", downWords(link.state, this.#core.views.stationName(station))) };
        return error ? { err: error } : undefined;
      }
      case "chatPeek": {
        const session = topic.session as string;
        const v = link?.memory.get(chatPeekKey(session));
        if (isObject(v) && isObject(v.row)) {
          const shaped = this.#core.views.peekChatRow(station, v.row, v.archived === true);
          return { ok: shaped };
        }
        const local = this.#core.data.chatNamed(station, session);
        if (local !== undefined) {
          const shaped = this.#core.views.peekChatRow(station, local.row, local.archived);
          if (shaped !== null) return { ok: shaped };
        }
        if (isObject(v) && "row" in v && v.row === null) return { ok: null };
        if (link && down(link.state)) return { err: new CoreError("offline", downWords(link.state, this.#core.views.stationName(station))) };
        return error ? { err: error } : undefined;
      }
      case "job": {
        // Held: what is held goes out (the store reads it). Nothing held: a station down or not in the list says so at
        // once; one up whose jobs' list was answered on this link is asked for the job itself (sync.ts `jobUnheld`: one
        // over is held only while among the latest kept), and its no (or a list answered before, the link not up yet)
        // says it is gone: an answer either way, so what waits for it (a card in a chat as it opens: the app's
        // chat_opens) waits only while it can come soon; till that list is answered, nothing (it comes within a
        // lateness). The station up again, its list answered, or the job told, makes it again.
        const name = this.#core.views.stationName(station);
        // (its station has none: gone, as one not in its list is)
        if (error?.status === 404) return { err: new CoreError("not_found", t("core-views.station.job_gone", { name })) };
        if (!link) return { err: new CoreError("not_found", t("core-views.station.not_listed")) };
        if (down(link.state)) return { err: new CoreError("offline", downWords(link.state, name)) };
        // (being read, not held, tried again a while apart where not answered: `jobUnheld`)
        if (typeof topic.id === "string" && this.#sync.jobAsked(station, topic.id)) return undefined;
        // (its station's other no, or why it did not answer)
        if (error) return { err: error };
        // Its list answered here before and the link not up yet (waking, coming back): what that list said holds till
        // the stream tells otherwise, so a job not in it is gone, not one to wait on.
        if (link.jobsRead || (link.state.state !== "online" && this.#core.data.listed(station, "jobs"))) return { err: new CoreError("not_found", t("core-views.station.job_gone", { name })) };
        return undefined;
      }
      default:
        // Held: what is held goes out (the store reads it); with nothing held, why not, once known.
        return error ? { err: error } : undefined;
    }
  }

  /// What the station said of moving to `topic.to` as its page draws it (move.ts): the workspace's other stations, each
  /// with its room, those that cannot be moved to (offline, or not offering it: their overview's `move.offered`) after
  /// the rest with why (move.ts `moveWhy`); the viewer may move as an owner or admin.
  #moveShown(topic: Topic, raw: unknown): unknown {
    const station = topic.station as string;
    const ws = ofAddress(station);
    const to = typeof topic.to === "string" ? topic.to : "";
    // (every other station, those it may go to first: one it may not says why and what makes it one)
    const all = (this.#core.views.stations(ws) ?? []).flatMap((s) => {
      if (s.address === station) return [];
      const overview = this.#core.data.shared({ topic: "overview", station: s.address });
      const why = moveWhy(s.online, overview);
      return [{ station: s.id, name: s.name, free: s.online ? freeText(overview) : "", why }];
    });
    const targets = [...all.filter((x) => x.why === ""), ...all.filter((x) => x.why !== "")];
    const role = get(this.#core.data.shared({ topic: "workspace", workspace: ws }), "role");
    // (no station chosen, its station's page: the one the last move went to, as the station says)
    const toId = to !== "" ? to : (typeof get(get(raw, "last"), "station") === "string" ? (get(get(raw, "last"), "station") as string) : "");
    const toName = toId === "" ? "" : (all.find((x) => x.station === toId)?.name ?? this.#core.views.stationName(`${ws}/${toId}`));
    return moveShown(raw, { to, toName, module: typeof topic.module === "string" ? topic.module : "", targets, canMove: role === "owner" || role === "admin" });
  }

  // ── logins ──

  /// A station's logins (`machineLogins`), or one of them (`machineLogin`), as shown: none while never read.
  #logins(topic: Topic, link: Link | undefined): Value | undefined {
    const station = topic.station as string;
    const held = logins.held(link);
    const now = this.#core.host.nowMs();
    const offset = this.#core.host.utcOffsetMin(now);
    const name = this.#core.views.stationName(station);
    const shown = (l: unknown) => {
      const id = String(get(l, "id"));
      return logins.loginShown(l, station, name, now, offset, this.#sync.relays.listening(station, id), this.#sync.relays.refused(station, id));
    };
    // Never read (nothing kept of them): a station down, not in the list, or whose list could not be read says so at
    // once, so what waits for them (a login's card in a chat as it opens: the app's chat_opens) waits only while they
    // can come soon; read as the station is reached, they come then (made again as its link or its logins change).
    if (held.supported === null) {
      if (!link) return { err: new CoreError("not_found", t("core-views.station.not_listed")) };
      if (down(link.state)) return { err: new CoreError("offline", downWords(link.state, name)) };
      const failed = link.errors.get(logins.LIST_KEY);
      if (failed) return { err: failed };
    }
    if (topic.topic === "machineLogin") {
      const found = held.logins.find((l) => l.id === topic.id);
      if (found !== undefined) return { ok: shown(found) };
      return held.supported === null ? undefined : { ok: null };
    }
    const ws = station.slice(0, Math.max(0, station.indexOf("/")));
    const role = get(this.#core.data.shared({ topic: "workspace", workspace: ws }), "role");
    const active = (l: unknown) => (typeof get(l, "endedAt") === "number" ? 1 : 0);
    const started = (l: unknown) => (typeof get(l, "startedAt") === "number" ? (get(l, "startedAt") as number) : 0);
    const sorted = [...held.logins].sort((a, b) => active(a) - active(b) || started(b) - started(a));
    const all = sorted.map(shown);
    return {
      ok: {
        supported: held.supported !== false,
        loaded: held.supported !== null,
        canLogin: role !== "viewer",
        canRelay: this.#core.host.listen !== undefined,
        logins: all,
        tools: logins.toolsShown(sorted.map((l, i): [unknown, unknown] => [l, all[i]]).filter(([, s]) => !get(s, "active"))),
      },
    };
  }

  // ── live ──

  #live(topic: Topic): Value | undefined {
    const station = topic.station as string;
    const key = topic.key as string;
    const data = this.#core.data;
    const span = data.logSpan("transcript", station, key);
    const link = this.#sync.link(station);
    const view = link?.lives.get(key);
    const end = span ? span.max + 1 : 0;
    // Its latest page; `history.older` brings the pages before (and keeps them in view).
    const tk = topicKey(topic);
    let first = this.#firsts.get(tk);
    if (first === undefined) {
      first = Math.max(end - TRANSCRIPT_PAGE, span ? span.min : 0);
      this.#firsts.set(tk, first);
    }
    // The unbroken run that ends the transcript, back as far as `first`. Reuse the previous frozen timeline when the
    // transcript log and window bounds are unchanged (e.g. streaming steps/phase/usage/rate updates).
    const db = data.of(station);
    const prev = this.#liveTimelines.get(tk);
    const since = data.logPutSince("transcript", station, key, prev !== undefined && prev.db === db ? prev.rev : 0);
    let from: number;
    let timeline: readonly unknown[];
    if (
      prev !== undefined &&
      prev.db === db &&
      prev.first === first &&
      prev.end === end &&
      (since.put !== null ? since.put.length === 0 : prev.rev === 0 && since.rev === 0)
    ) {
      from = prev.from;
      timeline = prev.timeline;
    } else {
      const items = data.logRange("transcript", station, key, first, end - 1);
      from = end;
      while (from > first && items.has(from - 1)) from--;
      const built: unknown[] = [];
      for (let n = from; n < end && items.has(n); n++) built.push(items.get(n));
      timeline = Object.freeze(built);
      this.#liveTimelines.set(tk, { db, rev: since.rev, first: from, end, from, timeline });
    }
    this.#firsts.set(tk, from);
    // Its stream says it has entries and none is held here (spared, let go for room, or never read): nothing of it is
    // loaded, whatever its steps' snapshot said, and what goes on after them waits for them (else it would go on from
    // nothing, under "the start of the session"). Held up to some way short of it (a stream back after a while), what
    // is held shows with the steps after it while the rest is read.
    const unread = !span && (view?.told ?? 0) > 0;
    const value: Record<string, unknown> = {
      loaded: (view?.loaded ?? false) && !unread,
      first: from,
      timeline,
      usage: view?.usage ?? null,
      steps: unread ? [] : (view?.steps ?? []).filter((step) => stepShown(step, end)),
      phase: unread ? null : (view?.phase ?? null),
    };
    // Not read: why, while nothing shows (it is read again meanwhile); the page before, being read or why it was not.
    if (view?.failed !== undefined && value.loaded !== true) value.failed = view.failed;
    const older = this.#olders.get(tk);
    if (older?.reading) value.older = "reading";
    else if (older?.failed) Object.assign(value, { older: "failed", olderFailed: older.failed });
    if (view?.rate !== null && view?.rate !== undefined) value.rate = view.rate;
    if (view?.tasks) value.tasks = view.tasks;
    if (view?.plan) value.plan = view.plan;
    if (view) value.activity = this.#sync.activity(value, this.#core.views.stationNames(ofAddress(station)));
    // Offline, what is held is all there is: it is loaded, and says why it ends there.
    if (!this.#sync.reachable(station) || !link || link.state.state !== "online") {
      if (value.loaded !== true) {
        value.loaded = true;
        value.offline = true;
      }
    }
    return { ok: value };
  }

  /// The page of a transcript before what a `live` topic shows, into it: from what is held, else read now; and the
  /// pages before that, till one of the history's items begins in what came (history.ts `beginsItem`: a page that
  /// only goes on with a group begun before it shows nothing more, and the UI, asking as it nears the top, would be
  /// told nothing changed). One at a time (asked again while it is read: nothing more); one that fails is said on the
  /// topic (`older`), and not asked for again till a while after (less often each time it fails in a row), when the UI
  /// asks again if it is still near the top. Whether there are pages before it still.
  historyOlder(station: string, key: string): Effect.Effect<boolean, CoreError> {
    const topic: Topic = { topic: "live", station, key };
    const tk = topicKey(topic);
    return Effect.suspend(() => this.#older(topic, tk, Effect.gen({ self: this }, function* () {
      const data = this.#core.data;
      for (;;) {
        const before = this.#firsts.get(tk);
        if (before === undefined || before === 0) return false;
        const from = Math.max(0, before - TRANSCRIPT_PAGE);
        const held = () => data.logRange("transcript", station, key, from, before - 1);
        // Read now unless held; its station not reached and it not held: not had now.
        if (!held().has(before - 1)) {
          if (!this.#sync.link(station) || !this.#sync.reachable(station)) return yield* Effect.fail(new CoreError("offline", downWords(this.#sync.link(station)?.state ?? { state: "offline" }, this.#core.views.stationName(station))));
          yield* this.#sync.channels.older(transcriptOf(station, key), before, { quiet: false });
        }
        const items = held();
        let first = before;
        let begins = false;
        while (first > from && items.has(first - 1)) {
          first--;
          if (beginsItem(items.get(first))) begins = true;
        }
        this.#firsts.set(tk, first);
        // Nothing came (a read that brought none of it): as far as it goes for now.
        if (first === 0 || first === before || begins) return first > 0;
      }
    })));
  }

  /// The page before what topic `topic` shows, read by `work` (whether there are pages before it still), one at a time
  /// (asked again while it is read: nothing more); one that fails is said on the topic (`older`, `olderFailed`), and
  /// not asked for again till a while after (less often each time it fails in a row), when the UI asks again if it is
  /// still near the top.
  #older(topic: Topic, tk: string, work: Effect.Effect<boolean, CoreError>): Effect.Effect<boolean, CoreError> {
    const state = this.#olders.get(tk) ?? { reading: false, failed: null, misses: 0 };
    if (state.reading || state.failed !== null) return Effect.succeed(true);
    const said = (next: typeof state | null) => {
      if (next === null) this.#olders.delete(tk);
      else this.#olders.set(tk, next);
      this.#core.store.invalidate(topic);
    };
    said({ ...state, reading: true });
    return work.pipe(
      Effect.tap(() => Effect.sync(() => said(null))),
      Effect.tapError((e) => Effect.sync(() => {
        if (!this.#core.store.inUse(topic)) return void this.#olders.delete(tk);
        said({ reading: false, failed: e.message, misses: state.misses + 1 });
        // timer: retry after a failure, with a backoff
        this.#core.runner.fork(Effect.sleep(retryAfter(state.misses)).pipe(Effect.andThen(Effect.sync(() => {
          const now = this.#olders.get(tk);
          if (now?.failed) said({ ...now, failed: null });
        }))));
      })),
      Effect.onInterrupt(() => Effect.sync(() => said(null))),
    );
  }

  /// A history's entries `from` to `to` whole (`history.detail`), for what it shows of them in brief: read behind what is
  /// shown in brief, and in their place, the topic showing them as they come.
  historyDetail(station: string, key: string, from: number, to: number): Effect.Effect<void, CoreError> {
    return this.#sync.detail(station, key, from, to);
  }

  // ── threads ──

  /// The thread's summary as the station's lists say.
  /// A history page shown (views.ts `#historyShown`): its latest page only; earlier pages load on demand via
  /// `history.older`.
  historyShown(station: string, key: string): void {
    this.#sync.channels.bring(transcriptOf(station, key), Priority.shown, "latest");
  }

  summary(station: string, id: number): unknown {
    return this.#core.data.thread(station, id) ?? null;
  }

  /// Where a chat was left (`chat.place`), as told this run or kept in its account's database: there as the chat opens, not read from
  /// anywhere on the way (an empty first frame is a page swapped for another).
  #placeOf(station: string, thread: number): LeftAt | null {
    const key = `${station}\u0001${thread}`;
    if (this.#places.has(key)) return this.#places.get(key) ?? null;
    const kept = this.#core.data.record("place", `${station}/${thread}`);
    const at = u64(get(kept, "at"));
    const offset = get(kept, "offset");
    const place = at === null ? null : { at, offset: typeof offset === "number" ? offset : null };
    this.#places.set(key, place);
    return place;
  }

  /// Where a chat was left as cores before kept it, in the host's storage (a file of its own): moved into the
  /// database once, the file let go. Read on the way, it is for the next time the chat opens.
  #moveOldPlace(station: string, thread: number): void {
    const storage = placeKey(station, thread);
    const moved = `${station}\u0001${thread}`;
    if (this.#oldPlaces.has(moved)) return;
    this.#oldPlaces.add(moved);
    const host = this.#core.host;
    this.#core.runner.fork(
      Effect.ignore(
        Effect.gen({ self: this }, function* () {
          const kept = parseJson(yield* host.storageGet(storage));
          if (kept === null || kept === undefined) return;
          const at = u64(get(kept, "at"));
          if (at !== null && this.#core.data.record("place", `${station}/${thread}`) === undefined) {
            const offset = get(kept, "offset");
            this.#places.set(moved, { at, offset: typeof offset === "number" ? offset : null });
            this.#core.data.put("place", `${station}/${thread}`, { at, offset: typeof offset === "number" ? offset : null });
          }
          yield* host.storageDelete(storage);
        }),
        { log: "Unhandled", message: "former place moved" },
      ),
    );
  }

  /// Where the reader leaves a chat: at entry `at` short of its end, or at its end (null). Kept in its account's database.
  place(station: string, thread: number, at: number | null, offset: number | null): void {
    const key = `${station}\u0001${thread}`;
    const place: LeftAt | null = at === null ? null : { at, offset: offset !== null && Number.isFinite(offset) ? offset : null };
    if (equal(this.#placeOf(station, thread), place)) return;
    this.#places.set(key, place);
    if (place) this.#core.data.put("place", `${station}/${thread}`, { at: place.at, offset: place.offset });
    else this.#core.data.forgetRecord("place", `${station}/${thread}`);
  }

  /// How far a thread is known to go: its summary's last, or what is held past it.
  #latest(station: string, id: number): number {
    const held = this.#core.data.logSpan("entry", station, String(id));
    return Math.max(u64(get(this.summary(station, id), "last")) ?? 0, held ? held.max : 0);
  }

  /// Whether a thread topic with no window yet waits on its station for what it opens with: nothing it would open with
  /// is on the device (`waits`, the UI told so: its page shows its messages to come, not the core still reading).
  #waits(topic: Topic): boolean {
    return !this.#windows.has(topicKey(topic)) && this.#opening(topic.station as string, topic.thread as number).window === null;
  }

  /// Where a thread's window opens, from what the device holds (null: nothing it opens with is here), and the entries
  /// around where it opens to be brought when not all of them are.
  #opening(station: string, id: number): { window: Window | null; bring: [number, number] | null } {
    const data = this.#core.data;
    const summary = this.summary(station, id);
    const span = data.logSpan("entry", station, String(id));
    const latest = this.#latest(station, id);
    // Where the chat is to be read: the first entry not read while something is unread, else where it was left, else
    // its end.
    const unread = u64(get(summary, "unread")) ?? 0;
    const read = u64(get(summary, "read"));
    const place = this.#placeOf(station, id);
    // Its station down: what is held opens it, whatever is not (nothing would come of waiting on it).
    const link = this.#sync.link(station);
    const isDown = link !== undefined ? down(link.state) : true;
    const at = read !== null && unread > 0 ? read + 1 : (place?.at ?? null);
    const atOffset = read !== null && unread > 0 ? null : (place?.offset ?? null);
    if (at !== null && at <= latest) {
      const from = Math.max(at - PAGE, 1);
      const to = Math.min(at + PAGE - 1, latest);
      let first = from;
      let bring: [number, number] | null = null;
      if (data.logCount("entry", station, String(id), from, to) !== to - from + 1) {
        // Not all on the device yet: brought. What is held of it opens it now, what is not joining it as it comes: from
        // where it opens, or, that not held (what came since it was read, the app away meanwhile), from what is held
        // just before it, with what runs unbroken before that. Only with nothing of it held up to there does it wait.
        bring = [from, to];
        const held = data.logRange("entry", station, String(id), from, to);
        first = at;
        while (first >= from && !held.has(first)) first--;
        if (first < from && (!isDown || span === null)) return { window: null, bring };
        if (first >= from) {
          while (first > from && held.has(first - 1)) first--;
          return { window: { first, last: to >= latest ? null : to, at, atOffset, caught: to }, bring };
        }
        // (down, and nothing of it held up to there: opened on what is held, below)
      } else return { window: { first, last: to >= latest ? null : to, at, atOffset, caught: to }, bring };
    }
    if (span === null) {
      // Nothing of it yet: it opens once its latest page is here (an empty thread opens empty).
      if (latest === 0 && summary !== null) return { window: { first: 1, last: null, at: null, atOffset: null, caught: 0 }, bring: null };
      return { window: null, bring: null };
    }
    // What is held ends a page or more before its latest (read elsewhere, the app away): its latest page is read at once,
    // in one read, and it opens there; not opened on what is held, a page after a page to come after it.
    const latestFrom = Math.max(1, latest - PAGE + 1);
    if (span.max < latestFrom && !isDown) return { window: null, bring: [latestFrom, latest] };
    // The latest page held, as far back as it runs unbroken: as many of its messages as the chat's page was told fill
    // its screen (`chat.window`, views.ts chatFirstRows), else a page of its entries. Its station down, what is held
    // ends short of the latest: the window ends there (the chat goes on after it).
    const last = isDown && span.max < latest ? span.max : null;
    const rows = this.#core.views.chatFirstRows(station, id);
    if (rows !== null) return { window: { first: this.#firstShown(station, id, span.max, rows, true).first, last, at: null, atOffset: null, caught: span.max }, bring: null };
    const pageFrom = span.max >= latestFrom ? latestFrom : Math.max(1, span.max - PAGE + 1);
    const page = data.logRange("entry", station, String(id), pageFrom, span.max);
    let first = span.max;
    while (first > pageFrom && page.has(first - 1)) first--;
    return { window: { first, last, at: null, atOffset: null, caught: span.max }, bring: null };
  }

  #thread(topic: Topic): Value | undefined {
    const station = topic.station as string;
    const id = topic.thread as number;
    const data = this.#core.data;
    const tk = topicKey(topic);
    const summary = this.summary(station, id);
    // (its summary come after it opened: its agents' sessions urgent too)
    if (summary !== null && this.#raised.has(tk)) this.#raise(topic, station);
    const span = data.logSpan("entry", station, String(id));
    const latest = this.#latest(station, id);
    let window = this.#windows.get(tk);
    // A window opened on a chat with nothing in it (#opening: from 1, nothing caught) whose entries came after, but not
    // from its first (said while the device was away, the rest told): opened again where they are, the page before
    // to come as it is gone back to. Kept, it would wait on its first entry, which nothing brings: the chat said empty.
    if (window && window.caught === 0 && span !== null && span.min > window.first) {
      this.#windows.delete(tk);
      window = undefined;
    }
    if (!window) {
      // (made again as its station is found down meanwhile: it opens then on what is held, #opening)
      this.#sync.seen.read(station, "link");
      const opening = this.#opening(station, id);
      if (opening.bring && !this.#bringing.has(tk)) {
        const [from, to] = opening.bring;
        const entries = entriesOf(station, id);
        this.#bringing.add(tk);
        // Read, what is behind it (between what was held and it, after it) is brought after, its highest first: before
        // the window, so the chat shown is not made again for it.
        const read = Effect.andThen(this.#sync.ask(station, `range/${id}/${from}`, this.#sync.channels.range(entries, from, to, { quiet: false })), Effect.sync(() => {
          if (!data.evicted("entry", station, String(id)) && (this.#sync.channels.behind(entries) || this.#sync.channels.latestMissing(entries))) this.#sync.channels.bring(entries, Priority.shown, "latest");
        }));
        this.#core.runner.fork(Effect.ignore(Effect.ensuring(read, Effect.sync(() => this.#bringing.delete(tk))), { log: "Unhandled", message: "range read" }));
      }
      if (!opening.window) return undefined;
      window = opening.window;
      this.#windows.set(tk, window);
    }
    const stop = window.last ?? Math.max(latest, span?.max ?? 0);
    const held = data.logRange("entry", station, String(id), window.first, stop);
    const entries: unknown[] = [];
    let last = window.first - 1;
    for (let n = window.first; n <= stop && held.has(n); n++) {
      entries.push(held.get(n));
      last = n;
    }
    // What came as it was said comes in with a motion; what was read is caught up on.
    const told = this.told.get(`${station}\u0001${id}`);
    let caught = window.caught;
    for (let n = caught + 1; n <= last; n++) {
      if (told?.has(n)) break;
      caught = n;
    }
    window.caught = Math.max(window.caught, caught);
    const row = data.chatOfThread(station, id);
    // A window kept to the chat's end is at its end even while the summary is ahead of what is held (a message just
    // said, its entry on its way): what comes joins it as it does, not a page to load after it.
    const value: Record<string, unknown> = { first: window.first, last, caught: Math.min(window.caught, last), entries, thread: summary, title: row === undefined ? null : (get(row, "title") ?? null), end: window.last === null };
    // Of what is past `caught`, what came as it was said (the rest was caught up on, read or told again: attend.ts).
    const past: number[] = [];
    for (const n of told ?? []) if (n > window.caught && n >= window.first) past.push(n);
    value.told = past.sort((a, b) => a - b);
    // The page before, being read or why it was not (#older).
    const older = this.#olders.get(tk);
    if (older?.reading) value.older = "reading";
    else if (older?.failed) Object.assign(value, { older: "failed", olderFailed: older.failed });
    if (window.at !== null) value.at = window.at;
    if (window.atOffset !== null) value.atOffset = window.atOffset;
    return { ok: value };
  }

  /// What two chats' agents wrote each other in a chat (`letters`): all of its entries held, from its first; those not
  /// held yet asked for once each time it goes further (a chat's page holds only a window of it). `whole` once all are
  /// here.
  #letters(topic: Topic): Value | undefined {
    const station = topic.station as string;
    const id = topic.thread as number;
    const data = this.#core.data;
    if (this.summary(station, id) === null) return undefined;
    const latest = this.#latest(station, id);
    const held = data.logRange("entry", station, String(id), 1, latest);
    const tk = topicKey(topic);
    if (held.size < latest && (this.#wholes.get(tk) ?? 0) < latest) {
      this.#wholes.set(tk, latest);
      this.#core.runner.fork(Effect.ignore(this.#sync.ask(station, `range/${id}/1`, this.#sync.channels.range(entriesOf(station, id), 1, latest, { quiet: false })), { log: "Unhandled", message: "range read" }));
    }
    const entries = [...held.keys()].sort((a, b) => a - b).map((n) => held.get(n));
    // Its letters' own log (channel-kinds.ts LETTERS; those from before it are among its entries): all of it, read as
    // its entries are.
    const lettersLast = u64(get(this.summary(station, id), "lettersLast")) ?? 0;
    const letters = lettersLast === 0 ? new Map<number, unknown>() : data.logRange("letter", station, String(id), 1, lettersLast);
    const lk = `${tk}\u0001letters`;
    if (letters.size < lettersLast && (this.#wholes.get(lk) ?? 0) < lettersLast) {
      this.#wholes.set(lk, lettersLast);
      this.#core.runner.fork(Effect.ignore(this.#sync.ask(station, `letters/${id}/1`, this.#sync.channels.range(lettersOf(station, id), 1, lettersLast, { quiet: false })), { log: "Unhandled", message: "letters read" }));
    }
    return {
      ok: {
        entries,
        letters: [...letters.keys()].sort((a, b) => a - b).map((n) => letters.get(n)),
        whole: held.size >= latest && letters.size >= lettersLast,
        thread: this.summary(station, id),
      },
    };
  }

  /// Where a window kept from entry `from` on toward `to` (either way) ends to hold WINDOW of what its chat shows (its
  /// messages, not what agents wrote each other nor edits: views.ts `#chat`), the last entry it keeps; null when all of
  /// it fits. Counted by entries, a chat that is mostly letters showed less than a screen of a whole window: its page
  /// before then dropped what was in view at its end, which asked for the page after, which dropped the start, on and on.
  #shownTo(station: string, id: number, from: number, to: number): number | null {
    const keys = new Set(members(this.summary(station, id)));
    const held = this.#core.data.logRange("entry", station, String(id), Math.min(from, to), Math.max(from, to));
    const step = to >= from ? 1 : -1;
    let shown = 0;
    for (let n = from; n !== to + step; n += step) {
      const e = held.get(n);
      if (!isObject(e) || e.kind !== "message" || isLetter(e, keys)) continue;
      if (++shown > WINDOW) return n - step;
    }
    return null;
  }

  /// The first entry of a window ending at a chat's held entry `last` that holds `rows` of what the chat shows (its
  /// messages, not what agents wrote each other nor edits: #shownTo's), as far back as it runs unbroken; `done` once it
  /// holds them, or reaches the chat's first entry or WINDOW entries (else what is held ran out before them). Read back
  /// from `last` a step at a time, `rows` entries a step, a further one only while fewer were found: a chat of
  /// messages is read for as many entries as it shows. `weighed` (a chat opening at its end): done too once what they
  /// take at least fills the rows (`entryMinRows`), FIRST_SHOWN_FEWEST of them at least: a chat of long replies opens
  /// on the screen of them it shows, not on as many replies as short notices would fill it with.
  #firstShown(station: string, id: number, last: number, rows: number, weighed = false): { first: number; done: boolean } {
    const keys = new Set(members(this.summary(station, id)));
    let first = last + 1;
    let shown = 0;
    let weight = 0;
    let n = last;
    while (n >= 1 && last - n < WINDOW) {
      const from = Math.max(1, n - rows + 1);
      const held = this.#core.data.logRange("entry", station, String(id), from, n);
      for (; n >= from; n--) {
        if (!held.has(n)) return { first, done: false };
        first = n;
        const e = held.get(n);
        if (!isObject(e) || e.kind !== "message" || isLetter(e, keys)) continue;
        shown++;
        weight += weighed ? entryMinRows(e) : 1;
        if (shown >= rows || (weighed && shown >= Math.min(FIRST_SHOWN_FEWEST, rows) && weight >= rows)) return { first, done: true };
      }
    }
    return { first, done: true };
  }

  #window(station: string, id: number): [string, Window] | null {
    const tk = topicKey({ topic: "thread", station, thread: id });
    const w = this.#windows.get(tk);
    return w ? [tk, w] : null;
  }

  /// The page before a chat's window into it (`chat.older`): from the device, else read now; `rows`, as many of its
  /// messages as its page asks for more (read back, a screen of them kept above what shows), else the page whole. Answers
  /// whether still older ones exist.
  older(station: string, id: number, rows: number | null = null): Effect.Effect<boolean, CoreError> {
    return Effect.suspend(() => {
      const found = this.#window(station, id);
      if (!found) return Effect.succeed(false);
      const [tk, window] = found;
      return this.#older({ topic: "thread", station, thread: id }, tk, Effect.gen({ self: this }, function* () {
        const before = window.first;
        if (before <= 1) return false;
        // As many as its page asks for, where the device holds them: read for those alone, not a page.
        const asked = rows === null ? null : this.#firstShown(station, id, before - 1, rows);
        if (asked !== null && asked.done && asked.first < before) {
          window.first = asked.first;
          const end = this.#shownTo(station, id, asked.first, window.last ?? this.#latest(station, id));
          if (end !== null) window.last = end;
          return asked.first > 1;
        }
        const from = Math.max(1, before - PAGE);
        const held = () => this.#core.data.logRange("entry", station, String(id), from, before - 1);
        // Read now unless all held; its station not reached and it not held: not had now (said, not a page that never
        // comes).
        if (held().size < before - from && (!this.#sync.link(station) || !this.#sync.reachable(station))) return yield* Effect.fail(new CoreError("offline", downWords(this.#sync.link(station)?.state ?? { state: "offline" }, this.#core.views.stationName(station))));
        yield* this.#sync.channels.older(entriesOf(station, id), before, { quiet: false });
        const items = held();
        let first = before;
        while (first > from && items.has(first - 1)) first--;
        if (first === before) return false;
        if (rows !== null) first = Math.max(first, this.#firstShown(station, id, before - 1, rows).first);
        window.first = first;
        // What shows past WINDOW goes at the other end: the window is short of its end from then on.
        const end = this.#shownTo(station, id, first, window.last ?? this.#latest(station, id));
        if (end !== null) window.last = end;
        return first > 1;
      }));
    });
  }

  /// The page after a window short of its end (`chat.newer`): as many go at its start. Answers whether still newer
  /// ones exist.
  newer(station: string, id: number): Effect.Effect<boolean, CoreError> {
    return Effect.gen({ self: this }, function* () {
      const found = this.#window(station, id);
      if (!found || found[1].last === null) return false;
      const window = found[1];
      const after = window.last!;
      const latest = this.#latest(station, id);
      const to = Math.min(after + PAGE, latest);
      yield* this.#sync.channels.range(entriesOf(station, id), after + 1, to, { quiet: false });
      const held = this.#core.data.logRange("entry", station, String(id), after + 1, to);
      let last = after;
      while (last < to && held.has(last + 1)) last++;
      window.last = last >= latest ? null : last;
      window.caught = Math.max(window.caught, last);
      // What shows before WINDOW of it goes at its start.
      const start = this.#shownTo(station, id, last, window.first);
      if (start !== null) window.first = start;
      this.#core.store.invalidate({ topic: "thread", station, thread: id });
      return last < latest;
    });
  }

  /// The thread's latest page in place of its window (`chat.latest`).
  latest(station: string, id: number): Effect.Effect<void, CoreError> {
    return Effect.gen({ self: this }, function* () {
      const found = this.#window(station, id);
      if (!found || found[1].last === null) return;
      const latest = this.#latest(station, id);
      yield* this.#sync.channels.range(entriesOf(station, id), Math.max(1, latest - PAGE + 1), latest, { quiet: false });
      const held = this.#core.data.logRange("entry", station, String(id), Math.max(1, latest - PAGE), latest);
      let first = latest;
      while (first > 1 && held.has(first - 1) && first > latest - PAGE + 1) first--;
      found[1].first = first;
      found[1].last = null;
      found[1].at = null;
      found[1].atOffset = null;
      found[1].caught = latest;
      this.#core.store.invalidate({ topic: "thread", station, thread: id });
    });
  }

  /// The window of a chat about its entry `seq`, or the message said at `ts` (`chat.around`: a message found in it, one
  /// a quote quotes, to be shown): a page before it and one after, read now where not held; a message by its time looked
  /// for on the device, and where it is not there, in what of the chat is not on it yet (`bring`, while its station
  /// answers). The chat's list goes to it by itself (the UI's to do): answered with its number, null where the chat has
  /// it nowhere (the window as it was).
  around(station: string, id: number, seq: number | null, ts: string | null = null): Effect.Effect<{ seq: number | null }, CoreError> {
    return Effect.gen({ self: this }, function* () {
      let at = seq;
      if (at === null && ts !== null) {
        at = this.#core.data.messageAt(station, id, ts);
        if (at === null) {
          yield* this.bring(station, id);
          at = this.#core.data.messageAt(station, id, ts);
        }
      }
      if (at === null) return { seq: null };
      const found = this.#window(station, id);
      const latest = this.#latest(station, id);
      if (!found || at < 1 || at > latest) return { seq: null };
      const window = found[1];
      // Already in it, and not at its edge: left as it is (what is around it is on the page).
      const end = window.last ?? latest;
      if (at >= window.first && at <= end && (at - window.first >= AROUND || window.first === 1) && (end - at >= AROUND || window.last === null)) return { seq: at };
      const from = Math.max(at - PAGE, 1);
      const to = Math.min(at + PAGE - 1, latest);
      yield* this.#sync.channels.range(entriesOf(station, id), from, to, { quiet: false });
      const held = this.#core.data.logRange("entry", station, String(id), from, to);
      if (!held.has(at)) return { seq: null };
      let first = at;
      while (first > from && held.has(first - 1)) first--;
      let last = at;
      while (last < to && held.has(last + 1)) last++;
      window.first = first;
      window.last = last >= latest ? null : last;
      window.at = null;
      window.atOffset = null;
      window.caught = Math.max(window.caught, last);
      this.#core.store.invalidate({ topic: "thread", station, thread: id });
      return { seq: at };
    });
  }

  /// How much of a chat is on the device: `held` of its `of` entries, `whole` once all of it is (nothing left to read
  /// of it, none let go for room).
  held(station: string, id: number): { held: number; of: number; whole: boolean } {
    const data = this.#core.data;
    const whole = !data.evicted("entry", station, String(id)) && this.#sync.channels.next(entriesOf(station, id)) === null;
    return { held: data.logSpan("entry", station, String(id))?.count ?? 0, of: this.#latest(station, id), whole };
  }

  /// What of a chat is not on the device read onto it (`chat.bring`), while its station answers; how much of it is then.
  /// A person waits on it (a search in the chat): the station's background waits meanwhile, and what is idle there gives
  /// way (scheduler.ts `foregroundBegin`), its reads quiet all the same.
  bring(station: string, id: number): Effect.Effect<{ held: number; of: number; whole: boolean }, CoreError> {
    const reading = Effect.gen({ self: this }, function* () {
      const channel = entriesOf(station, id);
      if (this.#sync.link(station) && this.#sync.reachable(station)) {
        for (let read = this.#sync.channels.next(channel); read !== null; read = this.#sync.channels.next(channel)) {
          const came = yield* Effect.result(this.#sync.channels.read(channel, read, { quiet: true }));
          if (came._tag === "Failure" || came.success === 0) break;
        }
      }
      return this.held(station, id);
    });
    return Effect.acquireUseRelease(
      Effect.sync(() => this.#core.scheduler.foregroundBegin(station)),
      () => reading,
      (end) => Effect.sync(end),
    );
  }

  /// One more page of a chat's entries not on the device read onto it (the composer's history going further back than
  /// is held, `chat.said.mine`), while its station answers, a person waiting on it as `bring`: whether any came. None
  /// where the station is not reached now, or nothing is left to read.
  bringPage(station: string, id: number): Effect.Effect<boolean, CoreError> {
    const reading = Effect.gen({ self: this }, function* () {
      const channel = entriesOf(station, id);
      if (!this.#sync.link(station) || !this.#sync.reachable(station)) return false;
      const read = this.#sync.channels.next(channel);
      if (read === null) return false;
      const came = yield* Effect.result(this.#sync.channels.read(channel, read, { quiet: true }));
      return came._tag === "Success" && came.success > 0;
    });
    return Effect.acquireUseRelease(
      Effect.sync(() => this.#core.scheduler.foregroundBegin(station)),
      () => reading,
      (end) => Effect.sync(end),
    );
  }

  /// The messages of a chat that have every word of `query`, oldest first, with their words and how many times the
  /// words are in them (`chat.find`, `chat.outline.find`); and how much of the chat was looked in (`held`). `bring`:
  /// what is not on the device is read first (`bring`).
  found(station: string, id: number, query: string, bring: boolean): Effect.Effect<{ words: string[]; found: { seq: number; text: string; count: number }[]; held: number; of: number; whole: boolean }, CoreError> {
    return Effect.map(bring ? this.bring(station, id) : Effect.sync(() => this.held(station, id)), (held) => {
      const words = terms(query);
      const found = this.#core.data.findInThread(station, id, words).map(({ seq, text }) => {
        const lower = text.toLowerCase();
        let count = 0;
        for (const w of words) for (let i = lower.indexOf(w); i >= 0; i = lower.indexOf(w, i + w.length)) count++;
        return { seq, text, count };
      });
      return { words, found, ...held };
    });
  }

  /// The messages of a chat that have every word of `query` (`chat.find`), oldest first, each with how many times the
  /// words are in its text; and whether all the chat was looked in (`whole`: all of it is on the device), with how
  /// many of its entries were (`held` of `of`). `bring`: what is not on the device is read first, while its station
  /// answers.
  find(station: string, id: number, query: string, bring: boolean): Effect.Effect<{ words: string[]; hits: { seq: number; count: number }[]; held: number; of: number; whole: boolean }, CoreError> {
    return Effect.map(this.found(station, id, query, bring), ({ found, ...rest }) => ({ ...rest, hits: found.map(({ seq, count }) => ({ seq, count })) }));
  }

  /// Whether a thread topic's window reaches its end.
  atEnd(station: string, id: number): boolean {
    return this.#window(station, id)?.[1].last === null;
  }

  // ── a station's connection, sampled while shown ──

  /// Samples the station's connection for its `net` (every figure) or its `way` (how it is reached), one sampler for
  /// both: `way` goes out only when that changes, so what shows only how a station is reached (the stations' list) is
  /// not put out again with each reading.
  /// Single-station detail or diagnostics view opened/closed (`views.ts` `#p2pWarmChanged`).
  p2pWarmWanted(station: string, wanted: boolean): void {
    if (!wanted) {
      this.#p2pWarmWanted.delete(station);
      const fiber = this.#p2pWarmFibers.get(station);
      this.#p2pWarmFibers.delete(station);
      if (fiber !== undefined) this.#core.runner.fork(Fiber.interrupt(fiber));
      return;
    }
    this.#p2pWarmWanted.add(station);
    this.#tryWarmP2p(station);
  }

  /// Kick off a single background P2P warm-up once both conditions hold: single-station detail/diag is open AND Hub
  /// has confirmed this station online. Checked on view open and on every `way`/`net` sample tick so both arrival
  /// orders (detail-before-Hub and Hub-before-detail) warm reliably without dialing repeatedly on failure.
  #tryWarmP2p(station: string): void {
    if (!this.#p2pWarmWanted.has(station) || this.#p2pWarmFibers.has(station)) return;
    const warmP2p = this.#sync.wire.warmP2p;
    if (!warmP2p) return;
    const link = this.#sync.link(station);
    if (!link) return;
    const path = this.#sync.wire.way ? (this.#sync.wire.way(link.addr)?.path ?? null) : (this.#sync.wire.net?.(link.addr)?.path ?? null);
    if (path !== "hub") return;
    const hold = Effect.scoped(Effect.andThen(Effect.ignore(warmP2p.call(this.#sync.wire, link.addr)), Effect.never));
    this.#p2pWarmFibers.set(station, this.#core.runner.fork(hold));
  }

  #sampleNet(station: string, by: string): void {
    const running = this.#sampling.get(station);
    if (running) {
      const joiningNet = by === "net" && !running.by.has("net");
      running.by.add(by);
      if (joiningNet) running.sample();
      return;
    }
    const core = this.#core;
    const net: Topic = { topic: "net", station };
    const way: Topic = { topic: "way", station };
    let last: [number, NonNullable<ReturnType<NonNullable<StationsSync["wire"]["net"]>>>] | null = null;
    let samples: unknown[] = [];
    const bySet = new Set([by]);
    const sampleOnce = () => {
      this.#tryWarmP2p(station);
      const link = this.#sync.link(station);
      if (!bySet.has("net") && this.#sync.wire.way) {
        // Only `way` is shown (e.g. the stations list): read path/relay on the current link alone instead of polling
        // byte stats, backup-way measurements, and daily totals every NET_EVERY_MS.
        last = null;
        samples = [];
        const w = link ? (this.#sync.wire.way(link.addr) ?? null) : null;
        const was = link?.memory.get("net") ?? null;
        const reached = w !== null ? { path: w.path, relay: w.relay } : isObject(was) ? { path: was.path ?? null, relay: was.relay ?? null } : null;
        if (!this.#ways.has(station) || !equal(this.#ways.get(station), reached)) {
          this.#ways.set(station, reached);
          core.store.invalidate(way);
        }
        return;
      }
      const reading = link ? (this.#sync.wire.net?.(link.addr) ?? null) : null;
      const now = core.host.nowMs();
      const was = link?.memory.get("net") ?? null;
      let value: unknown = null;
      if (reading === null) {
        // No connection now (coming back, or the app just opened): how it went last is kept, the station's card saying
        // it is reconnecting.
        last = null;
        samples = [];
        value = was;
      } else {
        const since = last !== null && reading.rxBytes >= last[1].rxBytes && reading.txBytes >= last[1].txBytes ? last : null;
        const p2pDelta = reading.p2p && since !== null ? packetsSince(since[1].p2p?.packets ?? null, reading.p2p.packets) : null;
        if (since) {
          const secs = Math.max((now - since[0]) / 1000, 0.001);
          samples.push({
            at: Math.round(now),
            rttMs: reading.rttMs,
            rxBps: Math.round((reading.rxBytes - since[1].rxBytes) / secs),
            txBps: Math.round((reading.txBytes - since[1].txBytes) / secs),
            ...packetsSince(since[1].packets, reading.packets),
            ...(p2pDelta ? { p2pSent: p2pDelta.sent, p2pLost: p2pDelta.lost } : {}),
          });
        } else samples = [];
        while (samples.length > NET_KEPT) samples.shift();
        const measured = reading.measured ? { measuring: reading.measured.measuring, relays: reading.measured.relays.map(([relay, ms]) => ({ relay, rttMs: ms })), moved: reading.measured.moved } : null;
        let p2p: Record<string, unknown> | undefined;
        if (reading.p2p) {
          let p2pSent = 0;
          let p2pLost = 0;
          for (const s of samples) {
            p2pSent += typeof get(s, "p2pSent") === "number" ? (get(s, "p2pSent") as number) : 0;
            p2pLost += typeof get(s, "p2pLost") === "number" ? (get(s, "p2pLost") as number) : 0;
          }
          p2p = { path: reading.p2p.path, relay: reading.p2p.relay, rttMs: reading.p2p.rttMs, sent: p2pSent, lost: p2pLost, ...(reading.p2p.standby ? { standby: true } : {}) };
        }
        value = { path: reading.path, relay: reading.relay, rttMs: reading.rttMs, rxBytes: reading.rxBytes, txBytes: reading.txBytes, samples: [...samples], measured, todayRxBytes: reading.today?.[0] ?? null, todayTxBytes: reading.today?.[1] ?? null, lan: reading.lan ?? [], ...(p2p !== undefined ? { p2p } : {}) };
        last = [now, reading];
      }
      if (!this.#sampled.has(station) || !equal(was, value)) {
        this.#sampled.add(station);
        if (link && value !== null) link.memory.set("net", value);
        core.store.invalidate(net);
      }
      // How it is reached: what changes seldom, apart from its figures.
      const reached = isObject(value) ? { path: value.path ?? null, relay: value.relay ?? null } : null;
      if (!this.#ways.has(station) || !equal(this.#ways.get(station), reached)) {
        this.#ways.set(station, reached);
        core.store.invalidate(way);
      }
    };
    const sample = Effect.sync(sampleOnce);
    // A measurement shown on screen: sampled while it is shown, the last reading kept to show from as the app opens
    // again (the station's card dimmed while it is reached anew). Not while the app is out of view: a phone
    // in a pocket samples nothing (it was most of what the core did there, 2026-10-19).
    const inView = Effect.suspend(() => core.attention?.attend.untilShown() ?? Effect.void);
    const fiber = core.runner.fork(Effect.forever(Effect.andThen(inView, Effect.andThen(sample, laterSleep(NET_EVERY_MS)))));
    this.#sampling.set(station, { fiber, by: bySet, sample: sampleOnce });
  }

  /// The station's `net` or `way` stopped: its sampler goes once neither is started.
  #unsampleNet(station: string, by: string): void {
    const running = this.#sampling.get(station);
    if (!running) return;
    running.by.delete(by);
    if (running.by.size > 0) return;
    this.#core.runner.interrupt(running.fiber as Fiber.Fiber<unknown, unknown>);
    this.#sampling.delete(station);
  }

  /// Told entries (an event) of a thread: they come in with a motion.
  tell(station: string, id: number, entries: unknown[]): void {
    const k = `${station}\u0001${id}`;
    let set = this.told.get(k);
    if (!set) {
      set = new Set();
      this.told.set(k, set);
    }
    for (const e of entries) {
      const n = nOf(e);
      if (n !== null) set.add(n);
    }
  }

  static isObject = isObject;
}
