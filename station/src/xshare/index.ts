// Chats shared with other workspaces. As stations share profiles and skills (share/index.ts), it
// is between the stations only, over the station transport; the control plane says nothing of it beyond each
// workspace's own stations.
//
// - The station a chat is on (its host) keeps whom it is shared with (stillfail.db `chat_shares`), the stations of each
//   of those workspaces (state.json `guests`: given first by the client of the person who shared it, a member of both,
//   then kept current by those stations themselves, `xshare.roster`), and which of them it told of which version
//   (`hosted[chat].told`). It tells each (`xshare.changed`) when a chat is shared, changed or no longer, the ones that
//   did not answer again later; and answers their reads and writes of the chats shared with them, nothing else.
// - A station a chat is shared with keeps which station it is from (`borrowed`), asks that station once a run what it
//   shares (`xshare.list`), and tells it the stations of its workspace whenever they change. It takes a station's word
//   only once a member of its workspace said to (`hosts`, PUT /xshare/hosts on one of its stations; the others ask that
//   one, `xshare.trusts`).
// - A session that wrote to a session of another workspace may be answered by it (`replies`): that station may send it
//   messages, for the workspace there it wrote to (`<workspace>/<station>`) alone.
// - Each of these lapses once unused for XSHARE_IDLE_MS (6 hours): a chat's share with a workspace whose agents neither
//   read it nor wrote to it (store/store.ts `used`; a person shares it again), and an answer to a session that neither
//   wrote nor was answered (`answered`).
// - A station in several workspaces: a chat shared from here is its own workspace's (what its
//   link names); one shared with this station is the workspace's that took it (`as`: the workspace a member of which
//   said to take chats from its host, which its sessions alone see), the home one for what was kept before.
// - Every request to a station of another workspace says which of the calling station's workspaces it is for (`as`,
//   `OutsideRequest`; the home one too): what is shared with that workspace, and what answers that workspace's sessions
//   may give, are all it reaches. One that does not say is refused (`MISSING_CALLER_WORKSPACE`): a station in several
//   workspaces would otherwise reach what is shared with any of them. A host's own notices (`xshare.changed`) name the
//   workspace they are of instead (`from`). A chat shared with another workspace of this same station is listed there
//   without being asked of anyone.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "effect";
import type { Cloud } from "../cloud/state.ts";
import { Refused } from "../jobs/remote.ts";
import { Fibers } from "../ops/fibers.ts";
import { PrivateFile } from "../ops/files.ts";
import { log } from "../ops/log.ts";
import { lapsedMessage, parseXshareIdleMs, XSHARE_IDLE_MS } from "../store/rows.ts";
import { callerWorkspace, chatMovedError, MISSING_TARGET_WORKSPACE, type OutsideRequest, type PeerDeliveryRequest, type PeerRequest, validateWirePeerRequest } from "../sessions/others.ts";
import type { HandedChat } from "../store/store.ts";
import type { ChatShare, Store } from "../store/store.ts";

type Json = any;

/// What could not be told because another station did not answer is told again after this, then twice as long each
/// time up to RETRY_MAX_MS (only while there is).
const RETRY_MS = 60_000;
const RETRY_MAX_MS = 30 * 60_000;
/// At most this many workspaces for one chat, stations for one workspace, sessions answered from outside.
const MAX_TO = 16;
const MAX_STATIONS = 64;
const MAX_REPLIES = 2000;
/// What a station of another workspace may ask (besides a host's `xshare.changed`): each names its caller's workspace.
const OUTSIDE_METHODS = new Set(["describe", "xshare.list", "xshare.roster", "session.read", "session.file", "session.put", "session.message"]);

export type Station = { id: string; name: string };
/// A workspace a chat is shared with, as the client that shared it names it.
export type Target = { workspace: string; name: string; stations: Station[] };
/// A chat of another workspace shared with this one, as the agents' chat_list shows it.
/// `as`: the workspace of this station's it is shared with (absent: the home one, as kept before).
export type Borrowed = { workspace: string; workspaceName: string; station: string; chat: string; title: string; link: string; write: boolean; version: number; as?: string };
/// A chat's share as the pages are told it.
type Shown = Omit<ChatShare, "to" | "thread"> & { to: { workspace: string; name: string }[]; idleMs?: number };
type Guest = { name: string; stations: Record<string, string> };
type Hosted = { version: number; hash: string; told: Record<string, number>; from?: string; staleFrom?: Record<string, string[]>; guests?: Record<string, Guest> };
/// `as`: the workspace of this station's whose member said so (absent: the home one, as kept before).
type Host = { workspace: string; name: string; stationName: string; as?: string };
type State = {
  /// Legacy station-wide guest stations (read-only fallback for pre-per-chat shares): id → name.
  guests: Record<string, Guest>;
  /// Each chat shared from here: its version, and each `<workspace>/<station>` (legacy `<station>`) told of it at which version.
  hosted: Record<string, Hosted>;
  /// Chats shared with this station's workspaces, by `<as>/<station>/<workspace>/<chat>`
  /// (`<station>/<chat>` and `<as>/<station>/<chat>` kept from before).
  borrowed: Record<string, Borrowed>;
  /// Stations of other workspaces a member said this workspace takes chats from, by `<as>/<station>/<workspace>`
  /// (`<station>` and `<as>/<station>` kept from before).
  hosts: Record<string, Host>;
  /// Sessions here that wrote to another workspace's, and where they wrote to, `<workspace>/<station>` (that station
  /// may answer them for that workspace only; a bare `<station>` kept from before is dropped: it said no workspace).
  replies: Record<string, string[]>;
  /// When each of those last wrote there or was answered from there, by session and `<workspace>/<station>` (none kept
  /// from before: when this station started).
  answered: Record<string, Record<string, number>>;
  /// The stations of this station's workspace each host was told last, as their hash, by `<as>/<host>/<workspace>`.
  roster: Record<string, string>;
};

export type XshareDeps = {
  data: string;
  store: Store;
  /// Which workspaces this station is in, their stations (cloud.json).
  cloud: Cloud;
  /// The workspace a chat of this station is in (by the session key its link names); absent: the home one.
  chatWs?: (chat: string) => string | null;
  /// A request to another station: of this workspace, or of another with `request.workspace` its.
  ask: (station: string, request: Json) => Promise<Json>;
  /// The link and the title a chat goes by (by the session key its link names); a link is null outside a workspace.
  link: (chat: string) => string | null;
  /// A chat's link on another station of workspace `ws` (where a chat of this one was handed over to).
  linkAt?: (station: string, ws: string, chat: string) => string | null;
  /// (`thread`: the chat its share gives, as taken with the share: named by that chat, never one looked up again)
  title: (chat: string, thread?: number | null) => string;
  /// The chats (by the session keys their links name) a session.* request of another station reads or writes in.
  touches: (request: Record<string, unknown>) => string[];
  /// Where session.* requests go once allowed (as they do from the stations of this workspace, for any of its chats).
  /// `targetWs`: the workspace on this station the sender addressed, when known.
  inbox: (peer: string, request: Record<string, unknown>, targetWs?: string | null) => Promise<Json>;
  /// Start or resume the bounded lookup without delaying a share operation.
  prepareIndex?: () => void;
  /// The station process before this one gone (a hot upgrade): state.json is read after it, not before, so what it
  /// wrote last (a reply grant) is kept.
  previousGone?: Promise<unknown>;
  /// The station process before this one exited: gone above also comes once it was waited for long enough, while it
  /// may still run and write a reply grant; the grants it wrote by then are taken in once it exited.
  previousExited?: Promise<unknown>;
  clock?: Clock.Clock;
};

const isObject = (v: unknown): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v);
const hashOf = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const text = (v: unknown, max = 200) => (typeof v === "string" ? Array.from(v.trim()).slice(0, max).join("") : "");
/// A station's id (its iroh public key, hex) or a workspace's id: what can be a path segment of a link.
const isId = (v: unknown): v is string => typeof v === "string" && /^[0-9A-Za-z_-]{1,128}$/.test(v);

/// The stations a request names, checked: [{id, name}], at least one.
function stationsOf(v: unknown): Station[] {
  if (!Array.isArray(v) || v.length === 0 || v.length > MAX_STATIONS) throw new Error(`stations: 1 to ${MAX_STATIONS}, each {id, name}`);
  return v.map((s: Json) => {
    if (!isId(s?.id)) throw new Error("a station's id is its public key");
    return { id: s.id, name: text(s?.name, 80) || s.id.slice(0, 8) };
  });
}

