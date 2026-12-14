// The station's requests to and from the other stations of its workspace (the station transport, `stillfail/station/2`,
// mesh/peer.ts): one bus for every part that asks or answers them. A part says which methods it answers (`on`); a
// request is answered by the part whose method or prefix (`share.`) it names, a request of a station of another
// workspace by the one that hears those (`outside`). What is asked before the mesh is up waits for it (MESH_WAIT_MS).
import type { Json } from "../store/store.ts";

/// The answer of a peer that refused a request (its `{"error": …}`): final, unlike a request that did not get through.
export class Refused extends Error {}

/// A request to a station no link to which would open (mesh/peer.ts, its dial failed): the one failure that says it is
/// not there now. A request that went and got no answer in time says nothing of it (it may be slow, or starting).
export class NoLink extends Error {}

/// A request that may go only on a path of the local network (`LAN_ONLY`) whose connection goes another way (a relay,
/// or an address the internet routes): not sent, as one no link would carry (mesh/lan.ts).
export class NotLan extends NoLink {}
/// Set on a request that may go only direct on the local network (a backup's, replica/copies.ts): the transport asks
/// its connection's chosen path as its stream opens, and sends nothing (`NotLan`) where that is not one.
export const LAN_ONLY = Symbol("lan-only");
/// A final backup may use an open connection, but never start or wait for a dial.
export const REUSE_ONLY = Symbol("reuse-only");

/// Bytes that follow a request's or an answer's head on its stream (`stillfail/station/2`, mesh/peer.ts): a file as it
/// is read, at the pace the other end takes it. A request or an answer carries them under this symbol, so they go
/// along with it through every part that hands it on, and never into its JSON. A request's are read by the part that
/// answers it, all of them; an answer's by whoever asked, all of them or until it stops reading (`return`). A request
/// for a file says `whole: true` to have it all after the answer; a transport that carries no bytes takes that out, and
/// the file is answered a chunk at a time, as stations from before answer.
export const BYTES = Symbol("bytes");
/// An optional check made immediately before a transport writes each piece.
export const CHECK_BYTES = Symbol("check-bytes");
/// Marks an inbound request admitted via unverified safe-mode bootstrap (mesh/peer.ts), never settable over JSON.
export const BOOTSTRAP_PEER = Symbol("bootstrap-peer");
export type Bytes = AsyncIterable<Buffer> & { [CHECK_BYTES]?: () => void };
/// The path a connection to another station goes on: through a relay, direct, or not known.
export type PathKind = "direct" | "relay" | "unknown";
/// What one request carried, counted for its asker as it went (replica/sent.ts; Pion host_mesh `AskMeter`): the bytes
/// its stream took (its head and the bytes after it, each write once taken, so a failed one counts what went before),
/// those that came back on it (its answer's head and bytes, one cut short's so far), and the path of the connection it
/// went on, asked of that connection as its stream opened ("unknown" until that answers). Set on a request under
/// `METER`; the transport fills it in.
export const METER = Symbol("meter");
export type Meter = { sent: number; recv: number; path: PathKind };
export const meterOf = (json: Json): Meter | null => (json !== null && typeof json === "object" && (json[METER] as Meter | undefined)) || null;
/// One connection's round trip now (its chosen path's), by the station it goes to.
export type Rtt = { key: string; ms: number };

/// Bytes whose permission may change while their receiver waits to write them.
export function guardBytes(bytes: Bytes, check: () => void): Bytes {
  return {
    [CHECK_BYTES]: check,
    async *[Symbol.asyncIterator]() {
      for await (const piece of bytes) { check(); yield piece; }
    },
  };
}

/// The bytes `json` carries, if any.
export const bytesOf = (json: Json): Bytes | null => (json !== null && typeof json === "object" && (json[BYTES] as Bytes | undefined)) || null;

/// `json` with `bytes` after it.
export const withBytes = <T extends object>(json: T, bytes: Bytes): T => Object.assign(json, { [BYTES]: bytes });

/// A request with bytes to a station whose transport carries none (`stillfail/station/1`, before 2026-10-29): not
/// sent; its caller sends them as it did then, in chunks.
export class NoBytes extends Error {}

