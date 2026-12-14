// Where the viewer's attention is, and what follows from it (the `notify` topic, `client.focus`): a
// chat's unread line, what is read, what comes in with a motion while a chat shows, which notices a page shows now,
// and the workspace the viewer is in. Whether notifications are on, whether the system was asked, and which
// workspaces are heard of, are kept on the device.
import { Marks } from "./reactive.ts";
import { Deferred, Effect } from "effect";
import type { ChatOf, FocusCall, Permission } from "./attend-parse.ts";
import type { Host } from "./host.ts";
import type { ClientId } from "./protocol.ts";
import { t } from "./i18n.ts";
import { parseJson, toJsonBytes } from "./util.ts";
import { ofAddress } from "./workspace.ts";

// deno-lint-ignore no-explicit-any
type J = any;

/// Sorted disjoint inclusive `[lo, hi]` ranges of sequence numbers for one open visit (O(1) append/merge at monotonic tail, O(log k) lookup, O(k) mid-array insert; exact fidelity for sparse sequences, cleared on visit end).
class SeqRanges {
  readonly #ranges: [number, number][] = [];
  clear(): void {
    this.#ranges.length = 0;
  }
  get size(): number {
    return this.#ranges.length;
  }
  has(n: number): boolean {
    let lo = 0;
    let hi = this.#ranges.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const r = this.#ranges[mid]!;
      if (n < r[0]) hi = mid - 1;
      else if (n > r[1]) lo = mid + 1;
      else return true;
    }
    return false;
  }
  add(n: number): void {
    const r = this.#ranges;
    const len = r.length;
    if (len > 0) {
      const last = r[len - 1]!;
      if (n > last[1] + 1) {
        r.push([n, n]);
        return;
      }
      if (n === last[1] + 1) {
        last[1] = n;
        return;
      }
      if (n >= last[0]) return;
    }
    let lo = 0;
    let hi = len;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (r[mid]![1] < n) lo = mid + 1;
      else hi = mid;
    }
    const i = lo;
    if (i < len && r[i]![0] <= n && n <= r[i]![1]) return;
    const mergePrev = i > 0 && r[i - 1]![1] + 1 === n;
    const mergeNext = i < len && n + 1 === r[i]![0];
    if (mergePrev && mergeNext) {
      r[i - 1]![1] = r[i]![1];
      r.splice(i, 1);
    } else if (mergePrev) {
      r[i - 1]![1] = n;
    } else if (mergeNext) {
      r[i]![0] = n;
    } else {
      r.splice(i, 0, [n, n]);
    }
  }
}

/// Where the settings are kept (host storage).
const KEY = "notify";
/// A notice no page took this long is not shown any more.
const SHOW_FOR_MS = 30_000;

/// Which notices are shown: a card or an agent needing them (wait, block), something gone
/// wrong, a turn done (never, only while no page of the app is in front, or always), someone else saying something,
/// or a session falling back to a pay-as-you-go account (billed, off by default).
export type Kinds = { wait: boolean; failed: boolean; done: "off" | "away" | "always"; message: boolean; billed: boolean };
export const ALL_KINDS: Kinds = { wait: true, failed: true, done: "away", message: true, billed: false };

/// `preview`: a notice says what was said; off, only what kind of thing happened (as a phone's 「显示预览」). `muted`:
/// the workspaces not heard of (each one is unless turned off, those joined later too).
type Settings = { on: boolean; asked: boolean; kinds: Kinds; preview: boolean; muted: string[] };

/// The workspaces turned off, as kept or given: `changes` (a workspace's id → heard of) on top of `base`.
function mutedOf(base: string[], changes: J): string[] {
  const muted = new Set(base.filter((w) => typeof w === "string"));
  if (changes !== null && typeof changes === "object") for (const [w, on] of Object.entries(changes)) if (typeof on === "boolean") on ? muted.delete(w) : muted.add(w);
  return [...muted].sort();
}