/// A chat's link as a still.fail link names it: …/o/<workspace>/<station>/<key>.
function linkParts(link: string): { workspace: string; station: string; chat: string } | null {
  let path = link;
  const scheme = path.indexOf("://");
  if (scheme >= 0 && !/[/?#\s]/u.test(path.slice(0, scheme))) {
    const slash = path.indexOf("/", scheme + 3);
    if (slash < 0 || /[?#\s]/u.test(path.slice(scheme + 3, slash))) return null;
    path = path.slice(slash);
  }
  const cut = path.search(/[?#]/u);
  if (cut >= 0) path = path.slice(0, cut);
  const m = /\/o\/([^/?#\s]+)\/([^/?#\s]+)\/([^/?#\s]+)/u.exec(path);
  if (!m) return null;
  try {
    return { workspace: m[1]!, station: m[2]!, chat: decodeURIComponent(m[3]!) };
  } catch {
    return null;
  }
}

export class ChatShares {
  private deps: XshareDeps;
  private time: Fibers;
  private retry: (() => void) | null = null;
  private retryMs = RETRY_MS;
  private stops: (() => void)[] = [];
  private reconciling: Promise<void> | null = null;
  private again = false;
  /// Hosts asked what they share in this run.
  private listed = new Set<string>();
  /// How often each host said something changed (xshare.changed), so a list asked for before is not taken over it.
  private heard = new Map<string, number>();
  private state: State | null = null;
  private file: PrivateFile | null = null;
  /// Shares that lapsed by this time were told of (their views changed); the next to lapse is waited for.
  private lapsed = 0;
  private lapsing: (() => void) | null = null;
  /// Reply grants of sends still in flight (`<session>\n<workspace>/<station>` → how many): kept in memory alone, so
  /// an answer that comes before its send returns is taken, and one never sent (the station stopped meanwhile, or the
  /// send failed) leaves nothing on disk.
  private pending = new Map<string, number>();
  /// Chats currently mid-`share()` (awaiting `writeState()` before `setChatShare`), so concurrent `reconcile()` never prunes them.
  private sharing = new Map<string, number>();
  /// Per-chat serialization tail for `share()` / `add()` so concurrent updates and stops on the same chat never interleave.
  private shareQueue = new Map<string, Promise<void>>();
  private closed = false;

  constructor(deps: XshareDeps) {
    this.deps = deps;
    this.time = new Fibers("xshare", deps.clock);
    this.lapsed = this.time.now();
    // Read as the station starts, not at the first request's on the main thread (once the one before it is gone).
    if (deps.previousGone === undefined) this.readState();
  }

  private get root() {
    return join(this.deps.data, "xshare");
  }

  /// The one copy of state.json in memory, read as it is made and written through.
  private readState(): State {
    if (this.state) return this.state;
    const empty: State = { guests: {}, hosted: {}, borrowed: {}, hosts: {}, replies: {}, answered: {}, roster: {} };
    try {
      const s = JSON.parse(readFileSync(join(this.root, "state.json"), "utf8")); // sync: read once, before the station serves
      for (const k of Object.keys(empty) as (keyof State)[]) if (isObject(s[k])) (empty as any)[k] = s[k];
    } catch {}
    const now = this.time.now();
    for (const [session, grants] of Object.entries(empty.replies)) {
      // A grant kept from before names no workspace: no answer is bound to one, so none is taken from it.
      const bound = (Array.isArray(grants) ? grants : []).filter((g) => typeof g === "string" && g.includes("/"));
      if (bound.length === 0) {
        delete empty.replies[session];
        delete empty.answered[session];
        continue;
      }
      empty.replies[session] = bound;
      const at = (empty.answered[session] = Object.fromEntries(Object.entries(empty.answered[session] ?? {}).filter(([g]) => bound.includes(g))));
      for (const grant of bound) at[grant] ??= now;
    }
    this.state = empty;
    return empty;
  }

  /// Written through off the station's thread (only this keeps it: what is read is the copy in memory). Written on the
  /// main thread, a list's reconciling held it 9 s in a day on a station whose disk was kept busy (2026-11-06).
  private writeState(): Promise<void> {
    this.file ??= new PrivateFile(join(this.root, "state.json"));
    const done = this.file.write(JSON.stringify(this.readState(), null, 2));
    done.catch((error) => log.warn("xshare", "chat shares not written", { error: (error as Error).message }));
    return done;
  }


  /// The workspace this station was enrolled in first: what was kept before workspaces were told apart is its.
  private home(): string | null {
    return this.deps.cloud.home();
  }

  /// This station's id.
  private station(): string | null {
    return this.deps.cloud.state?.station ?? null;
  }

  /// What one of this station's workspaces is called.
  private nameOf(ws: string): string {
    return this.deps.cloud.membership(ws)?.workspace_name ?? ws;
  }

  /// The workspace a chat of this station is in, or null when its session row is gone (unknown).
  private chatWs(chat: string): string | null {
    if (typeof this.deps.store.sessionWs === "function") {
      const ws = this.deps.store.sessionWs(chat);
      if (ws === undefined) return null;
      return ws ?? this.home();
    }
    if (this.deps.chatWs) return this.deps.chatWs(chat);
    return this.home();
  }

  /// The workspace of this station's a chat borrowed or a host said is for.
  private asOf(b: { as?: string }): string | null {
    return b.as ?? this.home();
  }

  /// The hosts a member of workspace `as` said to take chats from for `station` (of `workspace`, when given).
  private hostsOf(station: string, as: string | null, workspace?: string): [string, Host][] {
    const state = this.readState();
    const out: [string, Host][] = [];
    for (const [key, h] of Object.entries(state.hosts)) {
      if (this.hostKey(key, h)[1] === station && this.asOf(h) === as && (workspace === undefined || h.workspace === workspace)) out.push([key, h]);
    }
    return out;
  }

  /// The host a member of workspace `as` said to take chats from (of `workspace`, when given), and its key in `hosts`.
  private hostOf(station: string, as: string | null, workspace?: string): [string, Host] | null {
    return this.hostsOf(station, as, workspace)[0] ?? null;
  }

  /// The station a key in `hosts` is of (`<station>`, `<as>/<station>`, or `<as>/<station>/<workspace>`), with the
  /// workspace of this station's it is for.
  private hostKey(key: string, h: Host): [string | null, string] {
    const parts = key.split("/");
    return [this.asOf(h), parts.length >= 2 ? parts[1]! : key];
  }

  /// The workspace a station that is not of workspace `as` (absent: the home one) is in, as far as this one knows;
  /// null when it knows none.
  workspaceOf(station: string, as?: string | null): string | null {
    const a = as === undefined ? this.home() : as;
    const host = this.hostOf(station, a);
    if (host) return host[1].workspace;
    return this.guestOf(station);
  }

  /// The workspace on `station` that `request` targets for this station's workspace `as`: for delivery requests
  /// (`session.message`, `session.put`) requires the explicit `toWorkspace` and never falls back to another workspace;
  /// for other requests, uses `toWorkspace`, link workspace, or `workspaceOf(station, as)`.
  private targetWorkspaceFor(station: string, as: string | null, request: Json): string | null {
    const toWorkspace = typeof request?.toWorkspace === "string" && request.toWorkspace !== "" ? request.toWorkspace : null;
    if (toWorkspace !== null) return this.reachesFor(station, as, toWorkspace) ? toWorkspace : null;
    if (request?.method === "session.message" || request?.method === "session.put") return null;
    const ref = typeof request?.args?.chat === "string" ? request.args.chat : typeof request?.chat === "string" ? request.chat : "";
    const linked = ref !== "" ? linkParts(ref) : null;
    if (linked !== null && linked.station === station && this.reachesFor(station, as, linked.workspace)) return linked.workspace;
    return this.workspaceOf(station, as);
  }

  /// Guest stations authorized for a specific chat in `workspace`: per-share `hosted[chat].guests[workspace]` when
  /// recorded (so sharing one chat never widens another chat's guest roster), falling back to legacy `state.guests`.
  private chatGuestStations(state: State, chat: string, workspace: string): Guest | null {
    const h = state.hosted[chat];
    if (h?.guests && Object.keys(h.guests).length > 0) return h.guests[workspace] ?? null;
    return state.guests[workspace] ?? null;
  }

  private chatGuestHas(state: State, chat: string, workspace: string, station: string): boolean {
    return station in (this.chatGuestStations(state, chat, workspace)?.stations ?? {});
  }

  private anyGuestHas(state: State, workspace: string, station: string): boolean {
    if (station in (state.guests[workspace]?.stations ?? {})) return true;
    return Object.values(state.hosted).some((h) => station in (h.guests?.[workspace]?.stations ?? {}));
  }

  /// Whether workspace `as` of this station's may address `station` in `workspace` (explicitly approved in `hosts` for
  /// `as`, or a guest station of `workspace`). Unapproved `borrowed`-only rows never grant network access.
  private reachesFor(station: string, as: string | null, workspace: string): boolean {
    if (this.hostOf(station, as, workspace) !== null) return true;
    return this.anyGuestHas(this.readState(), workspace, station);
  }

  /// The workspace a station is in that chats here are shared with, or null.
  private guestOf(station: string): string | null {
    const state = this.readState();
    for (const [workspace, g] of Object.entries(state.guests)) if (station in g.stations) return workspace;
    for (const h of Object.values(state.hosted)) {
      for (const [workspace, g] of Object.entries(h.guests ?? {})) if (station in g.stations) return workspace;
    }
    return null;
  }

  /// The workspace chats here are shared with that a station asks for: the one it says it asks for (`as`), when it is
  /// one of its stations; none else (never the others the same station is in).
  private guestsOf(station: string, as: string): string[] {
    return this.anyGuestHas(this.readState(), as, station) ? [as] : [];
  }

  /// Every workspace chats here are shared with that `station` is a station of: what it is told of, never what it may ask.
  private guestWorkspacesOf(station: string): string[] {
    const state = this.readState();
    const out = new Set<string>();
    for (const [workspace, g] of Object.entries(state.guests)) if (station in g.stations) out.add(workspace);
    for (const h of Object.values(state.hosted)) {
      for (const [workspace, g] of Object.entries(h.guests ?? {})) if (station in g.stations) out.add(workspace);
    }
    return [...out];
  }

  /// Whether this station may ask `target` of workspace `workspace` (not its own) anything: a station approved in
  /// `hosts` or a guest station chats are shared with. Unapproved `borrowed`-only rows never grant reachability.
  reaches(target: string, workspace: string): boolean {
    const state = this.readState();
    if (Object.entries(state.hosts).some(([key, h]) => this.hostKey(key, h)[1] === target && h.workspace === workspace)) return true;
    if (this.anyGuestHas(state, workspace, target)) return true;
    return Object.values(state.hosted).some((h) =>
      [...Object.keys(h.told), ...Object.values(h.staleFrom ?? {}).flat()].some((k) => {
        const [ws, st] = this.toldTarget(k);
        return ws === workspace && st === target;
      }),
    );
  }

  private addressOf(station: string, request: Json): { addressed: Json; outside: false } | { addressed: OutsideRequest; outside: true } {
    const as = typeof request?.workspace === "string" ? request.workspace : this.home();
    const own = as === null ? null : this.deps.cloud.membership(as);
    // Out of it: the transport says.
    if (as === null || own === null) return { addressed: request, outside: false };
    if (own.peers.some((p: Json) => p?.id === station)) {
      // A station of it too: a message or file for a chat of another of its workspaces goes the shared way when that
      // one is reachable so (there an answer is taken by its reply grant, as from any other station); else over this
      // workspace, saying the destination (`toWorkspace`) the receiving station checks.
      const toWorkspace = typeof request?.toWorkspace === "string" && request.toWorkspace !== "" ? request.toWorkspace : null;
      const delivery = request?.method === "session.message" || request?.method === "session.put";
      if (!delivery || toWorkspace === null || toWorkspace === as || !this.reachesFor(station, as, toWorkspace)) return { addressed: request, outside: false };
      return { addressed: this.outsideRequest(request, toWorkspace, as), outside: true };
    }
    const workspace = this.targetWorkspaceFor(station, as, request);
    if (workspace === null) return { addressed: request, outside: false };
    return { addressed: this.outsideRequest(request, workspace, as), outside: true };
  }

  /// A request to a station of `workspace` (not this one's `as`) as it goes: always saying which of this station's
  /// workspaces it is for, the home one too (that station checks that workspace's shares and replies alone).
  private outsideRequest(request: Json, workspace: string, as: string): OutsideRequest {
    return { ...request, method: String(request?.method ?? ""), workspace, as };
  }

  /// A request to another station as it is sent (`send` sends it): to one of another workspace with that workspace.
  /// `request.workspace`, when given, is the one of this station's it is asked for (a session's); a station of another
  /// goes the shared way only, saying for which (`as`). Delivery requests (`session.message`, `session.put`) must carry
  /// a required `toWorkspace`.
  address(station: string, request: PeerRequest): Json {
    return this.addressOf(station, request).addressed;
  }

  /// Dedicated typed delivery entry point for `session.message` / `session.put` requests.
  sendDelivery(station: string, request: PeerDeliveryRequest, send: (request: Json) => Promise<Json>): Promise<Json> {
    if (typeof request.toWorkspace !== "string" || request.toWorkspace.trim() === "") {
      throw new Error("target workspace is required");
    }
    return this.send(station, request, send);
  }

  /// A request to another station as `address` makes it, sent (`send`). A message of a session to another workspace's
  /// lets that station answer it from then; one not taken, no more than before.
  async send(station: string, request: PeerRequest, send: (request: Json) => Promise<Json>): Promise<Json> {
    const address = this.addressOf(station, request);
    const { addressed } = address;
    const session = addressed?.method === "session.message" && typeof addressed.session === "string" ? (addressed.session as string) : null;
    const toWorkspace = typeof addressed?.toWorkspace === "string" && addressed.toWorkspace !== "" ? (addressed.toWorkspace as string) : null;
    // A message to another workspace's chat lets that station answer it from that workspace: sent the shared way, or
    // to a station of the sender's own workspace that has the chat in another of its workspaces (its answer comes
    // back the shared way).
    const as = typeof request?.workspace === "string" ? request.workspace : this.home();
    if (session === null || toWorkspace === null || (!address.outside && toWorkspace === as)) return send(addressed);
    const grant = `${toWorkspace}/${station}`;
    const key = `${session}\n${grant}`;
    // While it goes, the answer is taken from memory; once that station took it, the grant is kept (written).
    this.pending.set(key, (this.pending.get(key) ?? 0) + 1);
    let answer: Json;
    try {
      answer = await send(addressed);
    } finally {
      const left = (this.pending.get(key) ?? 0) - 1;
      if (left > 0) this.pending.set(key, left);
      else this.pending.delete(key);
    }
    // Not written (a full disk: logged), it is kept until the station stops, then lost: its answers refused till the
    // session writes there again.
    await this.keepGrant(session, grant).catch(() => undefined);
    return answer;
  }

  /// Session `session` wrote to `grant` (`<workspace>/<station>`), which took it: that station may answer it for that
  /// workspace from now. Settles once written.
  private keepGrant(session: string, grant: string): Promise<void> {
    const state = this.readState();
    const had = state.replies[session] ?? [];
    if (!had.includes(grant)) state.replies[session] = [...had, grant];
    state.answered[session] = { ...state.answered[session], [grant]: this.time.now() };
    const keys = Object.keys(state.replies);
    for (const k of keys.slice(0, Math.max(0, keys.length - MAX_REPLIES))) {
      delete state.replies[k];
      delete state.answered[k];
    }
    return this.writeState();
  }

  /// Whether `station` may currently answer session `session` here for its workspace `as` (read-only check without
  /// extending TTL): the session wrote to that workspace on that station.
  private canAnswer(session: string, station: string, as: string): boolean {
    const grant = `${as}/${station}`;
    return this.pending.has(`${session}\n${grant}`) || this.kept(session, grant);
  }

  /// Whether `grant` of session `session` is kept and live: written once its station took a message, and it or that
  /// station spoke within XSHARE_IDLE_MS.
  private kept(session: string, grant: string): boolean {
    const state = this.readState();
    if (!(state.replies[session] ?? []).includes(grant)) return false;
    return this.time.now() - (state.answered[session]?.[grant] ?? 0) < XSHARE_IDLE_MS;
  }

  /// `station` answered session `session` here for its workspace `as` under a grant kept when it came, and the answer
  /// was taken: that grant goes on from now (one only pending is written once its send returns).
  private answered(session: string, station: string, as: string) {
    const grant = `${as}/${station}`;
    const state = this.readState();
    if (!(state.replies[session] ?? []).includes(grant)) return;
    (state.answered[session] ??= {})[grant] = this.time.now();
    void this.writeState().catch(() => undefined);
  }

  /// What a writer allowed in a chat handed over from here is told: where it is now, and that its shares stayed here.
  private movedError(handed: HandedChat, chat: string): string {
    const ws = handed.ws ?? this.home();
    return chatMovedError(handed.station, ws === null ? null : (this.deps.linkAt?.(handed.station, ws, chat) ?? null));
  }

  // ── running ──

  start() {
    void this.deps.previousExited?.then(() => {
      if (!this.closed) this.keepLateGrants();
    });
    if (this.deps.previousGone === undefined) return this.begin();
    void this.deps.previousGone.then(() => {
      if (this.closed) return;
      // What was read before (nothing should be: the station serves once that one is gone) is read again.
      this.state = null;
      this.readState();
      this.begin();
    });
  }

  /// The reply grants the station process before this one wrote after this one read state.json (it ran on past the
  /// wait for it), taken in beside this one's own: each grant kept, from the later of the two times it was answered.
  private keepLateGrants() {
    let disk: Record<string, any>;
    try {
      disk = JSON.parse(readFileSync(join(this.root, "state.json"), "utf8")); // sync: read once, as the one before exits
    } catch {
      return;
    }
    const state = this.readState();
    const replies = isObject(disk.replies) ? disk.replies : {};
    const answered = isObject(disk.answered) ? disk.answered : {};
    let changed = false;
    for (const [session, grants] of Object.entries(replies)) {
      for (const grant of Array.isArray(grants) ? grants : []) {
        // (a grant kept from before names no workspace: no answer is bound to one, readState)
        if (typeof grant !== "string" || !grant.includes("/")) continue;
        const at = typeof answered[session]?.[grant] === "number" ? (answered[session][grant] as number) : 0;
        const had = state.replies[session] ?? [];
        if (!had.includes(grant)) {
          state.replies[session] = [...had, grant];
          changed = true;
        }
        const mine = state.answered[session]?.[grant] ?? 0;
        if (at > mine) {
          (state.answered[session] ??= {})[grant] = at;
          changed = true;
        }
      }
    }
    if (changed) void this.writeState().catch(() => undefined);
  }

  private begin() {
    this.lapseLater();
    this.stops.push(this.deps.cloud.listen(() => void this.reconcile()));
    this.stops.push(
      this.deps.store.subscribe((change) => {
        // A shared chat's name changed: told again. Its session deleted: no longer shared.
        if (change.type === "thread") {
          const home = this.deps.store.getThread(change.id)?.home ?? null;
          if (home !== null && this.deps.store.chatShare(home) !== null) void this.reconcile();
        } else if (change.type === "sessionRemoved" && (this.deps.store.chatShare(change.key) !== null || this.deps.store.chatShareLapsed(change.key, null))) {
          this.deps.store.setChatShare(change.key, [], false, "");
          void this.reconcile();
        }
      }),
    );
    void this.reconcile();
  }

  async close() {
    this.closed = true;
    for (const stop of this.stops.splice(0)) stop();
    this.lapsing?.();
    await this.time.close();
    // What was noted (a reply grant of a send that went) is on disk before the station stops.
    await this.file?.written();
  }

  /// Once the next share lapses (unused too long), its chat's views change and its workspace's stations are told it is
  /// no longer shared with them.
  private lapseLater() {
    this.deps.prepareIndex?.();
    this.lapsing?.();
    this.lapsing = null;
    const next = this.deps.store.lapseChatShares(this.lapsed);
    this.lapsed = this.time.now();
    if (next === null) return;
    this.lapsing = this.time.after(next - this.lapsed, () => {
      this.lapsing = null;
      this.lapseLater();
      void this.reconcile();
    });
  }

  /// Brings what is told and asked in line: one at a time, again if asked meanwhile.
  reconcile(): Promise<void> {
    this.deps.prepareIndex?.();
    if (this.reconciling) {
      this.again = true;
      return this.reconciling;
    }
    this.reconciling = (async () => {
      do {
        this.again = false;
        try {
          await this.reconcileOnce();
        } catch (e) {
          log.warn("xshare", "bringing chat shares in line failed", { error: (e as Error).message });
        }
      } while (this.again);
    })().finally(() => (this.reconciling = null));
    return this.reconciling;
  }

  private async reconcileOnce() {
    const me = this.station();
    if (this.home() === null || me === null) return;
    const state = this.readState();
    let pending = false;
    const tell = async (station: string, workspace: string, request: Json): Promise<boolean> => {
      try {
        await this.deps.ask(station, { ...request, workspace });
        return true;
      } catch (e) {
        pending = true;
        log.info("xshare", "a station of another workspace was not told", { station, error: (e as Error).message });
        return false;
      }
    };

    const flushStaleFrom = async (chat: string, hosted: Hosted) => {
      if (!hosted.staleFrom) return;
      for (const [oldFrom, keys] of Object.entries(hosted.staleFrom)) {
        const staleGone = { method: "xshare.changed", chat, gone: true, from: oldFrom };
        const left: string[] = [];
        for (const key of keys) {
          const [workspace, station] = this.toldTarget(key);
          if (workspace === null || (await tell(station, workspace, staleGone))) continue;
          left.push(key);
        }
        if (left.length === 0) delete hosted.staleFrom[oldFrom];
        else hosted.staleFrom[oldFrom] = left;
      }
      if (Object.keys(hosted.staleFrom).length === 0) delete hosted.staleFrom;
    };

    // The chats shared from here: each station of the workspaces they are for told of their version, the ones no
    // longer for it that they are not.
    const shares = this.deps.store.chatShares();
    for (const [chat, share] of shares) {
      const link = this.deps.link(chat);
      if (link === null) continue;
      const title = this.deps.title(chat, share.thread);
      // Of the workspace it is in.
      const from = this.chatWs(chat) ?? "";
      const hash = hashOf({ to: share.to.map((t) => t.workspace).sort(), write: share.write, title, link, ...(from !== "" ? { from } : {}) });
      const hosted = (state.hosted[chat] ??= { version: 0, hash: "", told: {} });
      this.expandLegacyTold(hosted);
      const prevFrom = hosted.from ?? "";
      let prePrMultiWsUpgrade = false;
      if (prevFrom !== "" && from !== "" && prevFrom !== from) {
        const prevKeys = Object.keys(hosted.told);
        if (prevKeys.length > 0) {
          hosted.staleFrom ??= {};
          const merged = new Set(hosted.staleFrom[prevFrom] ?? []);
          for (const k of prevKeys) merged.add(k);
          hosted.staleFrom[prevFrom] = [...merged];
        }
        hosted.told = {};
      } else if (prevFrom === "" && from !== "") {
        // Pre-PR hosted records lacked `from`: on a multi-workspace host, any previously told station may still
        // hold the chat under another of this station's workspaces (e.g. moved W3 -> W1 before upgrade).
        const prevKeys = Object.keys(hosted.told);
        if (prevKeys.length > 0 && typeof this.deps.cloud.memberships === "function") {
          const others = this.deps.cloud.memberships().map((m) => m.workspace).filter((w) => w !== from);
          if (others.length > 0) {
            prePrMultiWsUpgrade = true;
            hosted.staleFrom ??= {};
            for (const other of others) {
              const merged = new Set(hosted.staleFrom[other] ?? []);
              for (const k of prevKeys) merged.add(k);
              hosted.staleFrom[other] = [...merged];
            }
          }
        }
      }
      if (hosted.hash !== hash || prePrMultiWsUpgrade) {
        hosted.version += 1;
        hosted.hash = hash;
      }
      if (from !== "") hosted.from = from;
      // (a share kept with no chat, from before the chat was kept with it, gives none: its stations are told it is gone)
      const audience = share.thread === null ? new Map<string, [string, string]>() : this.audience(chat, share);
      // A removal still owed for the workspace the chat is in again is superseded: its stations are told the current
      // row instead (sent late, it would erase that row).
      this.dropSuperseded(hosted, from, audience);
      this.writeState();
      await flushStaleFrom(chat, hosted);
      for (const [key, [workspace, station]] of audience) {
        if (hosted.told[key] === hosted.version) continue;
        const said = { method: "xshare.changed", chat, version: hosted.version, title, link, write: share.write, from, fromName: this.nameOf(from) };
        if (await tell(station, workspace, said)) hosted.told[key] = hosted.version;
      }
      const gone = from !== "" ? { method: "xshare.changed", chat, gone: true, from } : { method: "xshare.changed", chat, gone: true };
      for (const key of Object.keys(hosted.told)) {
        if (audience.has(key)) continue;
        const [workspace, station] = this.toldTarget(key);
        if (workspace === null || (await tell(station, workspace, gone))) delete hosted.told[key];
      }
    }
    for (const [chat, hosted] of Object.entries(state.hosted)) {
      if (shares.has(chat) || this.sharing.has(chat)) continue;
      this.expandLegacyTold(hosted);
      const from = hosted.from ?? (this.chatWs(chat) ?? "");
      if ((hosted.from ?? "") === "" && from !== "" && typeof this.deps.cloud.memberships === "function") {
        const prevKeys = Object.keys(hosted.told);
        if (prevKeys.length > 0) {
          const others = this.deps.cloud.memberships().map((m) => m.workspace).filter((w) => w !== from);
          if (others.length > 0) {
            hosted.staleFrom ??= {};
            for (const other of others) {
              const merged = new Set(hosted.staleFrom[other] ?? []);
              for (const k of prevKeys) merged.add(k);
              hosted.staleFrom[other] = [...merged];
            }
          }
        }
        hosted.from = from;
        this.writeState();
      }
      await flushStaleFrom(chat, hosted);
      const gone = from !== "" ? { method: "xshare.changed", chat, gone: true, from } : { method: "xshare.changed", chat, gone: true };
      for (const key of Object.keys(hosted.told)) {
        const [workspace, station] = this.toldTarget(key);
        if (workspace === null || (await tell(station, workspace, gone))) delete hosted.told[key];
      }
      const stillLapsed = this.deps.store.chatShareLapsed(chat, null);
      const stillShared = this.deps.store.chatShares().has(chat) || this.sharing.has(chat);
      if (!stillShared && !stillLapsed && Object.keys(hosted.told).length === 0 && (!hosted.staleFrom || Object.keys(hosted.staleFrom).length === 0)) delete state.hosted[chat];
    }
    // Workspaces nothing is shared with any more, once told so: forgotten (those a share with lapsed are answered why).
    // Re-read current chatShares() after the async tell loops so a concurrent share() cannot have its new guest pruned.
    const used = new Set([...this.deps.store.chatShares().values()].flatMap((s) => s.to.map((t) => t.workspace)));
    for (const workspace of this.deps.store.lapsedShareWorkspaces(Object.keys(state.guests))) used.add(workspace);
    for (const [workspace, g] of Object.entries(state.guests)) {
      if (used.has(workspace)) continue;
      if (
        Object.values(state.hosted).some((h) =>
          [...Object.keys(h.told), ...Object.values(h.staleFrom ?? {}).flat()].some((k) => {
            const [ws, st] = this.toldTarget(k);
            return (ws === workspace || (!k.includes("/") && ws === null)) && st in g.stations;
          }),
        )
      ) {
        continue;
      }
      delete state.guests[workspace];
    }
    this.writeState();

    // The chats shared with this station's workspaces: each host asked once a run what it shares (what changed while
    // this station was away), and told the stations of the workspace that takes them when they changed.
    const hosts = new Map<string, { as: string; host: string; workspace: string }>();
    for (const b of Object.values(state.borrowed)) {
      const as = this.asOf(b);
      if (as !== null) hosts.set(`${as}/${b.station}/${b.workspace}`, { as, host: b.station, workspace: b.workspace });
    }
    for (const [key, h] of Object.entries(state.hosts)) {
      const [as, host] = this.hostKey(key, h);
      const id = as === null ? "" : `${as}/${host}/${h.workspace}`;
      if (as !== null && !hosts.has(id)) hosts.set(id, { as, host, workspace: h.workspace });
    }
    const authorized = new Set<string>();
    for (const [key, { as, host, workspace }] of hosts) {
      // A workspace this station is out of (or this station itself, whose own shares are listed directly) asks nothing.
      if (host === me || this.deps.cloud.membership(as) === null) {
        if (this.hostOf(host, as, workspace) !== null) authorized.add(key);
        continue;
      }
      // Require an explicit host approval for `(as, host, workspace)` (or a peer of workspace `as` vouching via
      // `xshare.trusts`) before dialing, listing, or sending workspace `as`'s roster for a legacy `borrowed`-only row.
      if (this.hostOf(host, as, workspace) === null) {
        const trust = await this.askTrust(host, as, workspace);
        if (trust.status === "trusted") {
          for (const [k] of this.hostsOf(host, as, trust.host.workspace)) delete state.hosts[k];
          state.hosts[`${as}/${host}/${trust.host.workspace}`] = { ...trust.host, as };
          this.writeState();
        } else if (trust.status === "unavailable") {
          pending = true;
        }
        if (this.hostOf(host, as, workspace) === null) continue;
      }
      authorized.add(key);
      const ofHost = (b: Borrowed) => b.station === host && b.workspace === workspace && this.asOf(b) === as;
      if (!this.listed.has(key)) {
        const mark = this.heard.get(key) ?? 0;
        try {
          const got = await this.deps.ask(host, this.outsideRequest({ method: "xshare.list" }, workspace, as));
          if ((this.heard.get(key) ?? 0) !== mark) {
            this.again = true;
            continue;
          }
          this.listed.add(key);
          this.took(host, workspace, as, got);
        } catch (e) {
          if (!(e instanceof Refused)) pending = true;
          else if ((this.heard.get(key) ?? 0) !== mark) {
            this.again = true;
            continue;
          } else {
            // It shares nothing with this workspace (any more).
            this.listed.add(key);
            for (const [k, b] of Object.entries(state.borrowed)) if (ofHost(b)) delete state.borrowed[k];
          }
        }
      }
      const roster = this.roster(as);
      if (roster !== null && Object.values(state.borrowed).some(ofHost) && state.roster[key] !== roster.hash) {
        try {
          await this.deps.ask(host, this.outsideRequest({ method: "xshare.roster", stations: roster.stations }, workspace, as));
          state.roster[key] = roster.hash;
        } catch (e) {
          if (!(e instanceof Refused)) pending = true;
        }
      }
    }
    for (const key of Object.keys(state.roster)) if (!authorized.has(key)) delete state.roster[key];
    this.writeState();

    if (!pending) this.retryMs = RETRY_MS;
    else if (this.retry === null) {
      const wait = this.retryMs;
      this.retryMs = Math.min(this.retryMs * 2, RETRY_MAX_MS);
      this.retry = this.time.after(wait, () => {
        this.retry = null;
        void this.reconcile();
      });
    }
  }

  /// Drops the removals owed for chats of `from` (`hosted.staleFrom[from]`) to stations it is shared with now.
  private dropSuperseded(hosted: Hosted, from: string, audience: Map<string, [string, string]>) {
    const owed = from === "" ? undefined : hosted.staleFrom?.[from];
    if (owed === undefined) return;
    const left = owed.filter((key) => !audience.has(key));
    if (left.length > 0) hosted.staleFrom![from] = left;
    else delete hosted.staleFrom![from];
    if (Object.keys(hosted.staleFrom!).length === 0) delete hosted.staleFrom;
  }

  /// Expands legacy `<station>` entries in `hosted.told` to `<workspace>/<station>` across every guest workspace
  /// containing that station, so delivering to one workspace never drops a pending removal for another.
  private expandLegacyTold(hosted: Hosted) {
    for (const key of Object.keys(hosted.told)) {
      if (key.includes("/")) continue;
      for (const ws of this.guestWorkspacesOf(key)) hosted.told[`${ws}/${key}`] ??= -1;
      delete hosted.told[key];
    }
  }

  /// Target `[workspace, station]` for a key in `hosted[chat].told` (`<workspace>/<station>` or legacy `<station>`).
  private toldTarget(key: string): [string | null, string] {
    const at = key.indexOf("/");
    return at < 0 ? [this.guestOf(key), key] : [key.slice(0, at), key.slice(at + 1)];
  }

  /// The stations a chat is shared with now: each keyed by `<workspace>/<station>` (this station, in another of its
  /// workspaces, is told nothing: it has the chat).
  private audience(chat: string, share: ChatShare): Map<string, [string, string]> {
    const state = this.readState();
    const me = this.station();
    const out = new Map<string, [string, string]>();
    for (const t of share.to) {
      for (const station of Object.keys(this.chatGuestStations(state, chat, t.workspace)?.stations ?? {})) {
        if (station !== me) out.set(`${t.workspace}/${station}`, [t.workspace, station]);
      }
    }
    return out;
  }

  /// The stations of workspace `as` (one of this station's) as the control plane said last, and their hash; null while
  /// that is not current.
  private roster(as: string): { stations: Station[]; hash: string } | null {
    const cloud = this.deps.cloud;
    const of = cloud.membership(as);
    if (!cloud.peersCurrent || of === null) return null;
    const stations = (of.peers ?? []).flatMap((p: Json) => (isId(p?.id) ? [{ id: p.id as string, name: text(p?.name, 80) || p.id.slice(0, 8) }] : []));
    if (stations.length === 0) return null;
    return { stations, hash: hashOf(stations.map((s: Station) => s.id).sort()) };
  }

  /// Stores a borrowed chat under its source-scoped key without clobbering any colliding legacy key of another source.
  private putBorrowed(as: string, b: Borrowed) {
    const state = this.readState();
    const key = `${as}/${b.station}/${b.workspace}/${b.chat}`;
    const prev = state.borrowed[key];
    if (prev && (prev.station !== b.station || prev.workspace !== b.workspace || prev.chat !== b.chat || this.asOf(prev) !== as)) {
      state.borrowed[`${this.asOf(prev) ?? as}/${prev.station}/${prev.workspace}/${prev.chat}`] = prev;
    }
    state.borrowed[key] = { ...b, as };
  }

  /// What a host answered xshare.list with: its chats of `workspace` shared with workspace `as` of this station's,
  /// replacing what was had from `(host, workspace)` for `as`. Stale lists are discarded and re-requested by caller.
  private took(host: string, workspace: string, as: string, got: Json) {
    const state = this.readState();
    for (const [k, b] of Object.entries(state.borrowed)) if (b.station === host && b.workspace === workspace && this.asOf(b) === as) delete state.borrowed[k];
    const chats: Json[] = Array.isArray(got?.chats) ? got.chats : [];
    for (const c of chats) {
      const b = this.borrowedFrom(host, workspace, text(got?.fromName, 80) || workspace, c);
      if (b === null) continue;
      this.putBorrowed(as, b);
    }
    this.writeState();
  }

  /// Chats borrowed from `host` for workspace `as` matching `chat` (and `workspace`, when given), with their keys.
  private borrowedMatches(host: string, chat: string, as: string, workspace?: string): [string, Borrowed][] {
    const out: [string, Borrowed][] = [];
    for (const [k, b] of Object.entries(this.readState().borrowed)) {
      if (b.station === host && b.chat === chat && this.asOf(b) === as && (workspace === undefined || b.workspace === workspace)) out.push([k, b]);
    }
    return out;
  }

  /// A chat as its host describes it, checked: its link must be of that host and workspace.
  private borrowedFrom(host: string, workspace: string, workspaceName: string, c: Json): Borrowed | null {
    const chat = text(c?.chat, 200);
    const link = text(c?.link, 1000);
    const parts = linkParts(link);
    if (chat === "" || parts === null || parts.station !== host || parts.workspace !== workspace) return null;
    return { workspace, workspaceName, station: host, chat, title: text(c?.title, 200) || chat, link, write: c?.write === true, version: Number(c?.version ?? 0) };
  }

  // ── requests ──

  /// A request of a station of one of this station's workspaces (`workspace`: which; absent: the home one): whether a
  /// station of another one is one that workspace takes chats from. A station in that other workspace too asks the rest
  /// as a station of it (as another workspace's would).
  async inside(peer: string, rawRequest: unknown, workspace?: string): Promise<Json> {
    const request = validateWirePeerRequest(rawRequest);
    const method = typeof request.method === "string" ? request.method : "";
    if (method === "xshare.trusts") {
      const from = typeof request.from === "string" && request.from !== "" ? request.from : undefined;
      const host = this.hostOf(String(request.station ?? ""), workspace ?? this.home(), from);
      if (!host) return { trusted: false };
      const { workspace: of, name, stationName } = host[1];
      return { trusted: true, workspace: of, name, stationName };
    }
    if (method.startsWith("xshare.")) return this.outside(peer, request, workspace);
    throw new Error(`unknown request ${method}`);
  }

  /// A request of a station that is not of this workspace (`workspace`: the one of this station's it names; absent:
  /// the home one): only what is shared with the workspace it says it asks for (`as`), or an answer to a session here
  /// that wrote to that workspace on it.
  async outside(peer: string, rawRequest: unknown, workspace?: string): Promise<Json> {
    const request = validateWirePeerRequest(rawRequest);
    const method = typeof request.method === "string" ? request.method : "";
    const here = workspace ?? this.home();
    // A host's notice: the workspace it is of (`from`) is checked against what this workspace approved.
    if (method === "xshare.changed") return this.changed(peer, request, here);
    if (!OUTSIDE_METHODS.has(method)) throw new Error(`${method} is not open to other workspaces: only reading and writing in the chats shared with them`);
    // Every other request is for one workspace of the calling station's: that one's shares and replies alone.
    const as = callerWorkspace(request);
    const isDelivery = method === "session.message" || method === "session.put";
    const reqToWs = typeof request.toWorkspace === "string" && request.toWorkspace !== "" ? request.toWorkspace : null;
    if (isDelivery && reqToWs === null) {
      throw new Error(MISSING_TARGET_WORKSPACE);
    }
    if (reqToWs !== null && here !== null && reqToWs !== here) {
      throw new Error("that chat is not in the workspace you addressed");
    }
    const targetWs = isDelivery ? reqToWs : (reqToWs ?? here);
    const to = typeof request.to === "string" ? request.to : "";
    const handed = isDelivery && to !== "" && typeof this.deps.store.handedTo === "function" ? this.deps.store.handedTo(to) : null;
    if (isDelivery && targetWs !== null) {
      if (handed !== null) {
        const handedWs = handed.ws ?? this.home();
        if (handedWs === targetWs && this.canAnswer(to, peer, as)) {
          throw new Error(this.movedError(handed, to));
        }
      } else if (this.chatWs(to) === targetWs && this.canAnswer(to, peer, as)) {
        // Whether the grant that let it in was kept and live then: one that lapses while the answer is taken still goes
        // on, or the next answer would be refused.
        const kept = this.kept(to, `${as}/${peer}`);
        const taken = await this.deps.inbox(peer, request, targetWs);
        // The grant goes on only once an answer is taken (not one refused, as by an archived chat), and never by a file
        // staged for it (session.put): the message naming it may still be refused.
        if (kept && method === "session.message") this.answered(to, peer, as);
        return taken;
      }
    }
    const guests = this.guestsOf(peer, as);
    if (guests.length === 0) throw new Error("this station shares no chat with your workspace");
    switch (method) {
      case "describe":
        return { protocol: 1, outside: true, reads: true, messages: true, files: true };
      case "xshare.list":
        return this.list(peer, here, guests);
      case "xshare.roster":
        return this.rosterOf(peer, as, request);
      case "session.read":
      case "session.file":
        this.check(peer, guests, request, false, targetWs);
        return this.deps.inbox(peer, request, targetWs);
      default: {
        this.check(peer, guests, request, true, targetWs, handed !== null);
        if (handed !== null) throw new Error(this.movedError(handed, to));
        return this.deps.inbox(peer, request, targetWs);
      }
    }
  }

  /// Whether a request from `peer` reads (or writes in) a chat of `targetWs` (when given) shared with one of
  /// `workspaces` (and authorized for `peer` on that chat); throws why not. Its share goes on from now (except when
  /// `allowHanded` is set to refuse a moved chat without extending TTL).
  private check(peer: string, workspaces: string[], request: Record<string, unknown>, write: boolean, targetWs: string | null = null, allowHanded = false) {
    const store = this.deps.store;
    const state = this.readState();
    const chats = this.deps.touches(request);
    const scoped = targetWs === null
      ? chats
      : chats.filter((c) => {
          if (allowHanded && typeof store.handedTo === "function") {
            const h = store.handedTo(c);
            if (h !== null) return (h.ws ?? this.home()) === targetWs;
          }
          return this.chatWs(c) === targetWs;
        });
    const shared = scoped.flatMap((c) => {
      const s = store.chatShare(c);
      return s !== null && s.to.some((t) => workspaces.includes(t.workspace) && this.chatGuestHas(state, c, t.workspace, peer)) ? [{ chat: c, share: s }] : [];
    });
    if (shared.length === 0) {
      for (const c of scoped) {
        const allowedWs = workspaces.filter((ws) => this.chatGuestHas(state, c, ws, peer));
        if (allowedWs.length === 0) continue;
        const lapsedIdle = store.chatShareLapsedIdleMs(c, allowedWs);
        if (lapsedIdle !== null) throw new Error(lapsedMessage(lapsedIdle));
      }
      throw new Error("that chat is not shared with your workspace");
    }
    if (write && !shared.some((s) => s.share.write)) throw new Error("that chat is shared with your workspace to read only: nothing can be sent to it");
    if (!allowHanded) {
      for (const { chat } of shared) store.usedChatShare(chat, workspaces);
    }
  }

  /// xshare.list: the chats of workspace `here` (null: the home one) shared with the asking station's workspaces (and
  /// authorized for `peer`); it has them now.
  private list(peer: string, here: string | null, workspaces: string[]): Json {
    this.deps.prepareIndex?.();
    const state = this.readState();
    const chats: Json[] = [];
    for (const [chat, share] of this.deps.store.chatShares()) {
      // (a share kept with no chat, from before it was kept, gives none: not listed)
      if (share.thread === null || !share.to.some((t) => workspaces.includes(t.workspace) && this.chatGuestHas(state, chat, t.workspace, peer)) || this.chatWs(chat) !== here) continue;
      const link = this.deps.link(chat);
      if (link === null) continue;
      const hosted = state.hosted[chat];
      chats.push({ chat, title: this.deps.title(chat, share.thread), link, write: share.write, version: hosted?.version ?? 0 });
      if (hosted) {
        for (const ws of workspaces) if (share.to.some((t) => t.workspace === ws) && this.chatGuestHas(state, chat, ws, peer)) hosted.told[`${ws}/${peer}`] = hosted.version;
      }
    }
    this.writeState();
    return { from: here ?? "", fromName: here === null ? "" : this.nameOf(here), chats };
  }

  /// xshare.roster: the stations of the asking station's workspace now, scoped strictly to chats `peer` is already
  /// authorized for (never widening unrelated chats shared with `workspace`); the new ones are told.
  private async rosterOf(peer: string, workspace: string, request: Json): Promise<Json> {
    const stations = stationsOf(request?.stations);
    if (!stations.some((s) => s.id === peer)) throw new Error("the stations given must include the one giving them");
    const state = this.readState();
    const makeStations = () => Object.fromEntries(stations.map((s) => [s.id, s.name]));
    const prevHosted: { hosted: Hosted; prev: Guest }[] = [];
    let updated = false;
    for (const hosted of Object.values(state.hosted)) {
      const g = hosted.guests?.[workspace];
      if (g && peer in g.stations) {
        prevHosted.push({ hosted, prev: { name: g.name, stations: { ...g.stations } } });
        hosted.guests![workspace] = { name: g.name, stations: makeStations() };
        updated = true;
      }
    }
    let prevLegacy: Guest | null = null;
    if (peer in (state.guests[workspace]?.stations ?? {})) {
      let hasLegacyShare = false;
      for (const [chat, share] of this.deps.store.chatShares()) {
        if (share.to.some((t) => t.workspace === workspace) && state.hosted[chat]?.guests?.[workspace] === undefined) {
          hasLegacyShare = true;
          break;
        }
      }
      if (hasLegacyShare) {
        const g = state.guests[workspace]!;
        prevLegacy = { name: g.name, stations: { ...g.stations } };
        state.guests[workspace] = { name: g.name, stations: makeStations() };
        updated = true;
      }
    }
    if (!updated) throw new Error("this station shares no chat with your workspace");
    try {
      await this.writeState();
    } catch (err) {
      for (const { hosted, prev } of prevHosted) hosted.guests![workspace] = prev;
      if (prevLegacy !== null) state.guests[workspace] = prevLegacy;
      throw err;
    }
    void this.reconcile();
    return { ok: true };
  }

  /// xshare.changed: a host says a chat is shared with workspace `as` of this station's, changed, or no longer is.
  private async changed(peer: string, request: Json, as: string | null): Promise<Json> {
    if (as === null || this.deps.cloud.membership(as) === null) throw new Error("this station is in no workspace");
    const from = String(request?.from ?? "");
    const state = this.readState();
    const chat = text(request?.chat, 200);
    if (request?.gone === true) {
      if (chat !== "") {
        if (from !== "") {
          const matches = this.borrowedMatches(peer, chat, as, from);
          if (matches.length > 0 || this.hostOf(peer, as, from) !== null) {
            const heardKey = `${as}/${peer}/${from}`;
            this.heard.set(heardKey, (this.heard.get(heardKey) ?? 0) + 1);
          }
          for (const [k] of matches) delete state.borrowed[k];
        } else {
          const matches = this.borrowedMatches(peer, chat, as);
          if (matches.length === 1) {
            const [key, b] = matches[0]!;
            const heardKey = `${as}/${peer}/${b.workspace}`;
            this.heard.set(heardKey, (this.heard.get(heardKey) ?? 0) + 1);
            delete state.borrowed[key];
          } else if (matches.length === 0) {
            const hosts = this.hostsOf(peer, as);
            if (hosts.length === 1) {
              const heardKey = `${as}/${peer}/${hosts[0]![1].workspace}`;
              this.heard.set(heardKey, (this.heard.get(heardKey) ?? 0) + 1);
            }
          }
        }
      }
      this.writeState();
      void this.reconcile();
      return { heard: true };
    }
    let host = (from !== "" ? this.hostOf(peer, as, from) : this.hostOf(peer, as))?.[1];
    if (!host) {
      const trust = await this.askTrust(peer, as, from !== "" ? from : undefined);
      if (trust.status !== "trusted") {
        if (from !== "" && this.hostsOf(peer, as).length > 0) throw new Error("your station is not of the workspace it was said to be");
        throw new Error("no member of this workspace said to take chats from your station");
      }
      host = trust.host;
      for (const [k] of this.hostsOf(peer, as, host.workspace)) delete state.hosts[k];
      state.hosts[`${as}/${peer}/${host.workspace}`] = { ...host, as };
    }
    if (from !== host.workspace) throw new Error("your station is not of the workspace it was said to be");
    const b = this.borrowedFrom(peer, from, text(request?.fromName, 80) || host.name, request);
    if (b === null) throw new Error("a chat's link must be of the station sharing it");
    const heardKey = `${as}/${peer}/${from}`;
    this.heard.set(heardKey, (this.heard.get(heardKey) ?? 0) + 1);
    for (const [k] of this.borrowedMatches(peer, chat, as, from)) delete state.borrowed[k];
    this.putBorrowed(as, b);
    this.writeState();
    void this.reconcile();
    return { heard: true };
  }

  /// Whether another station of workspace `as` was told to take chats from `station` (of workspace `from`, when given):
  /// distinguishes a vouch (`trusted`), a transient peer/roster outage (`unavailable`, retryable), and an explicit
  /// non-vouch (`refused`).
  private async askTrust(
    station: string,
    as: string,
    from?: string,
  ): Promise<{ status: "trusted"; host: Host } | { status: "unavailable" } | { status: "refused" }> {
    const me = this.station();
    const of = this.deps.cloud.membership(as);
    if (of === null) return { status: "refused" };
    if (!this.deps.cloud.peersCurrent) return { status: "unavailable" };
    const peers = (of.peers ?? []).flatMap((p: Json) => (typeof p?.id === "string" && p.id !== me ? [p.id as string] : []));
    const req = from !== undefined ? { method: "xshare.trusts", station, workspace: as, from } : { method: "xshare.trusts", station, workspace: as };
    let unavailable = false;
    const answers = await Promise.all(
      peers.map((p: string) =>
        this.deps.ask(p, req).then(
          (ans) => {
            if (typeof ans?.trusted !== "boolean") unavailable = true;
            return ans;
          },
          () => {
            // Any error (transport outage or mesh-layer Refused such as a stale roster before xshare.trusts ran)
            // is not an explicit trust refusal; only `{ trusted: false }` from xshare.trusts declines without retry.
            unavailable = true;
            return null;
          },
        ),
      ),
    );
    const yes = answers.find((a) => a?.trusted === true && isId(a?.workspace) && (from === undefined || a.workspace === from));
    if (yes) return { status: "trusted", host: { workspace: yes.workspace, name: text(yes.name, 80) || yes.workspace, stationName: text(yes.stationName, 80) } };
    return unavailable ? { status: "unavailable" } : { status: "refused" };
  }

  // ── the pages ──

  private serializeChat<T>(chat: string, run: () => Promise<T>): Promise<T> {
    const prev = this.shareQueue.get(chat) ?? Promise.resolve();
    const next = prev.then(run, run);
    const tail = next.then(() => undefined, () => undefined);
    this.shareQueue.set(chat, tail);
    void tail.finally(() => {
      if (this.shareQueue.get(chat) === tail) this.shareQueue.delete(chat);
    });
    return next;
  }

  /// Shares chat `chat` (by the session key its link names) with workspaces `to` (none: no longer), as `by`.
  /// `thread`: the one chat it gives (Store.shareThread); none named, the one chat that goes by `chat`, else refused.
  share(chat: string, to: Target[], write: boolean, by: string, thread: number | null = null, idleMs?: number | null): Promise<Shown | null> {
    const resolvedIdleMs = parseXshareIdleMs(idleMs);
    return this.serializeChat(chat, () => this.shareNow(chat, to, write, by, thread, resolvedIdleMs));
  }

  private async shareNow(chat: string, to: Target[], write: boolean, by: string, thread: number | null = null, idleMs: number = XSHARE_IDLE_MS): Promise<Shown | null> {
    const chats = to.length === 0 || thread !== null ? [] : this.deps.store.shareCandidates(chat);
    if (to.length > 0 && thread === null && chats.length !== 1) throw new Error("say which chat is shared: more than one, or none, goes by its key");
    if (thread === null && chats.length === 1) thread = chats[0]!.id;
    if (this.home() === null) throw new Error("this station is in no workspace");
    if (to.length > MAX_TO) throw new Error(`at most ${MAX_TO} workspaces`);
    const state = this.readState();
    // Its own workspace is the one it is in.
    const own = this.chatWs(chat);
    const prevShare = this.deps.store.chatShare(chat);
    const prevTargets = new Set((prevShare?.to ?? []).map((w) => w.workspace));
    const parsed: { workspace: string; name: string; stations: Record<string, string> }[] = [];
    for (const t of to) {
      if (!isId(t.workspace) || t.workspace === own) throw new Error("to: other workspaces, each {workspace, name, stations}");
      // Untouched recipient workspace not in the caller's own roster: client sends `stations: []`, preserve existing roster.
      if (Array.isArray(t.stations) && t.stations.length === 0 && prevTargets.has(t.workspace)) {
        const kept = this.chatGuestStations(state, chat, t.workspace);
        if (kept && Object.keys(kept.stations).length > 0) {
          parsed.push({ workspace: t.workspace, name: text(t.name, 80) || kept.name || t.workspace, stations: { ...kept.stations } });
          continue;
        }
      }
      parsed.push({ workspace: t.workspace, name: t.name, stations: Object.fromEntries(stationsOf(t.stations).map((s) => [s.id, s.name])) });
    }
    const namedTo = parsed.map((t) => ({ workspace: t.workspace, name: text(t.name, 80) || t.workspace }));
    this.sharing.set(chat, (this.sharing.get(chat) ?? 0) + 1);
    try {
      // Keep client-supplied stations strictly per-chat under `hosted[chat].guests` (never widening top-level `guests`).
      if (parsed.length === 0) {
        this.deps.store.setChatShare(chat, namedTo, write, by, thread);
        if (state.hosted[chat]) delete state.hosted[chat]!.guests;
        this.lapseLater();
        await this.writeState();
      } else {
        const hadHosted = chat in state.hosted;
        const prevGuests = state.hosted[chat]?.guests
          ? Object.fromEntries(Object.entries(state.hosted[chat]!.guests!).map(([ws, g]) => [ws, { name: g.name, stations: { ...g.stations } }]))
          : undefined;
        const restore = () => {
          if (!hadHosted) {
            delete state.hosted[chat];
          } else if (state.hosted[chat]) {
            if (prevGuests === undefined) delete state.hosted[chat]!.guests;
            else state.hosted[chat]!.guests = prevGuests;
          }
        };
        const applyGuests = () => {
          const hosted = (state.hosted[chat] ??= { version: 0, hash: "", told: {} });
          hosted.guests = Object.fromEntries(parsed.map((p) => [p.workspace, { name: p.name, stations: p.stations }]));
        };
        const tighteningWrite = prevShare !== null && prevShare.write && !write;
        if (tighteningWrite) {
          // Tighten write permission in SQLite first so a crash can never pair a new roster with an old writable share.
          this.deps.store.setChatShare(chat, namedTo, write, by, thread, idleMs);
          applyGuests();
          try {
            await this.writeState();
          } catch (err) {
            restore();
            this.lapseLater();
            throw err;
          }
        } else {
          applyGuests();
          try {
            await this.writeState();
          } catch (err) {
            restore();
            throw err;
          }
          try {
            this.deps.store.setChatShare(chat, namedTo, write, by, thread, idleMs);
          } catch (err) {
            restore();
            void this.writeState();
            throw err;
          }
        }
        this.lapseLater();
      }
    } finally {
      const n = (this.sharing.get(chat) ?? 1) - 1;
      if (n <= 0) this.sharing.delete(chat);
      else this.sharing.set(chat, n);
    }
    void this.reconcile();
    const now = this.deps.store.chatShare(chat);
    return now === null ? null : { to: now.to.map(({ workspace, name }) => ({ workspace, name })), write: now.write, by: now.by, at: now.at, idleMs: now.to[0]?.idleMs ?? XSHARE_IDLE_MS };
  }

  /// Shares chat `chat` (its chat `thread`) with workspace `target` too, as it is shared otherwise: with whom and whether
  /// to write as its share kept with that very chat says, never as a page guessed it (a share kept with another chat of
  /// the key, or none live, gives it nothing to go on: the chat is then shared with `target` alone, to read).
  add(chat: string, target: Target, by: string, thread: number): Promise<Shown | null> {
    return this.serializeChat(chat, () => {
      const now = this.deps.store.chatShare(chat);
      const same = now !== null && now.thread === thread;
      const state = this.readState();
      const to: Target[] = same
        ? now.to.map((t) => ({ workspace: t.workspace, name: t.name, stations: Object.entries(this.chatGuestStations(state, chat, t.workspace)?.stations ?? {}).map(([id, name]) => ({ id, name })) }))
        : [];
      if (!to.some((t) => t.workspace === target.workspace)) to.push(target);
      const idleMs = same ? (now.to[0]?.idleMs ?? XSHARE_IDLE_MS) : XSHARE_IDLE_MS;
      return this.shareNow(chat, to, same ? now.write : false, by, thread, idleMs);
    });
  }

  /// A member of workspace `as` of this station's (absent: the home one) says it takes chats from `station`, of
  /// workspace `workspace`; it is asked what it shares.
  async trust(workspace: string, name: string, station: string, stationName: string, as?: string): Promise<void> {
    const of = as ?? this.home();
    if (of === null || this.deps.cloud.membership(of) === null) throw new Error("this station is in no workspace");
    if (!isId(workspace) || workspace === of || !isId(station)) throw new Error("workspace and station are another workspace's");
    const state = this.readState();
    const key = `${of}/${station}/${workspace}`;
    const prevHosts: [string, Host][] = this.hostsOf(station, of, workspace).map(([k, h]) => [k, { ...h }]);
    const hadKey = key in state.hosts;
    const prevKeyHost = hadKey ? { ...state.hosts[key]! } : null;
    for (const [k] of prevHosts) delete state.hosts[k];
    state.hosts[key] = { workspace, name: text(name, 80) || workspace, stationName: text(stationName, 80), as: of };
    try {
      await this.writeState();
    } catch (err) {
      if (hadKey && prevKeyHost !== null) state.hosts[key] = prevKeyHost;
      else delete state.hosts[key];
      for (const [k, h] of prevHosts) state.hosts[k] = h;
      throw err;
    }
    this.listed.delete(key);
    void this.reconcile();
  }

  /// The chats of other workspaces shared with workspace `as` of this station's (absent: the home one), the latest
  /// first: those of other stations, and those of this one's other workspaces.
  borrowed(as?: string | null): Borrowed[] {
    this.deps.prepareIndex?.();
    const of = as ?? this.home();
    const state = this.readState();
    const theirs = Object.values(state.borrowed).filter((b) => this.asOf(b) === of && this.hostOf(b.station, of, b.workspace) !== null);
    const me = this.station();
    const ours: Borrowed[] = [];
    if (of !== null && me !== null) {
      for (const [chat, share] of this.deps.store.chatShares()) {
        const ws = this.chatWs(chat);
        const link = this.deps.link(chat);
        if (share.thread === null || ws === null || ws === of || link === null || !share.to.some((t) => t.workspace === of)) continue;
        ours.push({ workspace: ws, workspaceName: this.nameOf(ws), station: me, chat, title: this.deps.title(chat, share.thread), link, write: share.write, version: state.hosted[chat]?.version ?? 0, as: of });
      }
    }
    return [...theirs, ...ours].sort((a, b) => b.version - a.version);
  }
}