/// A request to another station of the workspace over the station transport: its result, a Refused when that station
/// answered with an error, any other error when it could not be asked (or the answer did not come). `workspace` is the
/// request's (null for `peers` and `describe`, which the transport answers or checks against its own). Station "" with
/// method `peers` is the transport's roster: {workspace, stations, current}.
export type PeerCall = (station: string, workspace: string | null, request: Json) => Promise<Json>;
/// Takes a request another station sent here: from which station, the request. `workspace`: which of this station's
/// workspaces the request was made in, when the transport knows it.
export type Inbox = (peer: string, request: Json, workspace?: string) => Promise<Json>;

/// A request asked before the transport is attached (a chat taken up as the station starts, its subscription borrowed
/// from another station) waits for it this long: the mesh is up within a second, or ~15 s when it waits for a relay
/// (mesh/mesh.ts), before it is attached.
export const MESH_WAIT_MS = 30_000;

const methodOf = (request: Json): string => (request !== null && typeof request === "object" && typeof request.method === "string" ? request.method : "");

export class PeerBus {
  private call: (PeerCall & { rtts?: () => Rtt[]; connected?: (key: string) => boolean }) | null = null;
  private closed = false;
  private attached: Promise<void>;
  private markAttached!: () => void;
  private readonly waitMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  /// What answers which method: a whole method's name, or a prefix ending in `.`.
  private readonly handlers = new Map<string, Inbox>();
  /// What answers the methods none names (the remote tasks).
  private rest: Inbox | null = null;
  private outsider: Inbox | null = null;
  /// What every request passes before the part that answers it hears it (a rig's: rig/module.ts); it throws why not, or
  /// gives a promise that rejects why not (a rig taking over from the process before it waits for its grants first).
  private guard: ((workspace: string, peer: string, request: Json) => void | Promise<void>) | null = null;
  private readonly onAttach: (() => void)[] = [];
  /// The station that took a lost one's place, by the lost one's id (replica/copies.ts `now`), and this station's id.
  private now: ((station: string, workspace: string | null) => string) | null = null;
  private self = "";

  /// `sleep`: how a request waits for the transport (the station's clock).
  constructor(options: { waitMs?: number; sleep: (ms: number) => Promise<void> }) {
    this.waitMs = options.waitMs ?? MESH_WAIT_MS;
    this.sleep = options.sleep;
    this.attached = new Promise((resolve) => (this.markAttached = resolve));
  }

  /// The transport is there (mesh/mesh.ts): what waited for it is asked, what follows it starts.
  attach(call: PeerCall & { rtts?: () => Rtt[]; connected?: (key: string) => boolean }): void {
    if (this.closed) return;
    this.call = call;
    this.markAttached();
    for (const f of this.onAttach.splice(0)) f();
  }

  /// That transport gone (its mesh's run ended: mesh/mesh.ts, which binds anew after a backoff): requests wait for the
  /// next one again, and the station says it is off the mesh (`isAttached`, health.json's `frontAttached`) until then,
  /// so the launcher mends one that stays so (native/launcher lifecycle.rs `watch_mesh`). Another's, attached since,
  /// is left as it is.
  detach(call: PeerCall): void {
    if (this.call !== call) return;
    this.call = null;
    if (!this.closed) this.attached = new Promise((resolve) => (this.markAttached = resolve));
  }

