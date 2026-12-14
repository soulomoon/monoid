// The workspace's stations calling each other: their own ALPN, and the peer's iroh key for
// who it is, not a member's credential. Who belongs is only what still.fail cloud's presence socket said last
// (`peers`, current while the socket holds): until a fresh roster comes, calls fail closed. One request a stream. On
// `stillfail/station/2`: a JSON head line `{workspace, request, bytes?}` and, with `bytes: true`, the request's bytes
// until the stream finishes; answered by a JSON head line `{result, bytes?}` or `{error}` and, with `bytes: true`, the
// answer's bytes (a file, as it is read). On `stillfail/station/1` (stations from before 2026-10-29): a JSON
// `{workspace, request}` the caller finishes, a JSON `{result}` or `{error}` back, and nothing else: files went in
// chunks of base64 inside it, one request each.
import { wall } from "../ops/fibers.ts";
import { log } from "../ops/log.ts";
import { type Cloud, NOT_GIVEN, UNPROTECTED, personChainsOf } from "../cloud/state.ts";
import { BOOTSTRAP_PEER, BYTES, CHECK_BYTES, type Bytes, LAN_ONLY, REUSE_ONLY, NoBytes, NoLink, NotLan, type PeerBus, type Meter, type PathKind, type PeerCall, Refused, type Rtt, bytesOf, meterOf } from "./bus.ts";
import { LocalStreamHandoffError } from "./front.ts";
import type { Addr, Connection, Endpoint, Stream } from "./native.ts";
import { answerLock, answerLockBootstrap } from "./lock-sync.ts";
import { answerMarks, stationMarksOf } from "./station-marks.ts";
import { answerWays, waysOf } from "./ways.ts";
import { goesThrough, onRelaysChanged, stationAddr } from "./relays.ts";
import { peerRelaysOf } from "./peer-relays.ts";
import { Reader } from "./serve.ts";
import { onLan } from "./lan.ts";

export const PEER_ALPN = Buffer.from("stillfail/station/1");
/// The station transport with bytes after a head: offered first, and listed before `/1` by a station, which picks by its
/// own order; one from before answers in `/1`.
export const PEER_BYTES_ALPN = Buffer.from("stillfail/station/2");
/// A head at most (on `/1`: a whole request or answer).
const MAX_MESSAGE = 1024 * 1024;
/// How long bytes may not move on before their stream is given up: the other end gone, or not taking them.
const IDLE_MS = 30_000;
/// The codes a stream is reset with: its reader stopped reading what was left; its bytes failed on the way.
const STOPPED = 1;
const FAILED = 2;
/// A request answered later than this is said in the log (a caller gives up at 30 s).
const SLOW_MS = 10_000;
/// A copy's batch (`replica.put`) carries many bytes: said only past a minute.
const SLOW_PUT_MS = 60_000;
/// What a rig tells the stations of its workspace besides a task's change: how it is (rigs/module.ts answers them),
/// and of a command a station sent it to run with a secret, that it used it and how it ended (vault/secrets.ts
/// `heard`, which takes them only from the machine the command was sent to).
export const RIG_TELLS: ReadonlySet<string> = new Set(["rig.hello", "rig.changed", "vault.used", "vault.done"]);

/// The workspace a peer is asked or heard in, if it is another station of it now; throws why not. Without one said,
/// the first workspace of this station's (its home one first) the peer is in too.
/// What a station is answered here while this machine waits for what a moved chain's state is made of (Cloud
/// `waiting`): the lock's own methods, which bring it that; and on a rig (a station that only runs tasks) what its
/// person signed for it (`rig.added`, kept as it checks against their own lock; `rig.proof`, shown), which is what a
/// station takes it in by and only then brings it the logs and bodies (person-sync.ts): before a move it pinned the
/// whole chain by the hash its enrollment named and needed nothing more (2026-11-14, the rigs' end to end run on a
/// moved workspace: never taken, never told the state).
export function heardWaiting(cloud: Cloud, method: unknown, workspace?: string | null): boolean {
  if (typeof method !== "string") return false;
  const ws = workspace ?? cloud.home() ?? "";
  return method.startsWith("lock.") || (ws !== "" && cloud.rigIn(ws) !== null && (method === "rig.added" || method === "rig.proof"));
}

/// Subset of `heardWaiting` allowed from an unverified control-plane peer during moved-lock bootstrap: head-only
/// personal-log and commitment-verified body sync (no reads of local logs/bodies, no workspace-chain writes, no fork
/// switching), plus owner-verified `rig.added`/`rig.proof` on a rig.
const BOOTSTRAP_LOCK_METHODS: ReadonlySet<string> = new Set([
  "lock.person.kept",
  "lock.person.heads",
  "lock.person.offer",
  "lock.person.put",
  "lock.bodies.kept",
  "lock.bodies.offer",
]);

export function heardBootstrapWaiting(cloud: Cloud, method: unknown, workspace?: string | null): boolean {
  if (typeof method !== "string") return false;
  if (BOOTSTRAP_LOCK_METHODS.has(method)) return true;
  const ws = workspace ?? cloud.home() ?? "";
  return ws !== "" && cloud.rigIn(ws) !== null && (method === "rig.added" || method === "rig.proof");
}

export function member(cloud: Cloud, peer: string, workspace: string | null): string {
  if (!cloud.peersCurrent) throw new Error("workspace peer roster is not current; waiting for the control plane");
  const s = cloud.state;
  let of;
  if (workspace === null) {
    // Home is first in the roster. A home peer needs no lock or roster checks in unrelated joined workspaces.
    const home = cloud.home();
    const first = home === null ? null : cloud.membership(home);
    if (first !== null && first.peers.some((p) => p?.id === peer)) of = first;
    else {
      const all = cloud.memberships();
      of = all.find((m) => m.peers.some((p) => p?.id === peer)) ?? all[0];
    }
  } else {
    of = cloud.membership(workspace);
  }
  if (s === null || of === undefined || of === null) throw new Error("station is outside this workspace");
  if (!of.peers.some((p) => p?.id === peer) || peer === s.station) {
    // In the control plane's roster, left out only by safe mode: said so, not as if it were none of the workspace's.
    const where = workspace === null ? cloud.memberships() : [of];
    if (peer !== s.station && where.some((m) => cloud.unprotected(m.workspace).some((p) => p?.id === peer))) throw new Error(UNPROTECTED);
    throw new Error("peer is not another station in this workspace");
  }
  return of.workspace;
}

/// What `peers` answers (the transport's own roster): the stations of `workspace` (this station's first when null) it
/// calls, and those of it safe mode leaves out (`unprotected`, only when there are any), which it cannot.
export function roster(cloud: Cloud, workspace: string | null): { workspace: string; stations: any[]; current: boolean; unprotected?: any[] } {
  const of = workspace === null ? (cloud.memberships()[0] ?? null) : cloud.membership(workspace);
  const unprotected = of === null ? [] : cloud.unprotected(of.workspace);
  return { workspace: of?.workspace ?? "", stations: of?.peers ?? [], current: cloud.peersCurrent, ...(unprotected.length > 0 ? { unprotected } : {}) };
}