/// Kinds as given (or kept): what is not given stays as `base` has it.
export function kindsOf(v: J, base: Kinds = ALL_KINDS): Kinds {
  const k = v !== null && typeof v === "object" ? v : {};
  const flag = (name: "wait" | "failed" | "message" | "billed") => (typeof k[name] === "boolean" ? k[name] : base[name]);
  return { wait: flag("wait"), failed: flag("failed"), done: ["off", "away", "always"].includes(k.done) ? k.done : base.done, message: flag("message"), billed: flag("billed") };
}

/// A notice's body with `preview` off: what kind of thing happened, not what was said.
function hidden(kind: unknown): string {
  return t(kind === "wait" || kind === "block" || kind === "approve" ? "core-misc.notice.hidden.wait" : kind === "failed" ? "core-misc.notice.hidden.failed" : kind === "message" ? "core-misc.notice.hidden.message" : kind === "billed" ? "core-misc.notice.hidden.billed" : "core-misc.notice.hidden.done");
}

function is(c: ChatOf, station: string, thread: number | null, session: string | null): boolean {
  return c.station === station && ((thread !== null && c.thread === thread) || (session !== null && c.session === session));
}

/// What one UI shows. `hid`: it said outright it is out of view (`visible: false`), as against never saying (`shownNow`).
type Focus = { visible: boolean; hid: boolean; focused: boolean; chat: ChatOf | null; workspace: string | null };

function workspaceOf(f: Focus): string | null {
  return f.workspace ?? (f.chat ? ofAddress(f.chat.station) : null);
}

/// The workspaces a window looks at: the one it says and that of the chat it shows, which may be another's (a chat
/// opened from a link, a search of every workspace or a leader's sub-chat): its stations are followed while it is shown
/// (`StationsSync.linksWorkspace` with `prefs.otherWorkspaces` off), or its execution history is never read.
function workspacesOf(f: Focus): string[] {
  const said = workspaceOf(f);
  const ofChat = f.chat ? ofAddress(f.chat.station) : null;
  return [...(said !== null ? [said] : []), ...(ofChat !== null && ofChat !== said ? [ofChat] : [])];
}

/// A chat shown: from when, and up to where it had been read then.
type Visit = {
  at: number;
  read: number;
  session: string | null;
  top: number;
  openTop: number;
  said: Set<number>;
  liveSeen: SeqRanges;
  visible: boolean;
  /// Come into view again: what it holds by then came while it was not (`top` is taken up to it as it is next made).
  again: boolean;
  settledEpoch: number | null;
  statuses: Map<string, string>;
  turns: Map<string, { id: string; since: number | null }>;
  started: Set<string>;
  /// Made here as it showed (its station had no thread for it yet): an agent first seen at work in it started while it
  /// shows, as none was there before; until it is out of view.
  made: boolean;
};

/// What a chat's value asks of the core once computed: a read position recorded (its end shown on a page in front).
export type Due = { read: { thread: number; seq: number } };

export class Attend {
  /// What reads the settings and what is to be shown (`settings`), or where the UIs are (`focus`): made again as they
  /// change (reactive.ts).
  readonly #seen = new Marks();
  readonly #host: Host;
  #settings: Settings;
  #pushing = false;
  /// What the system lets this device do, as its app last said (`notify.permission`); not kept: said again each start.
  #permission: Permission = "unknown";
  /// What each UI's windows show, by the UI and its window (`client.focus`'s `window`, 0 where it says none): one app
  /// with one link and many windows is one UI, its windows each a focus of its own that another of its windows never
  /// changes. A UI with no window left is not kept.
  readonly #focus = new Map<ClientId, Map<number, Focus>>();
  /// Done when a page comes into view again (`untilShown`).
  #shownAgain = Deferred.makeUnsafe<void>();
  /// Done when no page is in view any more (`untilHidden`).
  #hiddenNow = Deferred.makeUnsafe<void>();
  readonly visits = new Map<string, Visit>();
  readonly #reads = new Map<string, number>();
  #show: [J, number][] = [];
  /// Chats being made, shown before their station has a thread for them, by station and session: their agents, once
  /// there, start while they show.
  readonly #making = new Set<string>();