  /// The station or rig is stopping for good (mesh/mesh.ts, rig/main.ts): no further transport will attach, so any
  /// request parked waiting for one wakes and rejects at once instead of waiting MESH_WAIT_MS.
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.call = null;
    this.onAttach.length = 0;
    this.markAttached();
  }

  /// Whether the transport is there: off it, no other station can be asked.
  isAttached(): boolean {
    return this.call !== null;
  }

  /// The round trip of each connection to another station now (none before the transport is there).
  rtts(): Rtt[] {
    return this.call?.rtts?.() ?? [];
  }

  /// Whether an open connection to station `key` is kept now (none before the transport is there).
  connected(key: string): boolean {
    return this.call?.connected?.(key) ?? false;
  }

  /// `f` once the transport is there (at once if it is).
  whenAttached(f: () => void): void {
    if (this.closed) return;
    if (this.call) f();
    else this.onAttach.push(f);
  }

  /// A request to another station of the workspace. One named by a lost station's id goes to the station that took its
  /// place (a chat's link from before it was lost), this one's own answered here.
  async ask(station: string, request: Json): Promise<Json> {
    if (!this.call && !this.closed) await Promise.race([this.attached, this.sleep(this.waitMs)]);
    const call = this.call;
    if (!call) throw new Error(this.closed ? "station stopping" : "station mesh is not ready");
    const workspace = typeof request?.workspace === "string" ? request.workspace : null;
    const to = station === "" || this.now === null ? station : this.now(station, workspace);
    if (to !== station && to === this.self) return this.handle(workspace ?? "", this.self, request);
    return call(to, workspace, request);
  }

  /// A request to the station `station` names itself, never to one that took its place (a retired station told by the one
  /// its chats went to, which is that station too: replica/retire.ts).
  async askItself(station: string, request: Json): Promise<Json> {
    if (!this.call && !this.closed) await Promise.race([this.attached, this.sleep(this.waitMs)]);
    const call = this.call;
    if (!call) throw new Error(this.closed ? "station stopping" : "station mesh is not ready");
    return call(station, typeof request?.workspace === "string" ? request.workspace : null, request);
  }

  /// Whether a request naming `station` comes back to this station: it is this one, or one whose place it took.
  cameHere(station: string, workspace: string | null = null): boolean {
    if (station === "" || this.self === "") return false;
    return station === this.self || (this.now !== null && this.now(station, workspace) === this.self);
  }

  /// Which station took a lost one's place (`now`); `self`, this station's id.
  formerly(now: (station: string, workspace: string | null) => string, self: string): void {
    this.now = now;
    this.self = self;
  }

  /// Who answers `methods` (whole names, or prefixes ending in `.`): one part each.
  on(methods: string | string[], inbox: Inbox): void {
    for (const method of Array.isArray(methods) ? methods : [methods]) this.handlers.set(method, inbox);
  }

  /// Who answers what no other part does.
  otherwise(inbox: Inbox): void {
    this.rest = inbox;
  }

  /// Who answers stations of other workspaces (chats shared across workspaces, xshare/index.ts).
  outside(inbox: Inbox): void {
    this.outsider = inbox;
  }

  /// What every request of the workspace's stations passes first (one at most): it throws a Refused why not (or its
  /// promise rejects with one).
  guarded(guard: (workspace: string, peer: string, request: Json) => void | Promise<void>): void {
    this.guard = guard;
  }

  /// Whether stations of other workspaces are heard at all.
  hearsOutside(): boolean {
    return this.outsider !== null;
  }

  /// A request of a station of `workspace` (the transport authenticated it and checked it belongs).
  /// Who is told each time another station is heard from (it asked something here: its link is open), by station:
  /// what is owed to it is told now rather than at its backoff's next try (replica/handover.ts `reached`).
  private readonly hearers: ((peer: string) => void)[] = [];
  heard(f: (peer: string) => void): void {
    this.hearers.push(f);
  }

  handle(workspace: string, peer: string, request: Json): Promise<Json> {
    for (const f of this.hearers) {
      try {
        f(peer);
      } catch {}
    }
    const method = methodOf(request);
    const dot = method.indexOf(".");
    const inbox = this.handlers.get(method) ?? (dot > 0 ? this.handlers.get(method.slice(0, dot + 1)) : undefined) ?? this.rest;
    if (!inbox) return Promise.reject(new Error("station is starting"));
    let passed: void | Promise<void>;
    try {
      passed = this.guard?.(workspace, peer, request);
    } catch (error) {
      return Promise.reject(error);
    }
    return passed instanceof Promise ? passed.then(() => inbox(peer, request, workspace)) : inbox(peer, request, workspace);
  }

  /// A request of a station that is not of this workspace (the transport checked it names this workspace).
  handleOutside(peer: string, request: Json, workspace?: string): Promise<Json> {
    const outsider = this.outsider;
    if (!outsider) return Promise.reject(new Error("station is starting"));
    return outsider(peer, request, workspace);
  }
}