/// All of a stream, at most `limit` bytes.
async function readAll(stream: Stream, limit: number): Promise<Buffer> {
  const parts: Buffer[] = [];
  let size = 0;
  for (let more = await stream.read(); more; more = await stream.read()) {
    size += more.length;
    if (size > limit) throw new Error("peer message too large");
    parts.push(more);
  }
  return Buffer.concat(parts);
}

const within = wall.within;

/// What follows a head on `reader`'s stream, as it comes, each piece within IDLE_MS: to its end, or until its reader
/// stops (`return`, as a `for await` left early does) or it fails, when the stream is reset so its sender stops too.
class Incoming implements AsyncIterableIterator<Buffer> {
  /// All of it came.
  ended = false;
  /// Held by the station answering a request whose bytes these are: a handler that stops reading them (it failed as
  /// they came: its disk full) stops the stream only once its answer is through (`letGo`), so that the asker is told
  /// why, not that the stream was reset.
  held = false;
  #over = false;
  #stopLater = false;
  readonly #reader: Reader;
  constructor(reader: Reader) {
    this.#reader = reader;
  }
  [Symbol.asyncIterator]() {
    return this;
  }
  async next(): Promise<IteratorResult<Buffer>> {
    if (this.#over) return { done: true, value: undefined };
    const reader = this.#reader;
    if (reader.carry.length > 0) {
      const first = reader.carry;
      reader.carry = Buffer.alloc(0);
      return { done: false, value: first };
    }
    let more: Buffer | null;
    try {
      more = await within(IDLE_MS, reader.stream.read(), "the other station sent nothing for 30 s");
    } catch (error) {
      await this.return();
      throw error;
    }
    if (more === null) {
      this.ended = this.#over = true;
      return { done: true, value: undefined };
    }
    return { done: false, value: more };
  }
  async return(): Promise<IteratorResult<Buffer>> {
    if (!this.#over) {
      this.#over = true;
      if (this.held) this.#stopLater = true;
      else await this.#reader.stream.reset(STOPPED).catch(() => {});
    }
    return { done: true, value: undefined };
  }
  /// The answer through (or not to be sent): what was not read of it stopped now.
  async letGo(): Promise<void> {
    this.held = false;
    if (this.#stopLater || (!this.#over && !this.ended)) {
      this.#stopLater = false;
      this.#over = true;
      await this.#reader.stream.reset(STOPPED).catch(() => {});
    }
  }
}

/// What a request's bytes fail with when the other end took none of them for IDLE_MS.
const STALLED = "the other station took nothing for 30 s";

/// `bytes` written to `stream` as they come, each piece taken within IDLE_MS, and the stream finished; reset when they
/// fail on the way (a file that changed while it was read, the other end gone). `failed`, told before the reset (at
/// once: a read waiting on the stream is given its end as it is reset, front.ts `FrontStream.reset`) whether it was
/// the bytes' own source that failed (reading them, `CHECK_BYTES`) or the stream taking them, and with what.
async function sendBytes(stream: Stream, bytes: Bytes, failed?: (source: boolean, error: Error) => void, idleMs = IDLE_MS): Promise<void> {
  let source = true;
  try {
    for await (const piece of bytes) {
      bytes[CHECK_BYTES]?.();
      source = false;
      await within(idleMs, stream.write(piece), STALLED);
      source = true;
    }
    source = false;
    await stream.finish();
  } catch (error) {
    failed?.(source, error as Error);
    // (not waited for: where the other end is gone, a write is held by its flow control and the reset waits behind it,
    // in the shell, under its sending half's lock, until the connection itself ends: minutes. A move's pack of a chat's
    // room, its station killed as it went, held the turn so till that station came back, drill 3a 2026-11-16)
    void stream.reset(FAILED).catch(() => {});
    throw error;
  }
}

/// `stream`, what it takes and what comes on it counted in `meter` (bus.ts `METER`): a write once it was taken.
export function metered(stream: Stream, meter: Meter): Stream {
  return new Proxy(stream, {
    get(target, key) {
      if (key === "write") return async (piece: Buffer) => { await target.write(piece); meter.sent += piece.length; };
      if (key === "read") return async () => { const piece = await target.read(); if (piece !== null) meter.recv += piece.length; return piece; };
      const v = (target as any)[key];
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

/// The kind of path `conn` goes on now, asked of it (the front's answered anew, front.ts `pathsNow`).
async function pathNow(conn: Connection): Promise<PathKind> {
  const paths = conn.pathsNow !== undefined ? await conn.pathsNow() : (conn.paths?.() ?? []);
  const p = paths.find((x) => x.selected);
  return p?.relay ? "relay" : p?.ip ? "direct" : "unknown";
}

/// How long a request that may go only on the local network waits for its connection's path to turn direct: iroh
/// answers a dial as its handshake ends, often on a relay, and moves it to a direct path a moment later.
export const LAN_WAIT_MS = 3_000;
/// How often its path is asked again meanwhile.
const LAN_ASK_MS = 250;

/// Whether `conn` goes direct on the local network (mesh/lan.ts), asked of it as `pathNow` is, again every LAN_ASK_MS
/// for `waitMs`. Its paths not given, the connection gone meanwhile, or no path chosen by then (a connection gone or
/// dead), throws as that (`PeerGone`), never NotLan: only a path chosen off the local network is, said as what it goes
/// by (its relay, or its address).
async function lanWithin(conn: Connection, waitMs: number): Promise<true | string> {
  const until = wall.now() + waitMs;
  for (;;) {
    const paths = conn.pathsNow !== undefined ? await conn.pathsNow() : (conn.paths?.() ?? []);
    if (onLan(paths)) return true;
    if (conn.isClosed()) throw new PeerGone();
    if (wall.now() >= until) {
      const chosen = paths.find((p) => p.selected);
      if (chosen === undefined) throw new PeerGone();
      return chosen.relay ? `relay ${chosen.relay}` : chosen.ip ? chosen.ip : JSON.stringify(paths);
    }
    await wall.sleep(LAN_ASK_MS); // timer: a deadline (a new connection's path turning direct, asked again till then)
  }
}

/// Stations of other workspaces this one shares chats with (xshare/index.ts): whether it may ask one.
export type Outside = { reaches(target: string, workspace: string): boolean };

/// The workspace a request to `target` goes to: this one's, when it is one of its stations; another, when it is a
/// station this one shares chats with (`outside`). Throws why not otherwise.
function workspaceFor(cloud: Cloud, target: string, workspace: string | null, outside: Outside | undefined): string {
  // A rig of the workspace (a station that only runs tasks): asked as a station is; what it answers a chat is its own to say (rig/grants.ts).
  if (cloud.peersCurrent) {
    const rig = cloud.rigOf(target, workspace);
    if (rig !== null) return rig.workspace;
  }
  if (workspace === null || cloud.membership(workspace) !== null || outside === undefined) return member(cloud, target, workspace);
  if (cloud.home() === null) throw new Error("station is outside this workspace");
  if (!outside.reaches(target, workspace)) throw new Error("that station is of another workspace that shares no chat with this one");
  return workspace;
}

/// How long a request's answer is waited for.
const ANSWER_MS = 30_000;

/// What a request that got no answer in time says (each starts "peer request timed out", as callers match): a task's
/// (`task.*`, `file.*`, `sync.*`) is asked again by its task key; a read's (`*.read`, `*.list`, `*.get`, `*.size`,
/// `*.query`, and `task.list` and `task.mirrors`, a session's lists, which have no task key) is simply asked again;
/// `task.clean`'s is checked in the mirrors' list; any other may have run there. Every one said the task key's
/// (2026-12: agents asked a `session.read` or `session.message` again "by the same task key", which neither has).
export function lateWords(method: unknown): string {
  const m = typeof method === "string" ? method : "";
  if (m === "task.list" || m === "task.mirrors") return "peer request timed out; it only reads: ask again";
  // (a mirror's clean is by session and mirror, no task key: whether it went shows in the mirrors' list)
  if (m === "task.clean") return 'peer request timed out; execution may have happened — check action="mirrors"';
  if (/^(task|file|sync)\./.test(m)) return "peer request timed out; execution may have happened — query the same task key";
  if (/\.(read|list|get|size|query)$/.test(m)) return "peer request timed out; it only reads: ask again";
  return "peer request timed out; execution may have happened";
}
/// What a request fails with when no connection to its station came within its answer time (NoLink: nothing was sent;
/// Pion host_mesh peer_pool.pion says the same of a Connect timeout).
export const NOT_CONNECTED = "the other station did not answer: its connection timed out";
/// How long the receiving station waits to read a request's head line (aligned with ANSWER_MS so weak links carrying
/// large JSON heads do not fail earlier than the caller's own deadline).
const HEAD_READ_MS = ANSWER_MS;
/// A connection whose request was not answered in time is kept when its peer is heard within this (the answer is
/// late, the connection fine), closed when not. Asked three times within it (the addon's `answers`): a relay's round
/// trip of over a second still answers.
const HEARD_MS = 3_000;
/// A request not answered this long after it went, with nothing heard on its connection since, has the connection asked
/// whether its other end is still there (HEARD_MS more): one whose endpoint is gone (its station killed, or started
/// again with another endpoint) is dropped then, its requests failed with PeerGone, not after ANSWER_MS. A cached
/// connection to a station started again waited the whole 30 s, then QUIC's idle timeout (the drill, 2026-11-14).
const CHECK_MS = 2_000;

/// What a request fails with when its connection was found gone (its other end did not answer on it): it got no
/// answer, and the station that was asked may not have had it. Not a live peer that was slow (that is the timeout's).
export class PeerGone extends Error {
  constructor(message = "the other station's connection was gone: the request got no answer from it (asked again, it is dialed anew)") {
    super(message);
  }
}

/// Marks an error thrown after the request was written to an open stream (excluding explicit peer `Refused` and
/// `NoBytes`), so callers know the remote station may already have started executing it and must not fail over blindly.
const MAY_HAVE_RUN = Symbol("peer-may-have-run");
export const mayHaveRun = (error: unknown): boolean =>
  error !== null && typeof error === "object" && (error as { [MAY_HAVE_RUN]?: boolean })[MAY_HAVE_RUN] === true;

/// What a station's connections are closed with as its process stops or hands over to the next (mesh.ts `closing`; the
/// front's, stillfail-pion `part`, says the same words).
export const STOPPING = "station stopping";

/// A PeerGone the other station said: its process stopped or handed over to the next as the request waited, closing its
/// connection (`STOPPING`) with no answer. The station is there (the next process answers on a connection dialed anew),
/// but whether the one that stopped took the request is not known: it may have run it and lost its answer (a
/// hand-over's "peer answer not sent: write EPIPE", drill 7h). So only a request whose handler takes a repeat as the same
/// is asked again (move/station.ts `#ask`, `refusal`).
export class PeerStopped extends PeerGone {
  constructor() {
    super("the other station's process stopped or handed over as it was asked: its connection closed and the request got no answer (asked again, it is dialed anew)");
  }
}

/// A dial to a station shared by the requests waiting for it (`waiters`), given up as the last stops waiting.
type Dial = { made: Promise<Connection>; waiters: number; settled: boolean; abandoned: boolean; giveUp: () => void };

/// What the station transport's caller is given: its requests, and `arrived` for each connection another station
/// opens to this one (what this one keeps to it is asked whether it is still there: a station started again dials anew).
export type StationCall = PeerCall & { arrived(conn: Connection): void; close?(): void; rtts?(): Rtt[]; connected?(key: string): boolean };

/// Whether `conn` was closed by its other end's process stopping (`STOPPING`), as its close says.
const closedStopping = (conn: Connection): boolean => {
  const why = conn.closeReason?.() ?? null;
  return why !== null && why.kind === "application" && why.reason === STOPPING;
};

/// Anything received on `conn` (packets, else bytes); null where its addon says nothing.
const received = (conn: Connection): number | null => {
  const s = conn.stats?.();
  return s === undefined ? null : (s.rxPackets ?? s.rxBytes);
};

/// How this station asks the others: one connection kept per peer, dialed once however many requests wait for it, and
/// let go when it fails or its peer is no longer heard. `addr`: where a peer is, asked in a workspace (the relays its
/// ways keep on and those they turn off, relays.ts `stationAddr`; tests give its sockets). `answerMs`: how long an
/// answer is waited for, `checkMs` before its connection is asked whether it is still there, `heardMs` how long that
/// ask takes at most, `idleMs` how long a request's bytes wait for the other end to take a piece (tests shorten them).
export function peerCall(
  endpoint: Endpoint, cloud: Cloud, given?: (id: string, workspace?: string | null) => Addr, outside?: Outside, answerMs = ANSWER_MS,
  timing: { checkMs?: number; heardMs?: number; idleMs?: number; lanWaitMs?: number } = {},
  meshScope?: (target: string, workspace: string | null) => string | undefined,
): StationCall {
  const addr = given ?? ((id: string, workspace?: string | null) => stationAddr(cloud, id, workspace ?? null));
  // The relays each station is not reached through, held by the endpoint itself (peer-relays.ts), set before it is
  // dialed and as the ways change, on what its connections have too; where the endpoint holds none (one from before),
  // a connection whose chosen path goes through a relay turned off is closed instead (`goesThrough`).
  const held = given === undefined ? peerRelaysOf(endpoint, cloud) : null;
  const holds = () => held !== null && held.supported;
  /// Where a station is dialed: the endpoint holding its disabled relays, the dial says none (it would set them over).
  const dialAddr = (target: string, ws: string | null): Addr => {
    const a = { ...addr(target, ws), meshScope: meshScope?.(target, ws) };
    if (!holds()) return a;
    const { disabledRelays: _, ...rest } = a as Addr & { disabledRelays?: string[] };
    return rest;
  };
  const checkMs = timing.checkMs ?? CHECK_MS;
  const heardMs = timing.heardMs ?? HEARD_MS;
  const idleMs = timing.idleMs ?? IDLE_MS;
  const lanWaitMs = timing.lanWaitMs ?? LAN_WAIT_MS;
  const connections = new Map<string, Connection>();
  /// The workspace each station was last asked in: what a connection kept to it is held to as the ways change.
  const askedIn = new Map<string, string | null>();
  // A relay turned off: the connections kept through it let go at once, not as the next request comes (idle, they kept
  // it busy with their keep-alives meanwhile).
  const sweep = () => {
    if (holds()) return;
    for (const [target, conn] of [...connections]) {
      if (conn.isClosed() || !goesThrough(conn, addr(target, askedIn.get(target) ?? null).disabledRelays)) continue;
      connections.delete(target);
      log.info("mesh", "a station's connection goes through a relay turned off: closed", { peer: target.slice(0, 12) });
      conn.close(0, "its relay turned off");
    }
  };
  const stopSweeping = given === undefined ? onRelaysChanged(cloud, sweep) : () => {};
  /// Whether a connection's other end is still there: one ask a connection at a time, however many wait on it. An addon
  /// from before (no `answers`) counts as there.
  const asking = new Map<Connection, Promise<boolean>>();
  const there = (conn: Connection): Promise<boolean> => {
    if (conn.isClosed()) return Promise.resolve(false);
    if (conn.answers === undefined) return Promise.resolve(true);
    let ask = asking.get(conn);
    if (ask === undefined) {
      ask = conn.answers(heardMs).catch(() => false).finally(() => asking.delete(conn));
      asking.set(conn, ask);
    }
    return ask;
  };
  /// Connections found gone: what waited on them fails with PeerGone.
  const found = new WeakSet<Connection>();
  const drop = (target: string, conn: Connection) => {
    if (connections.get(target) === conn) connections.delete(target);
    if (conn.isClosed()) return;
    found.add(conn);
    log.info("mesh", "a station's connection is gone: closed", { peer: target.slice(0, 12) });
    conn.close(0, "not answering");
  };
  /// Once `conn` is found gone while `answer` waits (CHECK_MS on with nothing heard since `before`): PeerGone. `stop`
  /// once the answer came.
  const watch = (target: string, conn: Connection, before: number | null) => {
    let stop = () => {};
    const gone = new Promise<never>((_, reject) => {
      let over = false;
      const timer = wall.after(checkMs, () => { // timer: a deadline (the connection asked whether it is there)
        if (over || (before !== null && (received(conn) ?? before) > before)) return;
        void there(conn).then((yes) => {
          if (over || yes) return;
          drop(target, conn);
          reject(new PeerGone());
        });
      });
      stop = () => { over = true; timer(); };
    });
    gone.catch(() => {});
    return { gone, stop };
  };
  // Each request dialed its own while none was open, and one that timed out dropped its connection for the next to
  // dial another, the old one left open with its requests still run: a station following dozens of tasks on a loaded
  // one dialed dozens at once, again after each timeout, and the loaded one answered all of them (2026-10-21, one station to
  // another).
  // A dial is given up (its handshake, `givenUp`) once no request waits for it any more: left going, iroh retransmitted
  // its Initial packets to every relay for the connection's idle timeout, ten minutes, and to a station started again
  // meanwhile they came as `authentication failed` by the batch (2026-11-16); one that came up too late is closed.
  const dialing = new Map<string, Dial>();
  const connected = (target: string, ws: string | null, reuseOnly: boolean): { made: Promise<Connection>; dial: Dial | null; leave(): void } => {
    const open = connections.get(target);
    if (open !== undefined && !open.isClosed()) {
      // Kept from before its relay was turned off (the workspace's ways): let go, dialed anew through those on.
      if (holds() || !goesThrough(open, addr(target, ws).disabledRelays)) return { made: (held?.hold(target) ?? Promise.resolve()).then(() => open), dial: null, leave: () => {} };
      connections.delete(target);
      log.info("mesh", "a station's connection goes through a relay turned off: closed, dialed anew", { peer: target.slice(0, 12) });
      open.close(0, "its relay turned off");
    }
    if (reuseOnly) throw new NoLink("no open connection to that station");
    let dial = dialing.get(target);
    if (dial === undefined) {
      let giveUp = () => {};
      const givenUp = new Promise<void>((resolve) => (giveUp = resolve));
      const made: Promise<Connection> = (held === null ? Promise.resolve() : held.hold(target)).then(() => endpoint.connect(dialAddr(target, ws), PEER_BYTES_ALPN, [PEER_ALPN], givenUp)).then(
        (conn) => {
          if (d.abandoned) {
            conn.close(0, "too late");
            throw new NoLink("peer unavailable: its dial was given up");
          }
          connections.set(target, conn);
          return conn;
        },
        (error) => {
          throw new NoLink(`peer unavailable or does not support station RPC: ${(error as Error).message}`);
        },
      );
      const d: Dial = { made, waiters: 0, settled: false, abandoned: false, giveUp };
      const settled = () => {
        d.settled = true;
        if (dialing.get(target) === d) dialing.delete(target);
      };
      made.then(settled, settled);
      dialing.set(target, d);
      dial = d;
    }
    const of = dial;
    of.waiters++;
    let left = false;
    return {
      made: of.made,
      dial: of,
      leave: () => {
        if (left) return;
        left = true;
        of.waiters--;
        if (of.settled || of.waiters > 0) return;
        if (dialing.get(target) === of) dialing.delete(target);
        of.abandoned = true;
        of.giveUp();
      },
    };
  };
  /// After a request failed on `conn`: whether its other end's process closed it stopping. Its close may be told a moment
  /// after the stream failed (a front's connection hears it from the front): a connection not closed yet is asked
  /// whether its other end is there (`there`, at once for one that is), and one that is not is waited for to close, at
  /// most `heardMs` more: a connection whose other end is stuck, never answering nor closing, held the request (and
  /// what waited on it, a borrowed account's turn) forever (FB-34); it is let go instead (`letGo`).
  const stoppedThere = async (conn: Connection): Promise<boolean> => {
    if (closedStopping(conn)) return true;
    if (conn.closeReason === undefined) return false;
    if (!conn.isClosed()) {
      if (await there(conn)) return false;
      // timer: a deadline (a close told a moment after the connection was found not there)
      if (!conn.isClosed()) await within(heardMs, conn.closed(), "not closed").catch(() => {});
      return closedStopping(conn);
    }
    await conn.closed().catch(() => {});
    return closedStopping(conn);
  };
  /// After a request failed on `conn`: closed, or its peer not heard, it goes (the next request dials again).
  const letGo = async (target: string, conn: Connection) => {
    if (connections.get(target) !== conn) return;
    const heard = !conn.isClosed() && conn.answers !== undefined && (await there(conn));
    if (heard || connections.get(target) !== conn) return;
    connections.delete(target);
    conn.close(0, "not answering");
  };
  const ask: PeerCall = async (target, workspace, request) => {
    if (target === "" && request?.method === "peers") {
      const listed = roster(cloud, workspace);
      const rigs = listed.workspace === "" ? [] : cloud.rigs(listed.workspace);
      // (in security mode: those named and not signed for yet, so a task sent to one says why it is not taken)
      const waiting = listed.workspace === "" ? [] : cloud.rigsNamed(listed.workspace).filter((r) => !rigs.some((x) => x.id === r.id));
      return { ...listed, ...(rigs.length > 0 ? { rigs } : {}), ...(waiting.length > 0 ? { rigsWaiting: waiting } : {}) };
    }
    // A rig the control plane names in a workspace in security mode, not signed for here yet: asked for what its
    // person signed for it (`rig.proof`, rigs/adds.ts), and for nothing else until that checks out.
    const proof = request?.method === "rig.proof" && workspace !== null && cloud.peersCurrent && cloud.rigsNamed(workspace).some((r) => r.id === target);
    // A joined workspace whose moved chain the plane offered this station, which pins none of it yet (mesh/moved-pin.ts):
    // its stations as the plane lists them asked the lock's own methods alone, to bring the logs and bodies that would
    // name this station; it is none of its memberships until it pins the chain (each station asked checks the asker
    // itself, peer.ts `member`, by the state it holds).
    const offered = workspace !== null && cloud.peersCurrent && cloud.movedOffered?.has(workspace) === true && typeof request?.method === "string" && request.method.startsWith("lock.")
      && (cloud.state?.joined ?? []).some((j) => j.workspace === workspace && j.peers.some((p) => p?.id === target));
    const ws = proof || offered ? workspace : workspaceFor(cloud, target, workspace, outside);
    askedIn.set(target, ws);
    let conn: Connection | null = null;
    let dial: Dial | null = null;
    let leave = () => {};
    // The request's stream, once its connection gave one; and whether a stream is being waited for (`opening`).
    let opened: Stream | null = null;
    let opening = false;
    let starved = false;
    // Whether bytes of this request were written to the stream (once true, a non-Refused error is ambiguous).
    let wrote = false;
    let cancelled = false;
    // Whether the request was given up before its connection came (its dial late): said NoLink, so nothing may go after.
    let dialTimedOut = false;
    const beforeWrite = () => {
      try {
        request?.[CHECK_BYTES]?.();
      } catch (error) {
        cancelled = true;
        throw error;
      }
      wrote = true;
    };
    const mark = <T>(e: T): T => {
      if (wrote && !(e instanceof Refused) && !(e instanceof NoBytes) && e !== null && typeof e === "object") {
        (e as { [MAY_HAVE_RUN]?: boolean })[MAY_HAVE_RUN] = true;
      }
      return e;
    };
    // A connection gives each request a stream of its own, up to as many at once as its other end allows (QUIC's
    // MAX_STREAMS, 100 bidi by default); a stream counts until both its ends ended it. Once that many are held (answers
    // that never came, on a station of before that kept them open), no stream comes: every request on the connection
    // timed out while its other end still answered whether it is there, so it was never let go (`letGo`): 21 minutes of
    // a station's Feishu events to another lost, until the asking station was restarted (2026-11-25).
    const open = async (c: Connection) => {
      opening = true;
      try {
        const stream = body === null ? await c.openBi() : await within(answerMs, c.openBi(), late);
        opened = stream;
        // (a request that may go only on the local network: its connection's path asked before anything is written)
        const lan = lanOnly ? await lanWithin(c, lanWaitMs) : true;
        if (lan !== true) {
          log.info("mesh", `a copy not sent: its connection goes by ${lan}, not direct on the local network`, { peer: target });
          void stream.reset(STOPPED).catch(() => {});
          throw new NotLan("that station is not reached directly on this station's local network");
        }
        if (meter !== null) {
          void pathNow(c).then((p) => { meter.path = p; }, () => {});
          return metered(stream, meter);
        }
        return stream;
      } catch (error) {
        if ((error as Error)?.message === late) starved = true;
        throw error;
      } finally {
        opening = false;
      }
    };
    const late = lateWords(request?.method);
    const meter = meterOf(request);
    const lanOnly = request !== null && typeof request === "object" && request[LAN_ONLY] === true;
    // What goes after the request (a file): sent as the other end takes it, however long that is; the answer is
    // waited for answerMs once they all went.
    const body = bytesOf(request);
    // Requests are bounded and retriable by their task key: a timeout is never "not run" (ask again by the key).
    const call = async () => {
      const dialed = connected(target, ws, request?.[REUSE_ONLY] === true);
      dial = dialed.dial;
      leave = dialed.leave;
      conn = body === null ? await dialed.made : await within(answerMs, dialed.made, late);
      leave();
      // (its dial came up after the request was given up as not connected, another request keeping the dial: nothing
      // goes, as its caller was told none went)
      if (dialTimedOut) throw new NoLink(NOT_CONNECTED);
      if (!conn.alpn().equals(PEER_BYTES_ALPN)) {
        if (body !== null) throw new NoBytes("that station takes files only in chunks (it is not updated yet)");
        const stream = await open(conn);
        const before = received(conn);
        const bytes = Buffer.from(JSON.stringify({ workspace: ws, request }));
        if (bytes.length > MAX_MESSAGE) throw new Error("peer request too large");
        beforeWrite();
        await stream.write(bytes);
        await stream.finish();
        const watched = watch(target, conn, before);
        const read = await Promise.race([readAll(stream, MAX_MESSAGE), watched.gone]).finally(watched.stop);
        const answer = JSON.parse(read.toString("utf8"));
        if (typeof answer?.error === "string") {
          if (answer.timeout === true || answer.error === "peer request timed out") throw new Error(answer.error);
          throw new Refused(answer.error);
        }
        return answer?.result ?? null;
      }
      const stream = await open(conn);
      // (what was heard before the request went: anything after it says its other end is there)
      const before = received(conn);
      const head = Buffer.from(JSON.stringify({ workspace: ws, request, ...(body === null ? {} : { bytes: true }) }) + "\n");
      if (head.length > MAX_MESSAGE) throw new Error("peer request too large");
      const reader = new Reader(stream, MAX_MESSAGE);
      let answer: any;
      beforeWrite();
      if (body === null) {
        await stream.write(head);
        await stream.finish();
        const watched = watch(target, conn, before);
        answer = await Promise.race([reader.line(), watched.gone]).finally(watched.stop);
      } else {
        await within(idleMs, stream.write(head), late);
        // A refusal can come before they all went (the other end read none of them): the rest is not sent.
        const answered = reader.line();
        answered.catch(() => {});
        let sent = false;
        // (the bytes' own source failing, as they went: what the caller is told, not that the other answered nothing,
        // which the stream's reset makes the reader read; the stream taking them failing is the other end's, as before)
        let sourceFailed: Error | null = null;
        const sending = sendBytes(stream, body, (source, error) => {
          if (source) sourceFailed = error;
          log.info("mesh", source ? "a request's bytes failed at their source: its stream reset" : "a request's bytes were not taken by the stream: its stream reset", { peer: target.slice(0, 12), method: String(request?.method ?? ""), error: error.message });
        }, idleMs).then(() => void (sent = true));
        await Promise.race([sending, answered]);
        const watched = watch(target, conn, before);
        answer = await within(answerMs, Promise.race([answered, watched.gone]), late).finally(watched.stop);
        if (!sent) {
          // (not waited for, as `sendBytes`'s: an answer that came early from an end gone since, and a write held by
          // flow control, would hold the reset behind it till the connection ends)
          void stream.reset(STOPPED).catch(() => {});
          sending.catch(() => {});
        }
        // (no answer came, its bytes having failed at their source: that is why, as it is)
        if (answer === null && sourceFailed !== null) throw sourceFailed;
      }
      if (answer === null) throw new Error("the other station answered nothing");
      if (typeof answer?.error === "string") {
        if (answer.timeout === true || answer.error === "peer request timed out") throw new Error(answer.error);
        throw new Refused(answer.error);
      }
      const result = answer?.result ?? null;
      if (answer?.bytes !== true) return result;
      if (result === null || typeof result !== "object") throw new Error("bytes after an answer that is no object");
      return Object.assign(result, { [BYTES]: new Incoming(reader) });
    };
    try {
      return await (body === null ? within(answerMs, call(), late) : call());
    } catch (error) {
      // Set inside `call` (which TypeScript does not follow).
      const failed = conn as Connection | null;
      const dialed = dial as Dial | null;
      if (failed === null && (error as Error)?.message === late) dialTimedOut = true;
      // (no longer waiting for its dial: the last to stop gives it up)
      leave();
      // Given up on (its answer late, its connection gone, its bytes not taken): its stream ended both ways, so that it
      // stops counting against the connection's streams, and its other end stops waiting to send an answer nobody reads.
      const stream = opened as Stream | null;
      if (stream !== null && !(error instanceof Refused) && !(error instanceof NoBytes)) void stream.reset(STOPPED).catch(() => {});
      // A local cancellation says nothing about the connection.
      if (cancelled) throw error;
      // Local front-to-Node Unix socket handoff failed (e.g. backlog full under local load): the remote peer QUIC
      // connection itself is healthy, so fail only this request without closing or probing/evicting the peer link.
      if (error instanceof LocalStreamHandoffError) throw mark(error);
      // (a request kept off a path not of the local network: nothing went, and its connection is as it was)
      if (error instanceof NotLan) throw error;
      // (its connection found gone, by this request or another: said so, whatever the stream failed with as it closed)
      if (failed !== null && found.has(failed)) throw mark(error instanceof PeerGone ? error : new PeerGone());
      // (no stream came in time on a connection that is there: it has none left to give, whatever its other end answers;
      // let go, so the next request dials anew, and what else waits on it fails now rather than at its own timeout)
      if (failed !== null && (opening || starved) && (error as Error)?.message === late && !failed.isClosed()) {
        if (connections.get(target) === failed) connections.delete(target);
        found.add(failed);
        log.warn("mesh", "a station's connection gave no stream in time: closed", { peer: target.slice(0, 12) });
        failed.close(0, "no stream");
        throw mark(error);
      }
      // (its bytes not taken for IDLE_MS, its other end not there: gone, as `watch` finds a request's connection not
      // answering, never waited on to close below: a station killed closes only as QUIC gives the connection up, and a
      // move's pack, its station killed as it went, held the turn till that station came back, drill 3a 2026-11-16)
      if (failed !== null && (error as Error)?.message === STALLED && !failed.isClosed() && !(await there(failed))) {
        drop(target, failed);
        throw mark(new PeerGone());
      }
      // (its connection closed by the other station's process stopping or handing over, with no answer: said so, and
      // let go at once, so the next request dials the process that answers now)
      if (failed !== null && !(error instanceof Refused) && !(error instanceof NoBytes) && (error as Error)?.message !== late && (await stoppedThere(failed))) {
        if (connections.get(target) === failed) connections.delete(target);
        throw mark(new PeerStopped());
      }
      if (!(error instanceof Refused) && !(error instanceof NoBytes) && failed !== null) void letGo(target, failed);
      // Not connected in time: the next request dials again rather than wait on this dial.
      if (failed === null && dialed !== null && dialing.get(target) === dialed) dialing.delete(target);
      // (no connection came in time: nothing was written, and the station was not reached, as Pion's host_mesh says a
      // Connect timeout: `unreached`, never "execution may have happened")
      if (dialTimedOut) throw new NoLink(NOT_CONNECTED);
      throw mark(error);
    }
  };
  /// A station connected to this one: the connection kept to it, where it is not the same station's still (started
  /// again: another endpoint, the one kept leading nowhere), is found gone and dropped, what waits on it failed at once.
  const arrived = (conn: Connection) => {
    const target = conn.remoteId();
    // (a station that came to this one: held to its disabled relays as one dialed is, its connection's paths too)
    void held?.hold(target).catch((error) => {
      log.warn("mesh", "incoming station relay policy failed", { peer: target.slice(0, 12), error: (error as Error).message });
      conn.close(0, "relay policy unavailable");
    });
    const kept = connections.get(target);
    if (kept === undefined || kept === conn || kept.isClosed()) return;
    void there(kept).then((yes) => { if (!yes) drop(target, kept); });
  };
  /// The round trip of each connection kept to another station, its chosen path's: what queues at this machine's uplink
  /// shows on every one (replica/pace.ts gives way by it).
  const rtts = (): Rtt[] => {
    const out: Rtt[] = [];
    for (const [key, conn] of connections) {
      if (conn.isClosed()) continue;
      const ms = conn.paths?.().find((p) => p.selected)?.rttMs;
      if (typeof ms === "number" && Number.isFinite(ms) && ms > 0) out.push({ key, ms });
    }
    return out;
  };
  /// Whether a connection to `key` is kept and open now, whether or not its path has reported a round trip yet
  /// (loopback, a sub-millisecond LAN, one just dialed).
  const isOpen = (key: string): boolean => {
    const conn = connections.get(key);
    return conn !== undefined && !conn.isClosed();
  };
  return Object.assign(ask, { arrived, close: stopSweeping, rtts, connected: isOpen });
}

/// What `peer` is to this station now: `inside`, whether it is one of its workspaces' stations (throws why not when it
/// may not be heard at all); `rig`, whether it is a rig of one of them (a station that only runs tasks: heard for what
/// it tells of itself alone).
function peerChecks(cloud: Cloud, remote: Pick<PeerBus, "hearsOutside">, peer: string): { inside: () => boolean; rig: () => boolean } {
  const outsider = (error: unknown) =>
    cloud.peersCurrent && remote.hearsOutside?.() === true && cloud.state !== null && cloud.home() !== null && peer !== cloud.state.station ? false : error;
  return {
    inside: () => {
      try {
        member(cloud, peer, null);
        return true;
      } catch (error) {
        const why = outsider(error);
        if (why !== false) throw why;
        return false;
      }
    },
    rig: () => cloud.peersCurrent && cloud.rigOf(peer) !== null,
  };
}

/// A request of station `peer` in `workspace`, however it came (a stream of `stillfail/station/2`, servePeer; a hub's
/// `ask.in` or mailbox message, mesh/hub-transport.ts): checked as the station it is in that workspace now (one of its
/// stations, a rig of it, a control-plane peer bootstrapping its lock, or one of another workspace a chat is shared
/// with) and answered by the part that answers it. Throws why not.
export async function answerPeerRequest(
  cloud: Cloud,
  remote: Pick<PeerBus, "handle" | "handleOutside" | "hearsOutside">,
  meshDirectory: ((peer: string, workspace: string, request: any) => Promise<unknown>) | undefined,
  peer: string,
  workspace: string,
  request: any,
): Promise<unknown> {
  const { inside, rig } = peerChecks(cloud, remote, peer);
  // Check per workspace whether `peer` is a formal peer or a rig, so a mixed-mode peer (full in WS A,
  // rig in WS B) is never misclassified as a rig when calling in WS A.
  const localIsRig = cloud.rigIn(workspace) !== null;
  const inPeers = cloud.peersCurrent && cloud.membership(workspace)?.peers.some((p) => p?.id === peer) === true;
  const asRig = !inPeers && cloud.peersCurrent ? cloud.rigOf(peer, workspace) : null;
  const bootstrap = !inPeers && asRig === null && cloud.peersCurrent ? (cloud.bootstrapPeer?.(peer, workspace) ?? null) : null;
  if (!inPeers && asRig === null && bootstrap === null && rig() && !remote.hearsOutside?.()) throw new Error("a rig asks nothing of a station");
  const ours = asRig === null && bootstrap === null && inside();
  const there = ours && inPeers;
  if (asRig !== null) {
    const method = request?.method;
    if (method !== "task.changed" && !(typeof method === "string" && RIG_TELLS.has(method))) {
      // A rig of `workspace` that is a whole station of another workspace (`as`) is heard as that workspace's station
      // for the chats shared with it, as any other outsider is: what it asks for the one it is a rig of stays refused.
      const as = request?.as;
      if (!localIsRig && remote.hearsOutside?.() === true && typeof as === "string" && as !== "" && as !== workspace) {
        return await remote.handleOutside(peer, request ?? null, workspace);
      }
      throw new Error("a rig asks nothing of a station");
    }
    return await remote.handle(workspace, peer, request ?? null);
  } else if (bootstrap !== null) {
    const method = request?.method;
    const tagged = request !== null && typeof request === "object"
      ? Object.assign(request, { [BOOTSTRAP_PEER]: true })
      : request ?? null;
    if (bootstrap === "waiting") {
      if (!heardBootstrapWaiting(cloud, method, workspace)) throw new Error(NOT_GIVEN);
      const result = typeof method === "string" && method.startsWith("lock.")
        ? answerLockBootstrap(cloud, request, workspace, peer)
        : await remote.handle(workspace, peer, tagged);
      if (method === "lock.person.put" || method === "lock.person.offer") await personChainsOf(cloud).written();
      return result;
    } else {
      // Joined rig awaiting its workspace lock (`unpinned`/`pending`): only owner-verified `rig.added` and
      // `rig.proof` are heard until the lock is pinned.
      if (method !== "rig.added" && method !== "rig.proof") throw new Error(NOT_GIVEN);
      return await remote.handle(workspace, peer, tagged);
    }
  } else if (there || (ours && !remote.hearsOutside?.())) {
    member(cloud, peer, workspace);
    const method = request?.method;
    // (a workspace whose chain moved, this station waiting for its root's log or `open`: its chain's stations are
    // answered only the lock's own, which bring it what it lacks: Cloud `rosterOf`)
    const w = workspace && workspace !== cloud.home() ? workspace : null;
    if (cloud.waiting(w) && !heardWaiting(cloud, method, workspace)) throw new Error(NOT_GIVEN);
    const result = typeof method === "string" && method.startsWith("lock.") ? answerLock(cloud, request, workspace, peer)
      // The workspace's ways (mesh/ways.ts), kept level between its stations.
      : typeof method === "string" && method.startsWith("ways.") ? answerWays(waysOf(cloud), request, workspace ?? cloud.home() ?? "")
      // When this station is a rig in `workspace`, disallow stationMarks / meshScopes / meshRelays and
      // route everything else through remote.handle (where rig.#guard enforces the explicit rig method allowlist).
      : !localIsRig && typeof method === "string" && method.startsWith("stationMarks.") ? answerMarks(stationMarksOf(cloud), request, workspace ?? cloud.home() ?? "")
      : !localIsRig && (method === "meshScopes.exchange" || method === "meshRelays.exchange" || method === "meshRelays.revoke") && meshDirectory ? await meshDirectory(peer, workspace ?? cloud.home() ?? "", request)
      : localIsRig && (method === "projects.names" || method === "thread.classify") ? (() => { throw new Error(`a rig does not answer ${method}`); })()
      : await remote.handle(workspace, peer, request ?? null);
    // (a person's chain it took answered once it is on disk: person-chains.ts `written`)
    if (method === "lock.person.put" || method === "lock.person.offer") await personChainsOf(cloud).written();
    return result;
  } else {
    if (localIsRig) throw new Error("a rig does not serve outside workspaces");
    if (cloud.membership(workspace) === null) throw new Error("station is outside this workspace");
    // Production full stations register an outside handler (`hearsOutside() === true`), so an unvouched
    // control-plane-listed rig's `rig.hello`/`rig.changed` lands here instead of failing `inside()` at accept:
    // trigger an immediate `rig.proof` re-probe while `handleOutside` still refuses the tell fail-closed.
    const method = request?.method;
    if (
      cloud.peersCurrent
      && (method === "rig.hello" || method === "rig.changed")
      && cloud.rigOf(peer, workspace) === null
      && cloud.rigsNamed(workspace).some((r) => r.id === peer)
    ) {
      cloud.onUnvouchedRig?.(workspace, peer);
    }
    return await remote.handleOutside(peer, request ?? null, workspace);
  }
}

/// Another station's connection: each of its requests answered by the remote tasks, while it belongs.
/// A station of another workspace is heard too while chats are shared across workspaces (`remote.hearsOutside`): each
/// of its requests must name this workspace, and only what is shared with its own is answered (xshare/index.ts). One
/// that shares a workspace with this station but asks in another of this station's is heard as such a station there.
/// Which of the two it is, is looked at for each request, as the roster is then: a connection made while the roster
/// was not current yet (this station just started) was taken for an outsider's for its whole life, every request of
/// the workspace's own stations refused as sharing no chat until it idled out (2026-10-17). While the roster is not
/// current a request is refused as that, and the caller asks again.
export async function servePeer(
  conn: Connection,
  cloud: Cloud,
  remote: Pick<PeerBus, "handle" | "handleOutside" | "hearsOutside">,
  meshDirectory?: (peer: string, workspace: string, request: any) => Promise<unknown>,
  timing: { headReadMs?: number } = {},
) {
  const headReadMs = timing.headReadMs ?? HEAD_READ_MS;
  const peer = conn.remoteId();
  const { inside, rig } = peerChecks(cloud, remote, peer);
  /// Whether `peer` is a control-plane peer allowed to bootstrap safe-mode state (moved-chain `waiting` or joined-rig
  /// `unpinned`/`pending`), so pure rigs and waiting stations do not drop its connection before the first stream.
  const bootstrapAny = () => cloud.peersCurrent && (cloud.bootstrapPeer?.(peer) ?? null) !== null;
  // Not to be heard at all: the connection ends. Check normal workspace membership first so the hot path never runs
  // `bootstrapAny()`; only fall back to safe-mode bootstrap admission when `inside()` rejects.
  if (!rig()) {
    try {
      inside();
    } catch (error) {
      if (cloud.peersCurrent && !bootstrapAny()) {
        // If an unvouched control-plane-listed rig attempted to connect (e.g. `rig.hello` after promoting its proof),
        // kick an immediate `rig.proof` re-probe while still refusing the inbound connection fail-closed.
        for (const m of cloud.fullMemberships()) {
          if (cloud.rigOf(peer, m.workspace) === null && cloud.rigsNamed(m.workspace).some((r) => r.id === peer)) {
            cloud.onUnvouchedRig?.(m.workspace, peer);
          }
        }
        throw error;
      }
    }
  }
  // Each request answered on its own, as it comes: answered one after another, a slow one (a sync while the station
  // was loaded) held up every other one of the caller's, whose chats all share the connection; each timed out at 30 s,
  // the caller dialed again and its next requests queued behind the same, while those left on the old connection were
  // still run (2026-10-20, between stations for hours after the load came down). Idle only with none being answered.
  // The stream being waited for stays the one waited for past each minute: one asked for again would be lost to it.
  let answering = 0;
  let next: Promise<Stream | null> | null = null;
  for (;;) {
    next ??= conn.acceptBi();
    let stream: Stream | null;
    try {
      stream = await within(60_000, next, "peer idle");
    } catch (error) {
      if (answering > 0) continue;
      throw error;
    }
    next = null;
    if (stream === null) return;
    answering++;
    void answerStream(stream).finally(() => answering--);
  }

  async function answerStream(stream: Stream) {
    const bytes = conn.alpn().equals(PEER_BYTES_ALPN);
    const reader = new Reader(stream, MAX_MESSAGE);
    let answer: { result?: unknown; error?: string; timeout?: true; bytes?: true };
    let headTimedOut = false;
    let asked: unknown = null;
    // The request's bytes, and the answer's.
    let incoming: Incoming | null = null;
    let outgoing: Bytes | null = null;
    const begun = performance.now();
    // The caller gave up before the answer went (its request timed out, and it reset the stream, which stops this end
    // with its code): this end reset too, at once, so the stream stops counting against the connection's streams while
    // its handler goes on. Kept open till the handler ended, as many handlers that never end held all the caller's
    // streams, and no request of its got one. (null, or nothing: not a stop, as a front from before says of any stream)
    let unanswered = true;
    void stream.stopped().then((code) => { if (unanswered && typeof code === "number") void stream.reset(STOPPED).catch(() => {}); }, () => {});
    try {
      const envelope = await (bytes
        ? within(headReadMs, reader.line(), "peer request timed out")
        : within(headReadMs, readAll(stream, MAX_MESSAGE), "peer request timed out").then((buf) => JSON.parse(buf.toString("utf8")))
      ).catch((err) => {
        if ((err as Error)?.message === "peer request timed out") headTimedOut = true;
        throw err;
      });
      if (typeof envelope?.workspace !== "string") throw new Error("workspace missing");
      asked = envelope.request;
      // A file asked for whole (`whole`, bus.ts) on the transport of before: answered as then, a chunk.
      if (!bytes && envelope.request !== null && typeof envelope.request === "object") delete envelope.request.whole;
      if (bytes && envelope.bytes === true) {
        if (envelope.request === null || typeof envelope.request !== "object") throw new Error("bytes after a request that is no object");
        incoming = new Incoming(reader);
        incoming.held = true;
        envelope.request[BYTES] = incoming;
      }
      const result = await answerPeerRequest(cloud, remote, meshDirectory, peer, envelope.workspace, envelope.request ?? null);
      outgoing = bytesOf(result);
      if (outgoing !== null && !bytes) throw new Error("this answer has bytes the caller's transport cannot take");
      answer = outgoing === null ? { result } : { result, bytes: true };
    } catch (error) {
      answer = headTimedOut ? { error: (error as Error).message, timeout: true } : { error: (error as Error).message };
      outgoing = null;
    }
    // A request this slow has callers giving up at 30 s: said, so who held the station up is found (2026-10-20: nothing
    // in the other station's log said which request took it twenty minutes). An empty field is left out; its error says
    // whether it was slow to arrive (`peer request timed out`, nothing asked) or to be answered.
    const ms = Math.round(performance.now() - begun);
    const r = asked as { method?: unknown; session?: unknown; key?: unknown } | null;
    const method = String(r?.method ?? "");
    if (ms >= (method === "replica.put" ? SLOW_PUT_MS : SLOW_MS)) {
      const session = String(r?.session ?? ""), key = String(r?.key ?? "");
      log.warn("mesh", "peer request answered slowly", {
        peer: peer.slice(0, 12), ...(method !== "" ? { method } : {}), ...(session !== "" ? { session } : {}), ...(key !== "" ? { key } : {}), ms,
        ...(answer.error !== undefined ? { error: answer.error } : {}),
      });
    }
    // A guarded answer may have become unauthorized since its handler returned. Do not send its head (including the
    // body size) either; after the head, sendBytes checks again immediately before each body write.
    try { outgoing?.[CHECK_BYTES]?.(); }
    catch (error) { answer = { error: (error as Error).message }; outgoing = null; }
    unanswered = false;
    try {
      await stream.write(Buffer.from(JSON.stringify(answer) + (bytes ? "\n" : "")));
      if (outgoing !== null) await sendBytes(stream, outgoing);
      else await stream.finish();
    } catch (error) {
      // The caller gone (it gave up, the connection closed, it stopped reading), or the answer's bytes failed on the way.
      log.info("mesh", "peer answer not sent", { error: (error as Error).message, ...(answer.error !== undefined ? { failed: answer.error } : {}) });
      void incoming?.letGo();
      return;
    }
    // Bytes of the request not read (refused before, or its handler failed as they came): once the answer is through,
    // the caller is stopped sending them.
    void within(10_000, stream.stopped(), "")
      .catch(() => {})
      .finally(() => void incoming?.letGo());
  }
}