  private constructor(host: Host, settings: Settings) {
    this.#host = host;
    this.#settings = settings;
  }

  static load(host: Host): Effect.Effect<Attend> {
    return Effect.map(Effect.orElseSucceed(host.storageGet(KEY), () => null), (bytes) => {
      const kept = parseJson(bytes) as J;
      const settings = kept && typeof kept.on === "boolean" ? { on: kept.on, asked: kept.asked === true, kinds: kindsOf(kept.kinds), preview: kept.preview !== false, muted: Array.isArray(kept.muted) ? mutedOf(kept.muted, null) : [] } : { on: true, asked: false, kinds: { ...ALL_KINDS }, preview: true, muted: [] };
      return new Attend(host, settings);
    });
  }

  on(): boolean {
    this.#seen.read("settings");
    return this.#settings.on;
  }

  /// What this device shows of notices, as its push registration says it (the cloud makes a push to it so).
  shows(): { kinds: Kinds; preview: boolean; muted: string[] } {
    this.#seen.read("settings");
    return { kinds: { ...this.#settings.kinds }, preview: this.#settings.preview, muted: [...this.#settings.muted] };
  }

  /// Whether a workspace's notices are heard of on this device.
  heard(workspace: string): boolean {
    this.#seen.read("settings");
    return !this.#settings.muted.includes(workspace);
  }

  /// The `notify` topic: the settings, whether this device should hold a push registration, what to show now.
  /// `nameOf`: a workspace's name, put before the title of a notice of a workspace the viewer is not in.
  value(nameOf: (workspace: string) => string | null = () => null): J {
    this.#seen.read("settings");
    const now = this.#host.nowMs();
    const show = this.#show.filter(([, at]) => now - at < SHOW_FOR_MS).map(([n]) => {
      const out = this.#settings.preview ? structuredClone(n) : { ...structuredClone(n), body: hidden(n.kind) };
      return { ...out, title: this.titled(of(n), out.title, nameOf) };
    });
    return { on: this.#settings.on, asked: this.#settings.asked, push: this.#settings.on, kinds: { ...this.#settings.kinds }, preview: this.#settings.preview, muted: [...this.#settings.muted], permission: this.#permission, show };
  }

  /// A notice's title as shown: of a workspace the viewer is not in, that workspace's name first.
  titled(workspace: string, title: unknown, nameOf: (workspace: string) => string | null): string {
    const text = typeof title === "string" ? title : "";
    const name = workspace === "" || this.#currentHas(workspace) ? null : nameOf(workspace);
    return name ? t("core-misc.notice.elsewhere", { workspace: name, title: text }) : text;
  }

  /// Changes the settings and keeps them; `workspaces`: a workspace's id → heard of, each given changing.
  set(on: boolean | null, asked: boolean | null, kinds: J = null, preview: boolean | null = null, workspaces: J = null): Effect.Effect<void> {
    const s = { on: on ?? this.#settings.on, asked: asked ?? this.#settings.asked, kinds: kinds === null ? this.#settings.kinds : kindsOf(kinds, this.#settings.kinds), preview: preview ?? this.#settings.preview, muted: mutedOf(this.#settings.muted, workspaces) };
    this.#settings = s;
    if (!s.on) this.#show = [];
    else this.#show = this.#show.filter(([n]) => this.heard(of(n)));
    this.#seen.touch("settings");
    return Effect.ignore(this.#host.storageSet(KEY, toJsonBytes(s)), { log: "Unhandled", message: "attention kept" });
  }

  /// The app found what the system allows; whether that changed.
  permit(state: Permission): boolean {
    if (state === this.#permission) return false;
    this.#permission = state;
    this.#seen.touch("settings");
    return true;
  }

  setPushing(on: boolean): void {
    this.#pushing = on;
  }

  /// Every window of every UI.
  #windows(): Focus[] {
    const out: Focus[] = [];
    for (const windows of this.#focus.values()) for (const f of windows.values()) out.push(f);
    return out;
  }

  /// Any page in view.
  seen(): boolean {
    this.#seen.read("focus");
    return this.#windows().some((f) => f.visible);
  }

  /// Any page in view, or none said where it is (a UI that never says is taken as looking): what is measured only to
  /// be shown (a station's connection) is measured only then.
  shown(): boolean {
    this.#seen.read("focus");
    return this.#focus.size === 0 || this.seen();
  }

  /// Whether any page may be in view, without recording a reactive read (the mesh's `isStationIdle`): false only once
  /// some UI said where it is and every window of every UI said outright it is hidden (`visible: false`, not merely out
  /// of focus); a window that never said whether it is in view counts as looking.
  shownNow(): boolean {
    return this.#focus.size === 0 || this.#windows().some((f) => !f.hid);
  }

  /// Returns once a page is in view (at once if one is).
  untilShown(): Effect.Effect<void> {
    return this.shown() ? Effect.void : Deferred.await(this.#shownAgain);
  }

  /// Returns once no page is in view (never while one is).
  untilHidden(): Effect.Effect<void> {
    return this.shown() ? Deferred.await(this.#hiddenNow) : Effect.void;
  }

  /// Told whether a page is in view each time the UIs say where they are (the store's `inView`).
  inView: (shown: boolean) => void = () => {};
  /// Told whenever a UI's focus or workspace changes (after `inView`).
  onFocus: () => void = () => {};

  #told(): void {
    this.inView(this.shown());
    if (!this.shown()) {
      Deferred.doneUnsafe(this.#hiddenNow, Effect.void);
      this.#hiddenNow = Deferred.makeUnsafe<void>();
      return;
    }
    Deferred.doneUnsafe(this.#shownAgain, Effect.void);
    this.#shownAgain = Deferred.makeUnsafe<void>();
  }

  /// Whether a notice of this kind is shown at all; `inFront`: a page of the app is in front (a turn done is shown
  /// then only with `done: always`).
  wants(kind: unknown, inFront: boolean): boolean {
    const k = this.#settings.kinds;
    if (kind === "wait" || kind === "block" || kind === "approve") return k.wait;
    if (kind === "failed") return k.failed;
    if (kind === "message") return k.message;
    if (kind === "billed") return k.billed;
    return k.done === "always" || (k.done === "away" && !inFront);
  }

  /// Any page in front: shown and focused.
  #inFront(): boolean {
    return this.#windows().some((f) => f.visible && f.focused);
  }

  /// The workspaces the viewer is in; null while no UI says.
  current(): Set<string> | null {
    this.#seen.read("focus");
    return this.currentWorkspaces();
  }

  /// The workspaces the viewer is in, without recording a reactive read; null while no UI says.
  currentWorkspaces(): Set<string> | null {
    const ofUis = (inView: boolean) => new Set(this.#windows().filter((f) => f.visible || !inView).flatMap(workspacesOf));
    const shown = ofUis(true);
    const all = shown.size === 0 ? ofUis(false) : shown;
    return all.size > 0 ? all : null;
  }

  /// The station addresses whose chats are currently shown in a visible UI, without recording a reactive read.
  focusedStations(): Set<string> {
    const out = new Set<string>();
    for (const f of this.#windows()) if (f.visible && f.chat !== null) out.add(f.chat.station);
    return out;
  }

  #currentHas(workspace: string): boolean {
    const c = this.current();
    return c === null || c.has(workspace);
  }

  /// A UI's window's focus changed (`closed`: that window went away, as `gone` takes a UI, its other windows kept).
  focus(client: ClientId, call: FocusCall): void {
    let windows = this.#focus.get(client);
    if (call.closed) {
      if (!windows?.delete(call.window)) return;
      if (windows.size === 0) this.#focus.delete(client);
      this.#moved();
      return;
    }
    if (!windows) {
      windows = new Map();
      this.#focus.set(client, windows);
    }
    let f = windows.get(call.window);
    if (!f) {
      f = { visible: false, hid: false, focused: false, chat: null, workspace: null };
      windows.set(call.window, f);
    }
    if (call.visible !== null) {
      f.visible = call.visible;
      f.hid = !call.visible;
    }
    if (call.focused !== null) f.focused = call.focused;
    if (call.left !== null && f.chat !== null && is(f.chat, call.left.station, call.left.thread, call.left.session)) f.chat = null;
    if (call.chat !== undefined) f.chat = call.chat;
    if (call.workspace !== null) f.workspace = call.workspace;
    this.#moved();
  }

  /// A UI went away, every window of it.
  gone(client: ClientId): void {
    this.#focus.delete(client);
    this.#moved();
  }

  #moved(): void {
    this.#endVisits();
    this.#told();
    this.onFocus();
    this.#seen.touch("focus");
  }

  #endVisits(): void {
    const focus = this.#windows();
    for (const [key, v] of [...this.visits]) {
      const at = key.indexOf("\u0001");
      const station = key.slice(0, at);
      const thread = Number(key.slice(at + 1));
      const showing = focus.filter((f) => f.chat !== null && is(f.chat, station, thread, v.session));
      const visible = showing.some((f) => f.visible);
      if (visible !== v.visible) {
        v.said.clear();
        v.started.clear();
        v.statuses.clear();
        v.turns.clear();
        v.settledEpoch = null;
        v.made = false;
        if (visible) v.again = true;
        v.visible = visible;
      }
      if (showing.length === 0) this.visits.delete(key);
    }
    for (const key of [...this.#making]) {
      const at = key.indexOf("\u0001");
      if (!focus.some((f) => f.visible && f.chat !== null && is(f.chat, key.slice(0, at), null, key.slice(at + 1)))) this.#making.delete(key);
    }
  }

  #showing(station: string, thread: number | null, session: string | null): Focus[] {
    return this.#windows().filter((f) => f.chat !== null && is(f.chat, station, thread, session));
  }

  /// A chat's value as computed, with its unread line (and what was said and started while it showed) put in, and
  /// what it asks of the core.
  chat(station: string, session: string | null, value: J, stream?: { catching?: boolean; epoch?: number }): { due: Due[]; value: J } {
    this.#seen.read("focus");
    const due: Due[] = [];
    const thread = value?.thread?.id;
    if (typeof thread !== "number") {
      // (being made, shown: its agents, there once it is made, start while it shows)
      if (session !== null && this.#showing(station, null, session).some((f) => f.visible)) this.#making.add(`${station}\u0001${session}`);
      return { due, value };
    }
    const shown = this.#showing(station, thread, session);
    const known = typeof value.thread.read === "number" ? value.thread.read : 0;
    const messages: J[] = Array.isArray(value.messages) ? value.messages : [];
    const seq = (m: J) => (typeof m?.seq === "number" ? m.seq : 0);
    // (a notice folding failures said alike stands for them all, to its last: views.ts foldNotices)
    const endSeq = (m: J) => (typeof m?.notice?.lastSeq === "number" ? m.notice.lastSeq : seq(m));
    const now = this.#host.nowMs();
    const more = value.more === true;
    const unreadLine = (read: number, opened: number, liveSeen?: SeqRanges) => {
      if (more && (messages.length === 0 || seq(messages[0]) > read + 1)) return null;
      const m = messages.find((x) => endSeq(x) > read && typeof x.createdAt === "number" && x.createdAt <= opened && x.mine !== true && !(liveSeen?.has(seq(x)) ?? false));
      return m === undefined ? null : seq(m);
    };
    const out: J = { ...value, unreadAbove: false };
    if (shown.length === 0) {
      out.unreadLine = unreadLine(known, now);
      return { due, value: out };
    }
    const key = `${station}\u0001${thread}`;
    const newest = messages.length > 0 ? endSeq(messages[messages.length - 1]) : 0;
    const offline = value.offline === true;
    const catching = stream?.catching === true;
    const epoch = stream?.epoch ?? 0;
    let visit = this.visits.get(key);
    if (!visit) {
      const made = session !== null && this.#making.delete(`${station}\u0001${session}`);
      visit = {
        at: now,
        read: known,
        session,
        top: newest,
        openTop: Math.max(newest, typeof value.thread?.last === "number" ? value.thread.last : 0, typeof value.lastEntry === "number" ? value.lastEntry : 0, ...(Array.isArray(value.told) ? value.told.filter((x: unknown): x is number => typeof x === "number") : [])),
        said: new Set(),
        liveSeen: new SeqRanges(),
        visible: shown.some((f) => f.visible),
        again: false,
        settledEpoch: !offline && !catching ? epoch : null,
        statuses: new Map(),
        turns: new Map(),
        started: new Set(),
        made,
      };
      this.visits.set(key, visit);
    }
    // Said: what its station's stream told as it happened (`caught` stops before it: station/topics.ts) after what the
    // chat held as it came into view. What a stream told again as it resumed, a read caught up on, or what came while it
    // was out of view is not; told by the stream's own facts, never by the station's clock against this device's.
    const livePrevTop = visit.top;
    if (visit.again) {
      visit.top = Math.max(visit.top, newest);
      visit.again = false;
    }
    const prevTop = visit.top;
    const caught = typeof value.caught === "number" ? value.caught : 0;
    const told: Set<number> | null = Array.isArray(value.told) ? new Set(value.told) : null;
    if (told !== null && value.newer === true) {
      for (const n of told) {
        if (n > caught && n > visit.openTop && n > newest) {
          visit.liveSeen.add(n);
        }
      }
    }
    let anyLiveMessage = false;
    for (const m of messages) {
      const n = seq(m);
      const explicitlyTold = told !== null && told.has(n);
      if (n > caught && n > visit.openTop && (explicitlyTold || (told === null && n > livePrevTop))) {
        if (typeof m.createdAt === "number" && m.createdAt <= visit.at) {
          visit.liveSeen.add(n);
        }
        if (n > livePrevTop && n > prevTop && visit.visible) {
          visit.said.add(n);
          anyLiveMessage = true;
        }
      }
    }
    visit.top = Math.max(visit.top, newest);
    if (messages.some((m) => visit.said.has(seq(m)))) out.messages = messages.map((m) => (visit.said.has(seq(m)) ? { ...m, said: true } : m));
    const caughtUpMessages = newest > prevTop && !anyLiveMessage;
    const isCatchUp = offline || catching || epoch !== visit.settledEpoch || caughtUpMessages;
    if (offline || catching) visit.settledEpoch = null;
    else visit.settledEpoch = epoch;
    const agents: J[] = Array.isArray(value.agents) ? value.agents : [];
    const started: J[] = [];
    for (const a of agents) {
      const k = a?.session?.key;
      if (typeof k !== "string") continue;
      const status = typeof a.status === "string" ? a.status : "";
      const working = status === "running" || status === "queued";
      const curId = typeof a?.session?.lastTurn?.id === "string" ? a.session.lastTurn.id : "";
      const curSince = typeof a?.since === "number" ? a.since : null;
      const was = visit.statuses.get(k);
      const prevTurn = visit.turns.get(k);
      visit.statuses.set(k, status);
      const newTurn =
        prevTurn !== undefined &&
        ((curId !== "" && prevTurn.id !== "" && curId !== prevTurn.id) ||
          (curSince !== null && prevTurn.since !== null && curSince !== prevTurn.since));
      if (curId !== "" || curSince !== null) {
        visit.turns.set(k, {
          id: curId !== "" ? curId : (prevTurn?.id ?? ""),
          since: curSince ?? prevTurn?.since ?? null,
        });
      } else if (!working) {
        visit.turns.delete(k);
      }
      const wasWorking = was === "running" || was === "queued";
      if (!working) visit.started.delete(k);
      // (one first seen at work: at work already as the chat came into view, unless the chat was made as it showed)
      else if (!isCatchUp && (was === undefined ? visit.made : (!wasWorking || newTurn)) && visit.visible) visit.started.add(k);
      if (visit.started.has(k)) started.push(a);
    }
    if (started.length > 0) out.agents = agents.map((a) => (started.includes(a) ? { ...a, started: true } : a));
    out.unreadLine = unreadLine(visit.read, visit.at, visit.liveSeen);
    // Read only on a page in front (shown and focused): a window left open on the chat behind others, or on another
    // screen, is not being looked at. Read up to its newest while its end shows, and up to a message shown whole
    // (`seen`) whether the end does or not: a message seen whole is read.
    // Its end shown with every message it shows laid out (`endSeq` up to the newest shown, or not said: a client from
    // before it) reads past what follows that is never shown (`tail`: the last entry loaded, the page at its end:
    // letters, notices folded under a message, edits): its station counts them unread (`said`) and nothing else would
    // ever read them. A message shown not laid out yet (`endSeq` short of the newest) is never read past.
    const short = value.newer === true;
    const last = typeof value.lastEntry === "number" ? value.lastEntry : 0;
    const tail = !short && last > newest ? last : newest;
    let upTo = 0;
    for (const f of shown) {
      if (!f.visible || !f.focused || f.chat === null) continue;
      if (!short && f.chat.end === true) {
        const endAt = typeof f.chat.endSeq === "number" ? Math.min(f.chat.endSeq, newest) : newest;
        upTo = Math.max(upTo, endAt >= newest ? tail : endAt);
      }
      if (typeof f.chat.seen === "number") upTo = Math.max(upTo, Math.min(f.chat.seen, newest));
    }
    if (upTo > known) {
      const sent = this.#reads.get(key) ?? 0;
      if (sent < upTo) {
        this.#reads.set(key, upTo);
        due.push({ read: { thread, seq: upTo } });
      }
    }
    return { due, value: out };
  }

  /// What was due could not be done: asked again the next time.
  failed(station: string, due: Due): void {
    this.#reads.delete(`${station}\u0001${due.read.thread}`);
  }

  /// Notices new since the last look: whether any is to be shown now. `listened`: a page takes what is shown.
  noticed(added: J[], listened: boolean): boolean {
    if (!this.on() || !listened) return false;
    if (this.#pushing && !this.seen()) return false;
    const now = this.#host.nowMs();
    this.#show = this.#show.filter(([, at]) => now - at < SHOW_FOR_MS);
    const before = this.#show.length;
    for (const n of added) {
      if (!this.heard(of(n)) || !this.wants(n.kind, this.#inFront())) continue;
      const station = typeof n.station === "string" ? n.station : "";
      const looking = this.#showing(station, typeof n.thread === "number" ? n.thread : null, typeof n.session === "string" ? n.session : null).some((f) => f.visible && f.focused);
      if (!looking) this.#show.push([structuredClone(n), now]);
    }
    if (this.#show.length <= before) return false;
    this.#seen.touch("settings");
    return true;
  }

  /// A page takes a notice to show: the first to ask.
  claim(id: string): boolean {
    const before = this.#show.length;
    this.#show = this.#show.filter(([n]) => n.id !== id);
    if (this.#show.length >= before) return false;
    this.#seen.touch("settings");
    return true;
  }

  /// A push came: shown unless notifications are off, a page is in view, its kind is off, or its workspace is.
  pushed(workspace: string | null, kind: string | null = null): boolean {
    return this.on() && !this.seen() && (kind === null || this.wants(kind, false)) && (workspace === null || this.heard(workspace));
  }
}

function of(notice: J): string {
  return typeof notice?.workspace === "string" ? notice.workspace : ofAddress(typeof notice?.station === "string" ? notice.station : "");
}
