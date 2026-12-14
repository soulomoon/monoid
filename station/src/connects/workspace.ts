// The workspace's connects (connects/remote.ts) as a part of the agents' side: on the station a connect runs on, its
// platform's events routed to the station a chat of their thread runs on, the calls of those chats answered, the connect
// moved to another station by hand (POST /connects/:id/move); on the station a chat runs on, the events taken and the
// connect's surface asked; on every one, whether a connect being added runs on another station already.
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { appendFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Clock, Duration, Effect, Layer } from "effect";
import type { Route } from "../api/admin.ts";
import { codedError, codedRefusal, error, input, ok, Refused, refusedAnswer, segment } from "../api/request.ts";
import { type Inbox, NoLink, Refused as Declined } from "../mesh/bus.ts";
import { PeerGone, PeerStopped, mayHaveRun } from "../mesh/peer.ts";
import { HubError, type HubClient } from "../mesh/hub-client.ts";
import { HUB_PEER } from "../mesh/hub-protocol.ts";
import { Fibers } from "../ops/fibers.ts";
import { log } from "../ops/log.ts";
import { stationLang, tr } from "../ops/i18n.ts";
import { Agents } from "../sessions/agents.ts";
import { type ChatEvent, markNotice } from "../sessions/chat.ts";
import type { ConnectKind } from "../sessions/config.ts";
import { type Hub, Retiring } from "../sessions/hub.ts";
import { ControlPlane, MeshSide, Parts, Paths, Peers, StationConfig, Store } from "../services.ts";
import type { Store as StoreT } from "../store/store.ts";
import { isSlackWrite } from "../tools/mcp.ts";
import { lessBusy } from "../../../shared/station-busy.ts";
import type { FeishuThreadsSnapshot } from "../feishu/threads.ts";
import type { NameBook } from "./names.ts";
import { HubConnectSurface, bareStationId, describeFromEntry, hasRequiredCredentials, hubConfigFromStation, hubConnectIdFor, isHubConnectId, stationConfigFromHub } from "./hub.ts";
import { manages } from "../api/routes/connects.ts";
import { BOTS, CALL, CLAIM, DIRECTORY, EVENT, HOLDS, LIST, MOVED, ROUTE, ROUTED, RemoteConnects, RemoteSurface, TAKE, THREADS_OWNED, type Described, type Known, answerCall, describe, knownIn, knownOf, localOf, threadOfEvent } from "./remote.ts";
import { type ConnectClaim, ConnectDirectory, claimIn, claimOfEntry, compareClaims, nextClaimEpoch, sameClaim, sealed, shownClaim } from "./directory.ts";

type Json = any;

/// What a connect's secret is known by across the workspace without being said: its platform's token (Slack's bot
/// token, a Comma line's token, a group connect's key) or its app (Feishu's), hashed. Null: one that has none yet.
export function fingerprint(kind: string, own: Json): string | null {
  const secret = kind === "feishu" ? own?.appId : kind === "comma" ? own?.token : kind === "group" ? own?.key : kind === "weixin" ? own?.token : kind === "telegram" ? own?.botId : own?.botToken;
  return typeof secret === "string" && secret !== "" ? createHash("sha256").update(`${kind}\n${secret}`).digest("hex") : null;
}

export type WorkspaceConnectsDeps = {
  data: string;
  hub: () => Hub;
  store: StoreT;
  /// `updateDurable`: an edit in memory and told only once on disk (ops/config.ts), what a takeover writes by.
  config: { raw(): Json; updateSoon(f: (raw: Json) => void): Promise<unknown>; updateDurable?(f: (raw: Json) => void): Promise<unknown>; listen?(f: () => void): () => void };
  /// This station's id, and its home workspace.
  here: () => string;
  home: () => string | null;
  /// The stations of one of this station's workspaces (the cloud's roster: `{id, name}`); none of any other.
  stations: (ws: string) => Json[];
  bus: { ask(station: string, request: Json): Promise<Json>; on(method: string, inbox: Inbox): void; heard?(f: (peer: string) => void): void };
  /// Told each time the rosters may have changed (a station come, its addresses known): `stations` read again then.
  rosters?: (f: () => void) => () => void;
  /// Each platform's names book.
  names: (kind: ConnectKind) => NameBook | null;
  connectorHub?: (workspace: string) => HubClient | null;
  reconcileConnect?: (kind: string, id: string) => Promise<void>;
  /// This station's own `describe` payload (load, mode, sessions) without sending a peer RPC to itself.
  selfLoad?: () => Promise<Json>;
  /// Effect Clock sleep for bounding `describe` RPC waits (no raw setTimeout).
  sleep?: (ms: number) => Promise<void>;
  /// Timeout per `describe` RPC when balancing across a multi-station allowlist (default 1500 ms).
  describeTimeoutMs?: number;
  /// Settles once this station has connected its own connects as it starts (agents.ts `connectsReady`): a call that
  /// comes before then for one of them waits for it rather than being told the connect does not run here.
  connectsReady?: () => Promise<void>;
  /// How long such a call waits at most (default 15 s).
  connectsReadyTimeoutMs?: number;
  /// How long `connect.event` waits for a `message` event's `hub.receive` (which may download large thread
  /// history/attachments) before acknowledging acceptance early so the caller never hits peer `ANSWER_MS` (default 5 s).
  acceptWaitMs?: number;
  /// The Effect clock that bounds that wait (the timer ends once the connects are ready); without it, `sleep` does.
  clock?: Clock.Clock;
  /// How long a start waits at most for the workspace's other stations' directories before it connects its connects
  /// (`fence`, default 2.5 s), and how long a takeover or a takeover's threads wait for one station (default 2 s).
  fenceMs?: number;
  probeMs?: number;
  /// How many claims a `connect.directory` page and threads a `connect.threadsOwned` page carry (default 500).
  pageSize?: number;
  /// Where a Feishu connect's chats' words go here (feishu/threads.ts): handed on with it as it moves (`move`), taken in
  /// before it runs here (`take`), let go once another station took it (`handedOff`). None: nothing handed on.
  /// `pause`: the connect stopped, what it was taking or reading kept (feishu/surface.ts `stop`), before its part is
  /// read, so nothing is written to it after (as Pion's host moves one only once `drained`); `resume`: connected again
  /// as config.json says, where it stays here.
  feishuThreads?: {
    snapshot(connect: string): FeishuThreadsSnapshot | null;
    import(connect: string, snap: unknown): Promise<void>;
    drop(connect: string): Promise<void>;
    pause?(connect: string): Promise<void>;
    resume?(connect: string): Promise<void>;
  };
};

/// The term a connect's entry runs in: one more each time it moves to another station (none before its first move: 1),
/// so the entry a station takes is always newer than the one it left.
export function nextEpoch(epoch: unknown): number {
  return isEpoch(epoch) ? epoch + 1 : 1;
}
const isEpoch = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;

const DESCRIBE_TIMEOUT_MS = 1_500;
const CONNECTS_READY_TIMEOUT_MS = 15_000;
const ACCEPT_WAIT_MS = 5_000;
const FENCE_MS = 2_500;
const PROBE_MS = 2_000;
/// A station a directory exchange failed with (its address not known yet, its transport busy, as both start) is asked
/// again after this, twice as long each time up to RETRY_MOST_MS (share/memory.ts): never at each request.
const RETRY_MS = 1_000;
const RETRY_MOST_MS = 5 * 60_000;
/// How many claims or threads one `connect.directory` or `connect.threadsOwned` page carries (one answer is one line of
/// the mesh); and the most pages a station asks of one other in a round.
const PAGE_SIZE = 500;
const PAGES_MOST = 1_000;
/// A cursor past every one: a station whose pages all came is asked for none more.
const PAST_ALL = "\uffff";
const AMBIGUOUS_RELAY = "peer request timed out; execution may have happened";

/// Whether a failed `connect.event` forward may already have reached and begun executing on the target station.
/// Relies on `peer.ts`'s `mayHaveRun` (set only after bytes were written onto the peer stream) so pre-write dial/open
/// failures and bare callee read timeouts still fail over cleanly, while post-write timeouts/drops and relayed
/// ambiguous failures pin the thread instead of spawning duplicate sessions across stations.
export function mayHaveTaken(error: unknown): boolean {
  if (error instanceof NoLink) return false;
  if (error instanceof Declined) return error.message.startsWith(AMBIGUOUS_RELAY);
  return mayHaveRun(error);
}

function connectorRows(rows: unknown[]) {
  return rows.map((value) => {
    const row = value as { connectId?: string; fingerprint?: string; enabled?: boolean; leaseHeld?: boolean; state?: string } | null;
    const enabled = typeof row?.enabled === "boolean" ? row.enabled : typeof row?.state === "string" ? row.state !== "disabled" : undefined;
    return { connectId: row?.connectId, fingerprint: row?.fingerprint, enabled, leaseHeld: row?.leaseHeld };
  });
}

export class WorkspaceConnects {
  readonly remote: RemoteConnects;
  /// The workspace's connect directory as this station has it (connects/directory.ts).
  readonly directory: ConnectDirectory;
  /// Each station's version of this one's directory it was last told whole (`#exchange`): heard from again after a
  /// change, it is told again.
  readonly #told = new Map<string, number>();
  /// Each station's exchange under way: one asked again meanwhile waits for it (whether it went whole).
  readonly #exchanging = new Map<string, Promise<boolean>>();
  /// The version of this station's directory each station was last heard and asked at (`heard`).
  readonly #tried = new Map<string, number>();
  /// Each station whose exchange failed: asked again by the clock with a backoff (`#again`), dropped once told whole.
  readonly #retries = new Map<string, { wait: number; due: boolean; cancel: () => void }>();
  /// The station's clock for those retries; none given (tests of before): none tried again.
  readonly #time: Fibers | null;
  /// The ids of config.json's connects as the directory was last brought in line with it (null: not yet): one not there
  /// then is one added since (`#refresh`).
  #localIds: Set<string> | null = null;
  #dirTurn: Promise<void> = Promise.resolve();
  /// Takes under way (`take`), by id: `connect.holds` of one waits for it.
  readonly #taking = new Map<string, Promise<unknown>>();
  private readonly d: WorkspaceConnectsDeps;
  /// The files a chat of another station posts, until they are posted.
  private readonly uploads: string;
  readonly #uploadsCleared: Promise<void>;
  readonly #files = new Set<Promise<unknown>>();

  #file<T>(work: Promise<T>): Promise<T> {
    this.#files.add(work);
    void work.then(() => this.#files.delete(work), () => this.#files.delete(work));
    return work;
  }

  writing(): boolean { return this.#files.size > 0 || this.remote.writing() || this.directory.writing(); }

  async filesWritten(): Promise<void> {
    await this.#uploadsCleared;
    await this.remote.written();
    await this.directory.written();
    while (this.#files.size > 0) await Promise.allSettled([...this.#files]);
  }
  /// One event at a time per thread: a conversation's first message is handed on before its next is looked at.
  private readonly gates = new Map<string, Promise<void>>();
  /// In-flight fresh conversation dispatches per (connect, station), so simultaneous arrivals spread immediately.
  private readonly inflight = new Map<string, number>();
  /// Per-connect round-robin cursor across its allowlist, breaking idle ties deterministically.
  private readonly rrCursor = new Map<string, number>();
  /// What a platform says of a workspace whose chats this station hands to another (hub `quiet`), acknowledged and kept
  /// in order, on disk, until it goes there (`moveAll`); one at a time, the kept ones before any after them.
  private readonly heldFile: string;
  private heldTurn: Promise<void> = Promise.resolve();
  /// The workspaces whose kept events went to the station their chats went to, and where the next go at once.
  private readonly heldTo = new Map<string, string>();

  constructor(d: WorkspaceConnectsDeps) {
    this.d = d;
    this.#time = d.clock !== undefined ? new Fibers("connects", d.clock) : null;
    this.uploads = join(d.data, "run", "connect-uploads");
    this.heldFile = join(d.data, "replica", "held-events.jsonl");
    // What a process before left of the files remote chats posted, taken away off the thread; the first upload waits for it.
    this.#uploadsCleared = this.#file(rm(this.uploads, { recursive: true, force: true })).catch(() => {});
    try {
      const kept = JSON.parse(readFileSync(join(d.data, "replica", "awaiting.json"), "utf8")) as Record<string, string[]>; // sync: read once, before the station serves
      for (const [id, keys] of Object.entries(kept)) if (Array.isArray(keys) && keys.length > 0) this.awaiting.set(id, new Set(keys));
    } catch {}
    this.remote = new RemoteConnects(d.data, d.here, (station, request) => d.bus.ask(station, request), d.names, (id, known, remote, names) => {
      if (remote.station !== HUB_PEER) return undefined;
      return new HubConnectSurface(id, known, remote.described, () => {
        const client = d.connectorHub?.(remote.described.workspace);
        if (client == null) throw new Error("This workspace's Hub connector is offline");
        return client;
      }, names);
    });
    this.directory = new ConnectDirectory(d.data);
    // (the moves under way as this station stopped: settled as it starts and as the station each went to is heard from)
    try {
      for (const name of readdirSync(this.movingDir())) { // sync: read once, before the station serves
        try {
          const m = JSON.parse(readFileSync(join(this.movingDir(), name), "utf8")) as Moving; // sync: read once, before the station serves
          if (typeof m?.id !== "string" || typeof m.to !== "string") continue;
          if (typeof m.transferId !== "string" || m.transferId === "") delete m.transferId;
          if (!isEpoch(m.epoch)) delete m.epoch;
          this.moving.set(m.id, m);
        } catch {}
      }
    } catch {}
    // Whether this station holds the connect, of that workspace and, where asked by it, by the same secret; `verified`:
    // by the very hand-over the asker made (`transferId`, kept as `movedIn` by `take`), never one of its id taken another
    // way (host_upkeep connects_move.pion `connect_holds`).
    d.bus.on(HOLDS, async (peer, request, workspace) => {
      const known = knownIn(request?.connect);
      if (known === null || typeof workspace !== "string" || !this.inWorkspace(workspace, peer)) throw new Error("no such connect");
      // (a take of it under way here is answered once its entry is written or refused: never "not held" before)
      await this.#taking.get(localOf(known, d.here()));
      const entry = this.entryOf(localOf(known, d.here()));
      const print = typeof request?.fingerprint === "string" ? request.fingerprint : "";
      const holds = entry !== undefined && this.workspaceOf(entry) === workspace && (print === "" || fingerprint(kindOf(entry), entry?.[kindOf(entry)]) === print);
      const transfer = typeof request?.transferId === "string" ? request.transferId : "";
      const verified = holds && transfer !== "" && entry?.movedIn === transfer;
      // (`feishuThreads`: it took the connect's Feishu part by this very hand-over, as written with it then
      // (`movedInFeishuThreads`); one taken by a station of before, though started again on this one since, did not)
      return { holds, verified, ...(verified && entry?.movedInFeishuThreads === true ? { feishuThreads: true } : {}) };
    });
    // (a request heard: nothing asked of anyone unless a move of this station's is under way with that one)
    d.bus.heard?.((peer) => {
      if (this.moving.size > 0) void this.settleMoving(peer);
      // (one not told this station's directory as it stands now: the two exchanged, what either missed meanwhile merged)
      // (once a version: one that failed (a let-go here that cannot be done yet) is asked again as the directory
      // changes or a move is settled, never at each request, which would have the two ask each other on and on)
      const v = this.directory.version;
      // (and only once this station's own directory was brought in line with config.json, as it starts: `fence`)
      if (this.#localIds !== null && this.#told.get(peer) !== v && this.#tried.get(peer) !== v && !this.#exchanging.has(peer) && this.#fullAnywhere(peer)) {
        this.#tried.set(peer, v);
        void this.#exchange(peer).catch(() => false);
      }
    });
    // (a station come into a roster or its addresses known after this one fenced: asked once it can be, not only when
    // it is heard from, which two that both started at once may never be)
    d.rosters?.(() => this.#rostersChanged());
    // Claims another station made or took (connects/directory.ts): merged, and one that takes a connect of this
    // station's from it yielded to.
    // (a full station of the workspace alone: a task-only one or a rig, someone's own machine, claims no connect and
    // is told none; one pushes only claims it holds itself, whatever else it learnt goes by `connect.directory`)
    d.bus.on(CLAIM, async (peer, request, workspace) => {
      if (typeof workspace !== "string" || !this.#full(workspace, peer)) throw new Error("not a full station of this workspace");
      await this.#mergeFrom(workspace, request?.claims, peer);
      return { ok: true };
    });
    // A page of the directory each way (`after`: the asker's cursor in this station's; none: from the start).
    d.bus.on(DIRECTORY, async (peer, request, workspace) => {
      if (typeof workspace !== "string" || !this.#full(workspace, peer)) throw new Error("not a full station of this workspace");
      await this.#mergeFrom(workspace, request?.claims);
      return this.#page(workspace, typeof request?.after === "string" ? request.after : "");
    });
    // The threads of a connect of that workspace whose chats of that workspace run here, a page at a time, for the
    // station that took it over (`takeover`): routed there. One of another workspace's: none.
    d.bus.on(THREADS_OWNED, async (peer, request, workspace) => {
      const known = knownIn(request?.connect);
      if (known === null || typeof workspace !== "string" || !this.#full(workspace, peer)) throw new Error("no such connect");
      const local = localOf(known, d.here());
      if (!this.#connectOf(workspace, local, known)) return { threads: [], nextCursor: null };
      const after = typeof request?.after === "string" ? request.after.split("\0") : [];
      const size = this.#pageSize();
      const rows = this.d.store.connectThreadsIn(local, workspace, workspace === d.home(), after[0] ?? "", after[1] ?? "", size + 1);
      const threads = rows.slice(0, size);
      const last = threads[threads.length - 1];
      return { threads, nextCursor: rows.length > size && last !== undefined ? `${last.channel}\0${last.threadTs}` : null };
    });
    // (an add, an edit or a delete through any page or part: the directory brought in line, told the others)
    d.config.listen?.(() => void this.refreshDirectory().catch((e) => log.warn("connects", "the connect directory not brought in line with config.json", { error: (e as Error).message })));
    void this.settleMoving();
    d.bus.on(EVENT, (peer, request, workspace) => this.taken(peer, request, workspace));
    d.bus.on(MOVED, async (peer, request, workspace) => {
      const known = knownIn(request?.connect);
      if (known === null || typeof request?.station !== "string" || request.station === "") throw new Error("no such connect");
      if (request.station === HUB_PEER) {
        if (typeof workspace !== "string" || !this.inWorkspace(workspace, peer) || !isHubConnectId(request.hubConnectId)) {
          throw new Error("no such connect");
        }
        this.remote.moved(localOf(known, d.here()), HUB_PEER, request.hubConnectId as string, workspace);
      } else {
        this.remote.moved(localOf(known, d.here()), request.station, undefined, workspace);
      }
      return { ok: true };
    });
    // Whether this station connected its own connects as it started (or will not): after that a call waits no more.
    let readyDone = false;
    const ready = d.connectsReady?.().then(() => void (readyDone = true), () => void (readyDone = true));
    const readyOrTimeout = (ms: number): Promise<unknown> =>
      d.clock !== undefined
        ? Effect.runPromise(Effect.promise(() => ready!).pipe(Effect.timeoutOption(Duration.millis(ms)), Effect.provideService(Clock.Clock, d.clock)))
        : Promise.race([ready!, (d.sleep ?? ((t: number) => Effect.runPromise(Effect.sleep(Duration.millis(t)))))(ms)]);
    const answer = answerCall(async (known: Known, workspace: string | undefined) => {
      const id = localOf(known, d.here());
      const entry = this.entryOf(id);
      if (entry === undefined || this.workspaceOf(entry) !== workspace) return undefined;
      const live = this.own(id);
      if (live !== undefined) return live;
      // A station of the workspace that started as this one did can ask before this one connected its own connects
      // (agents.ts `start`, `along` `taken`): such a call waits for them, bounded, rather than failing the chat there.
      if (readyDone || entry.enabled === false || ready === undefined) return undefined;
      await readyOrTimeout(d.connectsReadyTimeoutMs ?? CONNECTS_READY_TIMEOUT_MS);
      const after = this.entryOf(id);
      return after !== undefined && this.workspaceOf(after) === workspace ? this.own(id) : undefined;
    }, this.uploads, this.#uploadsCleared);
    d.bus.on(CALL, async (peer, request, workspace) => {
      const answered = await answer(peer, request, workspace);
      // A conversation another station's chat began here (chat_post to a Feishu chat): what is said in its thread goes
      // to that station from now on, as a thread whose first message came here and was handed there does.
      if (request?.op === "begin" && peer !== "self" && peer !== d.here()) {
        const known = knownIn(request?.connect);
        const id = known === null ? "" : localOf(known, d.here());
        const entry = this.entryOf(id);
        const thread = answered?.result?.thread;
        if (entry !== undefined && ROUTED.includes(kindOf(entry) as never) && entry.mode !== "single-session" &&
          typeof thread?.channel === "string" && thread.channel !== "" && typeof thread?.threadTs === "string" && thread.threadTs !== "") {
          this.routeHere(id, thread.channel, thread.threadTs, peer);
        }
      }
      // A write another station's chat made here with slack_api in a thread it names, or a new message it posted: that
      // chat took part in its thread (conversations.ts `slackApi`), so what is said there goes to that station too, unless
      // the thread is a chat's here or another station's already.
      if (request?.op === "api" && peer !== "self" && peer !== d.here()) {
        const known = knownIn(request?.connect);
        const id = known === null ? "" : localOf(known, d.here());
        const entry = this.entryOf(id);
        const [method, params] = Array.isArray(request?.args) ? request.args : [];
        const posted = answered?.result?.answer;
        const text = (v: unknown) => (typeof v === "string" && v !== "" ? v : null);
        const named = text(params?.thread_ts);
        const fresh = method === "chat.postMessage" ? text(posted?.ts) : null;
        // (a new message's channel as Slack says it: a person's id given opens their direct message)
        const channel = (fresh !== null ? text(posted?.channel) : null) ?? text(params?.channel) ?? text(params?.channel_id);
        const threadTs = named ?? fresh;
        if (entry !== undefined && kindOf(entry) === "slack" && entry.mode !== "single-session" && typeof method === "string" && isSlackWrite(method) &&
          channel !== null && threadTs !== null && this.d.store.connectThreadStation(id, channel, threadTs) === null) {
          const here = this.d.store.threadAt(this.d.hub().surface(id), channel, threadTs);
          if (here === null || this.d.store.threadSessions(here.id).every((m) => m.connect !== id)) this.routeHere(id, channel, threadTs, peer);
        }
      }
      return answered;
    });
    // Whether one of this station's connects of that workspace has that secret.
    d.bus.on(LIST, async (peer, request, workspace) => {
      const print = typeof request?.fingerprint === "string" ? request.fingerprint : "";
      return { has: this.entries().some((c) => this.workspaceOf(c) === workspace && (peer !== HUB_PEER || c.enabled !== false)
        && fingerprint(kindOf(c), c?.[kindOf(c)]) === print) };
    });
    d.bus.on(TAKE, (peer, request, workspace) => this.take(peer, request, workspace));
    // (the bots of another station's connects, told as they change: its notices are no person's message here)
    d.bus.on(BOTS, async (peer, request, workspace) => {
      if (typeof workspace !== "string" || !this.inWorkspace(workspace, peer)) throw new Error("not a station of this workspace");
      const bots = Array.isArray(request?.bots) ? request.bots.filter((b: unknown): b is string => typeof b === "string" && b !== "").slice(0, 200) : [];
      d.hub().toldBots.set(peer, new Set(bots));
      return { ok: true };
    });
    // (one thread's chat runs on another station from now on, or here again: replica/handover.ts)
    d.bus.on(ROUTE, async (peer, request, workspace) => {
      const known = knownIn(request?.connect);
      const id = known === null ? "" : localOf(known, d.here());
      const entry = this.entryOf(id);
      if (known === null || entry === undefined || typeof workspace !== "string" || this.workspaceOf(entry) !== workspace || !this.inWorkspace(workspace, peer)) throw new Error("no such connect");
      if (typeof request?.channel !== "string" || typeof request?.threadTs !== "string") throw new Error("no such thread");
      this.routeHere(id, request.channel, request.threadTs, typeof request.station === "string" ? request.station : null);
      return { ok: true };
    });
  }

  /// A thread of a connect of this station's: its chat runs on `station` from now on (null, or this one: here).
  private routeHere(id: string, channel: string, threadTs: string, station: string | null): void {
    if (station === null || station === this.d.here()) this.d.store.dropConnectThreadStation(id, channel, threadTs);
    else this.d.store.setConnectThreadStation(id, channel, threadTs, station);
  }

  /// A thread of connect `id` (as this station names it): its chat runs on `station` from now on, said where the connect
  /// runs (here, or asked of the station it runs on, `connect.route`). Not a routed kind: refused.
  async route(id: string, channel: string, threadTs: string, station: string): Promise<void> {
    const entry = this.entryOf(id);
    const remote = this.remote.surface(id);
    if (remote instanceof HubConnectSurface && (entry === undefined || entry.hubTransfer != null)) return remote.moveRoute(channel, threadTs, station);
    if (entry !== undefined) {
      if (!ROUTED.includes(kindOf(entry) as never) || entry.mode === "single-session") throw new Error("that connect's chats run only where it runs");
      return this.routeHere(id, channel, threadTs, station);
    }
    if (remote === undefined) throw new Error(`connect ${id} is not known here`);
    await this.d.bus.ask(remote.station, { method: ROUTE, workspace: remote.described.workspace, connect: knownOf(id, this.d.here()), channel, threadTs, station });
  }

  /// Connect `id` as this station knows it: where it runs and what it says of itself (null: not known here), so that a
  /// station a chat of it is handed to posts through it before it heard any of its events (`learnOf`).
  describedFor(id: string): { station: string; described: Described; hubConnectId?: string } | null {
    const remote = this.remote.surface(id);
    if (remote instanceof HubConnectSurface) return { station: HUB_PEER, described: remote.described, hubConnectId: remote.known.id };
    const own = this.described(id);
    if (own !== null) return { station: this.d.here(), described: own };
    return remote === undefined ? null : { station: remote.station, described: remote.described };
  }

  /// What another station said of a connect a chat handed here goes through (`describedFor`): learnt, unless it is one
  /// of this station's own.
  learnOf(known: Known, station: string, described: Described): void {
    const id = localOf(known, this.d.here());
    if (this.entryOf(id) !== undefined) return;
    this.remote.learn(id, station, described);
  }

  async learnHubOf(known: Known, ws: string, described: Described, connectId: string): Promise<string> {
    if (described?.workspace !== ws || !ROUTED.includes(described.kind) || !/^[a-zA-Z0-9_-]{1,128}$/.test(connectId) || this.d.connectorHub?.(ws) == null) {
      throw new Error("The destination needs an online Hub that supports this workspace's connector");
    }
    const id = this.remote.hubAlias(ws, connectId) ?? localOf(known, this.d.here());
    if (this.entryOf(id) !== undefined) throw new Error("A local connector already uses the incoming connector's ID");
    await this.remote.learnHub(id, ws, described, connectId);
    return id;
  }

  private entries(): Json[] {
    const raw = this.d.config.raw();
    return Array.isArray(raw?.connects) ? raw.connects : [];
  }
  private entryOf(id: string): Json | undefined {
    return this.entries().find((c) => c?.id === id);
  }
  /// The workspace a connect's chats are of (config.json's `workspace`; absent: the home one).
  private workspaceOf(entry: Json): string | null {
    return typeof entry?.workspace === "string" && entry.workspace !== "" ? entry.workspace : this.d.home();
  }
  private inWorkspace(ws: string, station: string): boolean {
    return this.d.stations(ws).some((p) => p?.id === station);
  }
  /// Station `station` is not in `ws`'s roster any more (removed): never while the roster is not known yet.
  private gone(ws: string, station: string): boolean {
    const roster = this.d.stations(ws);
    return roster.length > 0 && !roster.some((p) => p?.id === station);
  }
  /// Threads (`connect\0channel\0threadTs`) told their chat's station is away, until an event gets there again.
  private readonly awayTold = new Set<string>();
  private isTasksOnly(ws: string, station: string): boolean {
    const p = this.d.stations(ws).find((x) => x?.id === station);
    return p?.mode === "tasks" || (p?.rig !== undefined && p?.rig !== null);
  }
  private nameOf(ws: string, station: string): string {
    return String(this.d.stations(ws).find((p) => p?.id === station)?.name ?? station);
  }
  private inflightCount(connectId: string, stationId: string): number {
    return this.inflight.get(`${connectId}\0${stationId}`) ?? 0;
  }
  private addInflight(connectId: string, stationId: string, delta: number): void {
    const key = `${connectId}\0${stationId}`;
    const next = (this.inflight.get(key) ?? 0) + delta;
    if (next <= 0) this.inflight.delete(key);
    else this.inflight.set(key, next);
  }
  /// Bare station id from either a bare id ("st2") or a `<workspace>/<station_id>` address ("ws1/st2").
  private bareStationId(s: string): string {
    const t = s.trim();
    const slash = t.lastIndexOf("/");
    return slash >= 0 ? t.slice(slash + 1).trim() : t;
  }
  /// The manual allowlist for a connect's new conversations: explicit `stations` (deduped) > `station` > `[here]`.
  private allowlistOf(entry: Json): string[] {
    if (Array.isArray(entry?.stations)) {
      const out = [...new Set<string>(entry.stations.filter((x: unknown): x is string => typeof x === "string").map((x: string) => this.bareStationId(x)).filter((x: string) => x !== ""))];
      if (out.length > 0) return out;
    }
    if (typeof entry?.station === "string") {
      const s = this.bareStationId(entry.station);
      if (s !== "") return [s];
    }
    return [this.d.here()];
  }
  private async boundedDescribe(work: Promise<Json>): Promise<{ ok: Json } | null> {
    const ms = this.d.describeTimeoutMs ?? DESCRIBE_TIMEOUT_MS;
    const sleep = this.d.sleep ?? ((t: number) => Effect.runPromise(Effect.sleep(Duration.millis(t))));
    let out: { ok: Json } | null = null;
    const settled = work.then(
      (ok) => void (out = { ok }),
      () => void (out = null),
    );
    await Promise.race([settled, sleep(ms)]);
    return out;
  }
  private async queryStationLoad(ws: string, station: string): Promise<Json | null> {
    if (station === this.d.here()) {
      if (this.d.selfLoad === undefined) {
        return { sessions: true, load: { running: { turns: 0 }, memory: { totalBytes: null, availableBytes: null } } };
      }
      const got = await this.boundedDescribe(Promise.resolve().then(() => this.d.selfLoad!()));
      return got?.ok ?? null;
    }
    const got = await this.boundedDescribe(this.d.bus.ask(station, { method: "describe", workspace: ws }));
    return got?.ok ?? null;
  }
  /// A connect running here, its surface: config.json's, not one of another station's.
  private own(id: string) {
    const chat = this.d.hub().chatOf(id);
    return chat instanceof RemoteSurface ? undefined : chat;
  }
  private described(id: string): Described | null {
    const connect = this.d.hub().config().connects.find((c) => c.id === id);
    const chat = this.own(id);
    const ws = this.workspaceOf(this.entryOf(id));
    return connect === undefined || chat === undefined || ws === null ? null : describe(connect, ws, chat);
  }

  // ── on the station a chat runs on ────────────────────────────────────────────────────────────────────────────

  private async waitBounded(work: Promise<void>, ms: number): Promise<boolean> {
    let finished = false;
    let failed: { error: unknown } | null = null;
    const settled = work.then(
      () => { finished = true; },
      (error) => { finished = true; failed = { error }; },
    );
    if (this.d.clock !== undefined || this.d.sleep === undefined) {
      const eff = Effect.promise(() => settled).pipe(Effect.timeoutOption(Duration.millis(ms)));
      await Effect.runPromise(this.d.clock !== undefined ? eff.pipe(Effect.provideService(Clock.Clock, this.d.clock)) : eff);
    } else {
      await Promise.race([settled, this.d.sleep(ms)]);
    }
    const err = failed as { error: unknown } | null;
    if (err !== null) throw err.error;
    return finished;
  }

  /// An event of a connect of another station's for a chat here; or one kept on a station retired for one of its
  /// connects that moved here since (`kept`), taken as this station's connect's own (`moveAll`).
  private async taken(peer: string, request: Json, workspace: string | undefined): Promise<Json> {
    if (peer === HUB_PEER && workspace !== undefined) return this.takenFromHub(request, workspace);
    if (request?.hubRelay === true && typeof workspace === "string" && this.inWorkspace(workspace, peer)) {
      const connect = typeof request.connect === "string" ? /^([a-zA-Z0-9_-]{1,128})@hub$/.exec(request.connect)?.[1] : undefined;
      const id = connect === undefined ? null : this.remote.hubAlias(workspace, connect);
      const event: ChatEvent = request.event;
      if (id === null || event == null) throw new Error("Hub connector handover not found");
      const thread = threadOfEvent(event);
      if (this.d.hub().movedTo(id, thread.channel, thread.threadTs) !== null) throw new Error("This station has handed the Hub connector chat on");
      await this.d.hub().receive(id, event);
      return { ok: true };
    }
    const known = knownIn(request?.connect);
    if (request?.kept === true) {
      const id = known === null ? "" : localOf(known, this.d.here());
      const entry = this.entryOf(id);
      if (known === null || typeof workspace !== "string" || entry === undefined || this.workspaceOf(entry) !== workspace || !this.inWorkspace(workspace, peer)) throw new Error("no such connect");
      await this.receive(id, request.event as ChatEvent);
      return { ok: true };
    }
    const d: Described | undefined = request?.described;
    if (known === null || typeof d?.kind !== "string" || typeof workspace !== "string" || d.workspace !== workspace || !this.inWorkspace(workspace, peer)) throw new Error("no such connect");
    const id = localOf(known, this.d.here());
    if (this.entryOf(id) !== undefined) throw new Error("that connect runs on this station");
    const event = request.event as ChatEvent;
    // Refuse message events before learning or accepting while handing this workspace's chats to another station, so
    // the sender receives an explicit Refused error and can cleanly fail over (edits/stops continue as hub.ts does).
    if (event.type === "message" && this.d.hub().quietIn(workspace)) throw new Retiring();
    this.remote.learn(id, peer, d);
    // (its chat was handed from here to another station, and the connect's station not told yet, or the event already
    // on its way: it goes on there, as the connect's station would send it)
    const thread = threadOfEvent(event);
    const moved = this.d.hub().movedTo(id, thread.channel, thread.threadTs);
    if (moved !== null && moved !== this.d.here()) {
      try {
        await this.askEvent(moved, { method: EVENT, workspace, connect: known, described: d, event }, event.type !== "loginCode");
      } catch (e) {
        // Preserve post-write ambiguity across the relay hop so the connect's station pins instead of failing over.
        if (mayHaveTaken(e)) throw new Error(`${AMBIGUOUS_RELAY} — query the same task key`);
        throw e;
      }
      return { ok: true };
    }
    if (event.type !== "message") {
      await this.d.hub().receive(id, event);
      return { ok: true };
    }
    const noteNames = () => {
      // Its people and channel named here as there (the pages read them from this station's names book).
      const chat = this.remote.surface(id);
      chat?.knownPerson(event.message.user);
      chat?.knownChannel(event.message.channel);
    };
    // `hub.receive` on a `message` event may fetch thread history and download tens of MB of attachments over the mesh,
    // exceeding peer RPC `ANSWER_MS` (30 s). Wait up to `acceptWaitMs` so fast completions and refusals return directly;
    // if still downloading, acknowledge acceptance early and let `hub.inThread` finish serially in the background.
    const work = this.d.hub().receive(id, event);
    const waitMs = this.d.acceptWaitMs ?? ACCEPT_WAIT_MS;
    const done = await this.waitBounded(work, waitMs);
    if (done) {
      noteNames();
    } else {
      log.info("connects", "remote message still downloading thread context/files; acknowledging acceptance early", { connect: id, channel: thread.channel, threadTs: thread.threadTs, waitMs });
      void work.then(noteNames, (error) => {
        log.warn("connects", "a remote message failed after acceptance", { connect: id, channel: thread.channel, threadTs: thread.threadTs, error: (error as Error).message });
        const chat = this.remote.surface(id);
        const notice = markNotice(`⚠️ ${tr(stationLang(), "station.slack.sessionFailed", { error: (error as Error).message })}`);
        void chat?.post({ channel: thread.channel, threadTs: thread.threadTs }, notice, []).catch(() => {});
      });
    }
    return { ok: true };
  }

  private async takenFromHub(request: Json, workspace: string): Promise<Json> {
    const described: Described | undefined = request?.described;
    const connect = typeof request?.connect === "string" ? /^([a-zA-Z0-9_-]{1,128})@hub$/.exec(request.connect)?.[1] : undefined;
    const event = request?.event;
    if (connect === undefined || described?.workspace !== workspace || !ROUTED.includes(described.kind)
      || !Array.isArray(described.has) || !Array.isArray(described.mention) || typeof described.bind?.runtime !== "string") {
      throw new Declined("Invalid Hub connector binding for this workspace");
    }
    const message = event?.type === "message" || event?.type === "ownNotice";
    const item = message ? event.message : event;
    if (!["message", "ownNotice", "changed", "stop", "loginCode"].includes(event?.type)
      || typeof item?.channel !== "string" || !item.channel || typeof item.threadTs !== "string" || !item.threadTs
      || typeof item.ts !== "string" || !item.ts
      || ((message || event.type === "changed") && typeof item.text !== "string")
      || (message && (typeof item.user !== "string" || !item.user))
      || (event.type === "loginCode" && (typeof item.user !== "string" || typeof item.code !== "string"))) {
      throw new Declined("Invalid Hub connector event");
    }
    const sleep = this.d.sleep ?? ((ms: number) => Effect.runPromise(Effect.sleep(Duration.millis(ms))));
    for (const backoff of [100, 250, 0]) {
      try {
        await this.deliverFromHub(workspace, connect, described, event);
        return { ok: true };
      } catch (error) {
        const { code, errcode } = (error ?? {}) as NodeJS.ErrnoException & { errcode?: number };
        const busy = typeof errcode === "number" && ((errcode & 255) === 5 || (errcode & 255) === 6);
        const retryable = error instanceof Retiring || error instanceof NoLink || error instanceof PeerGone
          || busy || code === "EBUSY" || code === "EAGAIN";
        if (!backoff || event.type === "loginCode" || !retryable) throw error;
        await sleep(backoff);
        if (this.d.connectorHub?.(workspace) === null) throw new Declined("Hub connector access ended");
      }
    }
  }

  private async deliverFromHub(workspace: string, connect: string, described: Described, event: ChatEvent): Promise<void> {
    if (event.type === "message" && this.d.hub().quietIn(workspace)) throw new Retiring();
    const imported = this.entries().find((c) => c?.hubImported === connect && this.workspaceOf(c) === workspace && c?.enabled !== false);
    if (imported !== undefined) {
      await this.d.hub().receive(imported.id, event);
      return;
    }
    const thread = threadOfEvent(event);
    const home = workspace === this.d.home();
    const alias = await this.remote.resolveHubAlias(
      workspace,
      connect,
      described,
      hubConnectIdFor,
      (localId) => this.entryOf(localId) !== undefined,
      (localId) => this.d.store.hasConnectThread?.(localId, workspace, home, thread.channel, thread.threadTs) === true,
    );
    const id = alias ?? `${connect}@hub.${workspace}`;
    await this.remote.learnHub(id, workspace, described, connect);
    const moved = this.d.hub().movedTo(id, thread.channel, thread.threadTs);
    if (moved !== null && moved !== this.d.here()) {
      await this.d.bus.ask(moved, { method: EVENT, workspace, hubRelay: true, connect: `${connect}@hub`, event });
    } else {
      await this.d.hub().receive(id, event);
    }
  }

  /// Notifies peer stations in `workspace` that connector `localId` moved to `station` (including `"hub"` with
  /// `hubConnectId`), so remote stations hosting its historical threads update `remote-connects.json` to reuse
  /// their existing local connect ID rather than spawning duplicate `@hub.<ws>` sessions.
  #tellHubMove(workspace: string, localId: string, station: string, hubConnectId?: string, extraPeers?: Iterable<string>): void {
    const here = this.d.here();
    const known = knownOf(localId, here);
    const peers = new Set<string>();
    for (const p of this.d.stations(workspace)) {
      if (typeof p?.id === "string" && p.id !== "" && p.id !== here) peers.add(p.id);
    }
    if (extraPeers !== undefined) {
      for (const raw of extraPeers) {
        const bare = bareStationId(raw);
        if (bare !== "" && bare !== here) peers.add(bare);
      }
    }
    const payload = {
      method: MOVED,
      workspace,
      connect: known,
      station,
      ...(hubConnectId !== undefined ? { hubConnectId } : {}),
    };
    for (const peer of peers) {
      void this.d.bus.ask(peer, payload).catch(() => {});
    }
  }

  async hubMigration(workspace: string, id: string, stage: "prepare" | "finish" | "abort" | "import", body: Json): Promise<Json> {
    const candidate = this.entryOf(id);
    const connectId = stage === "import"
      ? id
      : (isHubConnectId(candidate?.hubImported) ? (candidate.hubImported as string) : null)
        ?? this.remote.hubConnectId(id, workspace)
        ?? hubConnectIdFor(id);
    if (!isHubConnectId(connectId)) throw new Refused(400, "Invalid Hub connector ID");
    const hub = this.d.connectorHub?.(workspace);
    if ((hub == null && stage !== "import") || this.d.reconcileConnect === undefined) throw new Refused(503, "Connect this workspace's Station to its Hub and retry");
    let answer: Json;
    await this.inTurn(`hub\0${workspace}\0${id}`, async () => {
      const rows = hub == null ? [] : connectorRows((await hub.connector({ type: "connect.list", workspace })).connects);
      const record = rows.find((row) => row?.connectId === connectId);
      const standardList = rows.every((row) => typeof row?.leaseHeld === "boolean" && typeof row.fingerprint === "string" && typeof row.enabled === "boolean");
      if (!standardList) throw new Refused(409, "Update the Hub before moving connectors");
      if (stage === "import") {
        if (hub != null && (record?.enabled !== false || record.leaseHeld !== false)) throw new Refused(409, "Stop the Hub connector and wait until its runner has disconnected");
        const alias = this.remote.hubAlias(workspace, id);
        const matching = this.entries().find((c) => c?.hubImported === id && this.workspaceOf(c) === workspace);
        const localId = alias ?? matching?.id ?? id;
        const entry = stationConfigFromHub(body.config, localId, workspace);
        const kind = kindOf(entry);
        const print = fingerprint(kind, entry[kind]);
        if (hub != null && record?.fingerprint !== print) throw new Refused(409, "Export the stopped Hub connector again before importing it");
        if (this.entries().some((e) => e.id !== localId && this.workspaceOf(e) === workspace && fingerprint(kindOf(e), e[kindOf(e)]) === print)) {
          throw new Refused(409, "These credentials already belong to a Station connector");
        }
        const existing = this.entryOf(localId);
        if (existing !== undefined && (existing.hubImported !== id || this.workspaceOf(existing) !== workspace || fingerprint(kindOf(existing), existing[kindOf(existing)]) !== print || existing.hubTransfer !== undefined)) throw new Refused(409, "A Station connector already uses this ID");
        if (existing === undefined) {
          if (kind === "feishu" && body.feishuThreads !== undefined) await this.d.feishuThreads?.import(localId, body.feishuThreads);
          await this.d.config.updateSoon((raw) => {
            const all = Array.isArray(raw.connects) ? raw.connects : (raw.connects = []);
            if (all.some((c: Json) => c.id === localId)) throw new Refused(409, "A Station connector already uses this ID");
            all.push({ ...entry, hubImported: id });
          });
        }
        await this.remote.forgetHub(localId);
        await this.d.reconcileConnect!(kind, localId);
        this.#tellHubMove(workspace, localId, this.d.here());
        answer = { id: localId };
        return;
      }

      const entry = this.entryOf(id);
      if (entry === undefined && stage === "finish" && this.remote.hubAlias(workspace, connectId) === id) {
        this.#tellHubMove(workspace, id, HUB_PEER, connectId);
        answer = { id: connectId, localId: id };
        return;
      }
      if (entry === undefined || this.workspaceOf(entry) !== workspace || !ROUTED.includes(kindOf(entry) as ConnectKind)) throw new Refused(404, "No Slack or Feishu connector of that ID in this workspace");
      const kind = kindOf(entry);
      const print = fingerprint(kind, entry[kind]);
      const pending = entry.hubTransfer as { token: string; enabled: boolean; described: Described } | undefined;
      if (stage === "prepare") {
        if (this.isMoving(id) || rows.some((r) => r?.fingerprint === print && (r.enabled || r.leaseHeld))) throw new Refused(409, "This connector is already active on a Hub or moving to another station");
        if (print === null || !hasRequiredCredentials(kind, entry[kind])) throw new Refused(400, "This connector is missing its credentials");
        const described = pending?.described ?? this.described(id) ?? describeFromEntry(entry, workspace);
        const mode = entry.mode === "single-session" ? "single-session" : "multi-session";
        const here = bareStationId(this.d.here());
        const readRoutes = () => {
          const collected = new Map<string, { channel: string; threadTs: string; station: string }>();
          const keep = (channel: unknown, threadTs: unknown, station: unknown) => {
            if (typeof channel !== "string" || typeof threadTs !== "string" || typeof station !== "string") return;
            const bare = bareStationId(station);
            if (!isHubConnectId(bare)) return;
            if (mode !== "single-session" && (channel === "" || threadTs === "")) return;
            collected.set(`${channel}\0${threadTs}`, { channel, threadTs, station: bare });
          };
          for (const t of this.d.store.connectLocalThreads(id, 10_001)) keep(t.channel, t.threadTs, here);
          for (const t of this.d.store.connectThreads(id, 10_001)) keep(t.channel, t.threadTs, t.station);
          if (mode === "single-session" && collected.size > 1) {
            const values = [...collected.values()];
            const chosen = values.find((r) => r.station === here) ?? values[0]!;
            return [chosen];
          }
          return [...collected.values()];
        };
        if (readRoutes().length > 10_000) throw new Refused(409, "This connector has too many routes to transfer in one request");
        const transfer = pending ?? { token: randomBytes(16).toString("hex"), enabled: entry.enabled !== false, described };
        await this.d.config.updateSoon((raw) => {
          const c = raw.connects.find((c: Json) => c.id === id);
          if (c === undefined || JSON.stringify(c) !== JSON.stringify(entry)) throw new Refused(409, "The Station connector changed. Prepare the move again");
          c.enabled = false;
          c.hubTransfer = transfer;
        });
        await this.d.reconcileConnect!(kind, id);
        await this.remote.learnHub(id, workspace, described, connectId);
        const routes = readRoutes();
        this.#tellHubMove(workspace, id, HUB_PEER, connectId, routes.map((r) => r.station));
        const feishuThreads = kind === "feishu" ? this.d.feishuThreads?.snapshot(id) : null;
        answer = { id: connectId, localId: id, token: transfer.token, config: hubConfigFromStation(entry, this.d.here(), described), threads: routes, ...(feishuThreads == null ? {} : { feishuThreads }) };
        return;
      }
      if (stage === "abort" && pending === undefined && typeof body.token === "string" && entry.hubAbortToken === body.token) {
        await this.d.reconcileConnect!(kind, id);
        this.#tellHubMove(workspace, id, this.d.here());
        answer = { id: connectId, localId: id };
        return;
      }
      if (pending == null || (body.token !== pending.token && body.resume !== true)) throw new Refused(409, "Prepare this connector move again");
      if (stage === "finish" && (record?.fingerprint !== print || record?.enabled !== true)) throw new Refused(409, "Activate the same connector on the Hub before finishing the move");
      if (stage === "abort" && rows.some((row) => row?.fingerprint === print && (row.enabled || row.leaseHeld))) throw new Refused(409, "Stop the Hub connector before restoring it on this station");
      if (stage === "abort") {
        await this.remote.forgetHub(id);
      }
      await this.d.config.updateSoon((raw) => {
        const c = raw.connects.find((c: Json) => c.id === id);
        if (c?.hubTransfer?.token !== pending.token) throw new Refused(409, "The connector move changed");
        if (stage === "finish") raw.connects = raw.connects.filter((other: Json) => other.id !== id);
        else {
          c.enabled = pending.enabled;
          c.hubAbortToken = pending.token;
          delete c.hubTransfer;
        }
      });
      await this.d.reconcileConnect!(kind, id);
      if (stage === "finish") this.#tellHubMove(workspace, id, HUB_PEER, connectId);
      else this.#tellHubMove(workspace, id, this.d.here());
      answer = { id: connectId, localId: id };
    });
    return answer;
  }

  // ── on the station a connect runs on ─────────────────────────────────────────────────────────────────────────

  private inTurn(at: string, f: () => Promise<void>): Promise<void> {
    const turn = (this.gates.get(at) ?? Promise.resolve()).then(f);
    const tail = turn.catch(() => {});
    this.gates.set(at, tail);
    void tail.then(() => this.gates.get(at) === tail && this.gates.delete(at));
    return turn;
  }

  /// The connects of this station's being handed to another (`move`), from the moment that one is asked to take it: where
  /// it went once taken (null: it was not, and is this station's still). Its socket here closes as config.json loses it,
  /// a few ms after the other's opened (the drill: 1 to 6 ms both open); what Slack gives this one meanwhile, or as the
  /// hand-off goes on, waits for it and goes to the holder (`receive`), never handled here, nor twice: Slack gives each
  /// event to one socket of an app, and acknowledges it once the holder took it.
  private readonly handing = new Map<string, { to: Promise<string | null>; ws: string }>();

  /// The moves of a connect of this station's under way, kept from before it asks the other to take it until it heard
  /// either way (`replica/connects-moving/`): a station that stopped between, or did not hear the other's answer, asks
  /// it whether it holds the connect as it starts and as it is heard from (`settleMoving`): it does, the move ends here
  /// as it would have (this one's entry dropped, its threads its); it does not, it never moved. So one of the two holds
  /// it, never both nor neither, once both are up and have heard each other.
  private readonly moving = new Map<string, Moving>();
  /// Those whose move is asking the other now (settled by its answer, not by `settleMoving`).
  private readonly asking = new Set<string>();
  private movingDir(): string {
    return join(this.d.data, "replica", "connects-moving");
  }
  private movingFile(id: string): string {
    return join(this.movingDir(), `${createHash("sha256").update(id).digest("hex").slice(0, 32)}.json`);
  }
  private async keepMoving(m: Moving): Promise<void> {
    this.moving.set(m.id, m);
    await this.#file(mkdir(this.movingDir(), { recursive: true }));
    await this.#file(writeFile(`${this.movingFile(m.id)}.tmp`, JSON.stringify(m)));
    await this.#file(rename(`${this.movingFile(m.id)}.tmp`, this.movingFile(m.id)));
  }
  private async doneMoving(id: string): Promise<void> {
    this.moving.delete(id);
    await this.#file(rm(this.movingFile(id), { force: true }));
  }
  #settling: Promise<void> = Promise.resolve();

  /// Whether a move of connect `id` to another station is under way, kept on disk from before it was asked until it is
  /// settled (the connects' `moving`: a Feishu one is not connected meanwhile, a start after a stop too).
  isMoving(id: string): boolean {
    return this.moving.has(id);
  }

  /// The moves under way (of those to `peer`, where given), settled by asking each station whether it holds the connect.
  settleMoving(peer?: string): Promise<void> {
    const turn = this.#settling.then(async () => {
      for (const m of [...this.moving.values()]) {
        if ((peer !== undefined && m.to !== peer) || this.asking.has(m.id)) continue;
        const entry = this.entryOf(m.id);
        const print = entry === undefined ? null : fingerprint(kindOf(entry), entry?.[kindOf(entry)]);
        let held: "yes" | "no" | "unproven";
        // (a station that proves this hand-over and says it takes a Feishu part took it; one from before may not have,
        // even one proving the hand-over: kept here)
        let proven = false;
        try {
          const a = await this.d.bus.ask(m.to, { method: HOLDS, workspace: m.ws, connect: knownOf(m.id, this.d.here()), ...(print !== null ? { fingerprint: print } : {}), ...(m.transferId !== undefined ? { transferId: m.transferId } : {}) });
          held = heldOf(a, m.transferId);
          proven = a?.verified === true && a?.feishuThreads === true;
        } catch (e) {
          log.info("connects", "a connect's move under way not settled yet: the station it went to not heard", { connect: m.id, to: m.to, error: (e as Error).message });
          continue;
        }
        if (held === "unproven") {
          // (it holds one of its id and secret, but says it did not take it by this hand-over: one a person added there,
          // or a later move's; never taken as this one's, which could leave neither station running it: kept, asked again)
          log.warn("connects", "a connect's move under way not settled: the station it went to holds one of its id by another hand-over", { connect: m.id, to: m.to });
          continue;
        }
        const holds = held === "yes";
        if (holds && entry !== undefined) await this.handedOff(m.id, m.to, m.ws, m.localsTo, proven);
        else if (holds) {
          // (its end here cut short after its entry went: what is left of it let go too, where the other proves it took it)
          if (proven) await this.d.feishuThreads?.drop(m.id);
          await this.doneMoving(m.id);
          await this.d.feishuThreads?.resume?.(m.id);
        } else {
          // (not there: unless the directory says a third station holds it since (it was taken, and moved on from there,
          // its answer here lost), in which case it was let go here; else it never moved)
          // (only once the whole directory came: a part of it, or none in time, may lack the claim that says so)
          const whole = await this.#bounded(this.#exchange(m.to), this.d.probeMs ?? PROBE_MS);
          if (whole?.ok !== true) {
            log.info("connects", "a connect's move under way not settled yet: the directory of the station it went to not had whole", { connect: m.id, to: m.to });
            continue;
          }
          if (!this.moving.has(m.id)) continue;
          // (and the directory here says so too: one it says another holds, or removed, is let go, never run again here;
          // one it says the station asked holds after all waits for that station's word)
          const winner = this.directory.get(m.ws, knownOf(m.id, this.d.here()));
          if (winner !== undefined && (winner.holder !== this.d.here() || winner.removed)) {
            if (winner.holder === m.to && !winner.removed) continue;
            try {
              await this.#inDir(() => this.#yieldTo(m.id, winner));
              if (this.moving.has(m.id)) await this.doneMoving(m.id);
            } catch (e) {
              log.warn("connects", "a connect another station holds not let go yet: its move stays under way", { connect: m.id, error: (e as Error).message });
            }
            continue;
          }
          this.handing.delete(m.id);
          await this.doneMoving(m.id);
          // (it never moved: connected here again)
          await this.d.feishuThreads?.resume?.(m.id);
        }
        log.info("connects", "a connect's move under way settled", { connect: m.id, to: m.to, there: holds });
      }
    });
    this.#settling = turn.catch(() => {});
    return turn;
  }

  /// What ends a connect's move here once the other took it: its entry dropped, its threads the other's, the chats here
  /// going on through it there, the other stations told; what its socket here still gives goes there (`receive`).
  /// `dropThreads`: the other took its Feishu part (or none was sent), so it is let go here; else it stays.
  private async handedOff(id: string, to: string, ws: string, localsTo: string, dropThreads = true, epoch?: number): Promise<void> {
    const d = this.described(id);
    const known = knownOf(id, this.d.here());
    this.handing.set(id, { to: Promise.resolve(to), ws });
    // (the directory says the other holds it, in the term it was given, before its entry goes from here: never taken
    // for a delete)
    const entry = this.entryOf(id);
    const term = epoch ?? this.moving.get(id)?.epoch;
    if (entry !== undefined && term !== undefined) {
      // (the taker tells it: a station pushes only claims it holds)
      const claim = sealed({ ...claimOfEntry(entry, known, ws, to, term, fingerprint(kindOf(entry), entry?.[kindOf(entry)])), holder: to });
      await this.#inDir(async () => void this.directory.merge([claim]));
    }
    await this.d.config.updateSoon((raw) => {
      raw.connects = (Array.isArray(raw.connects) ? raw.connects : []).filter((c: Json) => c?.id !== id);
    });
    this.d.store.dropConnectThreads(id);
    // (where its Feishu chats' words go is the other's now: kept only until it took it, so a refusal keeps it here, and a
    // station from before that took the connect without its part leaves it here, the one copy)
    if (dropThreads) await this.d.feishuThreads?.drop(id);
    // (no longer stopped to move: gone from config.json, it does not connect; moved back, it does)
    await this.d.feishuThreads?.resume?.(id);
    // The chats here go on through it there.
    if (d !== null && localsTo === this.d.here()) this.remote.learn(id, to, d);
    for (const p of this.d.stations(ws)) {
      if (typeof p?.id !== "string" || p.id === this.d.here() || p.id === to) continue;
      void this.d.bus.ask(p.id, { method: MOVED, workspace: ws, connect: known, station: to }).catch(() => {});
    }
    await this.doneMoving(id);
  }

  /// Ask another station to take a connect event; where its process stopped or handed over to its next as it was asked
  /// (`PeerStopped`), ask again once on a freshly dialed connection for idempotent events (every kind except `loginCode`:
  /// `message` dedupes by `(thread, ts)`, `changed`/`stop`/`ownNotice` are idempotent).
  private async askEvent(station: string, request: Json, idempotent: boolean): Promise<Json> {
    try {
      return await this.d.bus.ask(station, request);
    } catch (e) {
      if (!(e instanceof PeerStopped) || !idempotent) throw e;
      log.info("connects", "a connect event met the other station's process stopping or handing over: asked again once, dialed anew", { station: station.slice(0, 12) });
      return await this.d.bus.ask(station, request);
    }
  }

  private async forward(station: string, id: string, ws: string, event: ChatEvent) {
    const d = this.described(id);
    if (d === null) throw new Error("the connect is not connected");
    await this.askEvent(station, { method: EVENT, workspace: ws, connect: knownOf(id, this.d.here()), described: d, event }, event.type !== "loginCode");
  }

  /// Of each connect moved here that is not routed, the chats of it still on their way here (`move`'s `awaiting`),
  /// kept on disk with what its platform said meanwhile (`awaitingFile`), read as the station starts.
  private readonly awaiting = new Map<string, Set<string>>();
  private awaitingFile(id: string): string {
    return join(this.d.data, "replica", "awaiting", `${createHash("sha256").update(id).digest("hex").slice(0, 32)}.jsonl`);
  }
  private awaitingTurn: Promise<void> = Promise.resolve();
  private inAwaiting(f: () => Promise<void>): Promise<void> {
    const turn = this.awaitingTurn.then(f);
    this.awaitingTurn = turn.catch(() => {});
    return turn;
  }

  /// Connect `id` keeps what it says for chats `keys` until each is here.
  private await(id: string, keys: string[]): Promise<void> {
    return this.inAwaiting(async () => {
      this.awaiting.set(id, new Set([...(this.awaiting.get(id) ?? []), ...keys]));
      await this.saveAwaiting();
    });
  }

  private keepFor(id: string, event: ChatEvent): Promise<void> {
    return this.inAwaiting(async () => {
      if (!this.awaiting.has(id)) return void (await this.d.hub().receive(id, event));
      const file = this.awaitingFile(id);
      await this.#file(mkdir(dirname(file), { recursive: true }));
      await this.#file(appendFile(file, `${JSON.stringify(event)}\n`));
    });
  }

  /// Chats `keys` are here now (replica/handover.ts as it shows them): a connect waiting for no more of its chats takes
  /// what it kept, in order, as it came.
  arrived(keys: string[]): Promise<void> {
    return this.inAwaiting(async () => {
      for (const [id, waiting] of [...this.awaiting]) {
        for (const k of keys) waiting.delete(k);
        if (waiting.size > 0) continue;
        this.awaiting.delete(id);
        await this.saveAwaiting();
        const file = this.awaitingFile(id);
        const lines = (await this.#file(readFile(file, "utf8")).catch(() => "")).split("\n").filter((l) => l !== "");
        await this.#file(rm(file, { force: true }));
        for (const line of lines) {
          try {
            await this.d.hub().receive(id, JSON.parse(line) as ChatEvent);
          } catch (e) {
            log.warn("connects", "an event kept for a chat on its way not taken", { connect: id, error: (e as Error).message });
          }
        }
      }
      await this.saveAwaiting();
    });
  }

  private async saveAwaiting(): Promise<void> {
    const path = join(this.d.data, "replica", "awaiting.json");
    await this.#file(mkdir(dirname(path), { recursive: true }));
    await this.#file(writeFile(`${path}.tmp`, JSON.stringify(Object.fromEntries([...this.awaiting].map(([k, v]) => [k, [...v]])))));
    await this.#file(rename(`${path}.tmp`, path));
  }

  /// The bots of this station's connects as last told to the workspace's other stations, by workspace.
  private readonly botsTold = new Map<string, string>();

  /// This station's connects' bots of `ws` told to its other stations where they changed since they were last told
  /// (as an event of one comes: its bot is known by then), never asked for.
  private tellBots(ws: string): void {
    const bots = [...new Set(this.entries().filter((c) => this.workspaceOf(c) === ws).map((c) => this.own(c.id)?.botUserId() ?? "").filter((b) => b !== ""))].sort();
    const said = JSON.stringify(bots);
    if (this.botsTold.get(ws) === said) return;
    this.botsTold.set(ws, said);
    for (const p of this.d.stations(ws)) {
      if (typeof p?.id !== "string" || p.id === this.d.here()) continue;
      void this.d.bus.ask(p.id, { method: BOTS, workspace: ws, bots }).catch(() => this.botsTold.delete(ws));
    }
  }

  /// What a connect's platform says: to the station a chat of its thread runs on, or a new conversation's to the
  /// station the connect starts them on; the rest to the hub here.
  async receive(id: string, event: ChatEvent): Promise<void> {
    // (a connect being handed to another station, or handed: what its socket here still gives goes there, handled only
    // by the station that holds it; the hand-off failed, it is this one's still)
    const handed = this.handing.get(id);
    if (handed !== undefined) {
      const to = await handed.to;
      // (only while it is not this station's: one of that id here again, added anew by a person, is this one's)
      if (to !== null && (this.entryOf(id) === undefined || this.asking.has(id))) return void (await this.askEvent(to, { method: EVENT, workspace: handed.ws, connect: knownOf(id, this.d.here()), kept: true, event }, event.type !== "loginCode"));
      if (to !== null && this.handing.get(id) === handed) this.handing.delete(id);
    }
    const hub = this.d.hub();
    {
      const entry = this.entryOf(id);
      const ws = entry === undefined ? null : this.workspaceOf(entry);
      if (ws !== null) this.tellBots(ws);
    }
    const connect = hub.config().connects.find((c) => c.id === id);
    const entry = this.entryOf(id);
    const ws = entry === undefined ? null : this.workspaceOf(entry);
    // (a connect that is not routed whose chats are still on their way here: kept for them, in order)
    if (this.awaiting.has(id)) return this.keepFor(id, event);
    if (connect === undefined || ws === null || !ROUTED.includes(connect.kind)) return hub.receive(id, event);
    if (connect.mode === "single-session") return hub.quietIn(ws) ? this.hold(id, ws, event) : hub.receive(id, event);
    const thread = threadOfEvent(event);
    return this.inTurn(`${id}\0${thread.channel}\0${thread.threadTs}`, async () => {
      const there = this.d.store.connectThreadStation(id, thread.channel, thread.threadTs);
      const key = `${id}\0${thread.channel}\0${thread.threadTs}`;
      // (its station is no longer one of the workspace's: the thread is left, said once; what mentions the bot, this
      // message too, starts a new conversation as in any thread it is not in)
      if (there !== null && this.gone(ws, there)) {
        this.d.store.dropConnectThreadStation(id, thread.channel, thread.threadTs);
        this.awayTold.delete(key);
        log.warn("connects", "a chat's station left the workspace; its thread is left", { connect: id, station: there });
        if (event.type === "message") {
          await this.own(id)?.post(thread, markNotice(`⚠️ ${tr(stationLang(), "station.connect.stationGone", { station: this.nameOf(ws, there) })}`), []).catch(() => {});
        }
        if (event.type !== "message" || !event.message.addressed) return;
      } else if (there !== null) {
        try {
          await this.forward(there, id, ws, event);
          this.awayTold.delete(key);
        } catch (e) {
          log.warn("connects", "an event of a chat on another station did not get there", { connect: id, station: there, error: (e as Error).message });
          // (said once while it stays away, and again to each message that mentions the bot)
          if (event.type === "message" && (!this.awayTold.has(key) || event.message.addressed)) {
            this.awayTold.add(key);
            await this.own(id)?.post(thread, markNotice(`⚠️ ${tr(stationLang(), "station.connect.stationAway", { station: this.nameOf(ws, there) })}`), []).catch(() => {});
          }
        }
        return;
      }
      // (its chats here going to another station: kept for it)
      if (hub.quietIn(ws)) return this.hold(id, ws, event);
      // A new conversation starts on the station(s) the connect explicitly allowlists (absent: this one).
      const fresh = event.type === "message" && event.message.addressed && this.d.store.threadAt(hub.surface(id), thread.channel, thread.threadTs) === null;
      if (!fresh) return hub.receive(id, event);
      const here = this.d.here();
      const autoMode = entry?.autoStation === true;
      let rawPool: string[];
      let pool: string[];
      if (autoMode) {
        const seen = new Set<string>();
        const all: string[] = [];
        for (const p of this.d.stations(ws)) {
          if (typeof p?.id === "string") {
            const s = this.bareStationId(p.id);
            if (s !== "" && !seen.has(s)) {
              seen.add(s);
              all.push(s);
            }
          }
        }
        if (here !== "" && !seen.has(here)) {
          seen.add(here);
          all.push(here);
        }
        rawPool = all;
        pool = all.filter((s) => !this.isTasksOnly(ws, s));
      } else {
        rawPool = this.allowlistOf(entry);
        pool = rawPool.filter((s) => (s === here || this.inWorkspace(ws, s)) && !this.isTasksOnly(ws, s));
        if (rawPool.length === 1) {
          const want = pool[0] ?? null;
          if (want === null || want === here) return hub.receive(id, event);
          try {
            await this.forward(want, id, ws, event);
            this.d.store.setConnectThreadStation(id, thread.channel, thread.threadTs, want);
            log.info("connects", "a new conversation runs on another station", { connect: id, station: want });
          } catch (e) {
            if (mayHaveTaken(e)) {
              this.d.store.setConnectThreadStation(id, thread.channel, thread.threadTs, want);
              log.warn("connects", "a new conversation's hand-off was not confirmed in time; pinning to that station without local fallback", { connect: id, station: want, error: (e as Error).message });
              throw e;
            }
            log.warn("connects", "the connect's station for new conversations did not take one; it runs here", { connect: id, station: want, error: (e as Error).message });
            await hub.receive(id, event);
          }
          return;
        }
      }
      // Multi-station manual allowlist or workspace auto-assign allowlist: query live load via peer `describe`
      // (event-driven, no polling) and pick least busy. In `autoMode`, strictly require `acceptAutoChats === true`.
      const probed = await Promise.all(
        pool.map(async (station, idx) => {
          const described = await this.queryStationLoad(ws, station);
          if (described === null || described?.mode === "tasks" || described?.sessions === false) return null;
          if (autoMode && described?.acceptAutoChats !== true) return null;
          const load = described?.load;
          const rawTurns = load?.running?.turns;
          const baseTurns = typeof rawTurns === "number" && Number.isFinite(rawTurns) ? rawTurns : 0;
          const total = load?.memory?.totalBytes;
          const avail = load?.memory?.availableBytes;
          const memRatio = typeof total === "number" && Number.isFinite(total) && total > 0 && typeof avail === "number" && Number.isFinite(avail) && avail >= 0 ? avail / total : -1;
          // Its CPUs too (shared/station-busy.ts): few agents on a machine held full by builds or tasks is no room.
          const share = load?.cpuBusy?.share;
          const cpu = typeof share === "number" && Number.isFinite(share) ? share : null;
          const one = Array.isArray(load?.loadAvg) ? load.loadAvg[0] : null;
          const cores = load?.cpus;
          const loadPerCore = typeof one === "number" && Number.isFinite(one) && typeof cores === "number" && cores > 0 ? one / cores : null;
          return { station, idx, baseTurns, memRatio, cpu, loadPerCore };
        }),
      );
      // Read `inflightCount` and `rrCursor` after the parallel probe settles so simultaneous arrivals spread at once.
      const cursor = pool.length > 0 ? (this.rrCursor.get(id) ?? 0) % pool.length : 0;
      const ranked = probed
        .filter((x): x is NonNullable<typeof x> => x !== null)
        .map((x) => ({ ...x, turns: x.baseTurns + this.inflightCount(id, x.station) }))
        .sort((a, b) => {
          const by = lessBusy({ agents: a.turns, cpu: a.cpu, loadPerCore: a.loadPerCore }, { agents: b.turns, cpu: b.cpu, loadPerCore: b.loadPerCore });
          if (by !== 0) return by;
          if (a.memRatio !== b.memRatio) return b.memRatio - a.memRatio;
          const da = (a.idx - cursor + pool.length) % pool.length;
          const db = (b.idx - cursor + pool.length) % pool.length;
          return da - db;
        });
      for (const candidate of ranked) {
        this.addInflight(id, candidate.station, 1);
        try {
          if (candidate.station === here) {
            await hub.receive(id, event);
          } else {
            await this.forward(candidate.station, id, ws, event);
            this.d.store.setConnectThreadStation(id, thread.channel, thread.threadTs, candidate.station);
            log.info("connects", "a new conversation runs on another station", { connect: id, station: candidate.station });
          }
          this.rrCursor.set(id, (candidate.idx + 1) % pool.length);
          return;
        } catch (e) {
          if (candidate.station !== here && mayHaveTaken(e)) {
            this.d.store.setConnectThreadStation(id, thread.channel, thread.threadTs, candidate.station);
            this.rrCursor.set(id, (candidate.idx + 1) % pool.length);
            log.warn("connects", "a new conversation's hand-off was not confirmed in time; pinning to that station without failing over", { connect: id, station: candidate.station, error: (e as Error).message });
            throw e;
          }
          log.warn("connects", "an allowlisted station for new conversations did not take one; trying next", { connect: id, station: candidate.station, error: (e as Error).message });
        } finally {
          this.addInflight(id, candidate.station, -1);
        }
      }
      // Hard allowlist safety invariant:
      // - In `autoMode`, NEVER fall back to `here` or any non-allowlisted station when 0 allowlisted stations are reachable.
      // - In manual allowlist mode, only fall back to `here` if `here` is explicitly in the allowlist.
      if (!autoMode && pool.includes(here)) {
        await hub.receive(id, event);
        return;
      }
      const names = rawPool.map((s) => this.nameOf(ws, s)).join(tr(stationLang(), "station.list.separator"));
      log.warn("connects", autoMode ? "no workspace-allowlisted station reachable for autoStation connect; refusing local fallback" : "no allowlisted station reachable for new conversation; refusing local fallback", { connect: id, autoStation: autoMode, stations: rawPool });
      await this.own(id)?.post(thread, markNotice(`⚠️ ${tr(stationLang(), "station.connect.stationAway", { station: names })}`), []).catch(() => {});
    });
  }

  // ── one connect, one station ─────────────────────────────────────────────────────────────────────────────────

  /// The station of workspace `ws` a connect of `kind` with this part (its tokens) runs on already, by its name: null
  /// for none (or none that answered).
  async heldBy(ws: string | null, kind: string, own: unknown, hubOnly = false): Promise<string | null> {
    const print = fingerprint(kind, own);
    if (print === null || ws === null) return null;
    const hub = ROUTED.includes(kind as ConnectKind) ? this.d.connectorHub?.(ws) : null;
    if (hub != null) {
      try {
        const { connects } = await hub.connector({ type: "connect.list", workspace: ws });
        if (connects.some((record) => {
          const row = connectorRows([record])[0];
          return row?.fingerprint === print && (row.enabled === true || row.leaseHeld === true);
        })) return "Monoid Hub";
      } catch (e) {
        // Hub builds before Station list access shipped refuse the entire operation.
        if (!(e instanceof HubError) || (e.code !== "unsupported" && e.code !== "forbidden")) throw e;
      }
    }
    if (hubOnly) return null;
    for (const p of this.d.stations(ws)) {
      if (typeof p?.id !== "string" || p.id === this.d.here()) continue;
      const got = await this.d.bus.ask(p.id, { method: LIST, workspace: ws, fingerprint: print }).catch(() => null);
      if (got?.has === true) return this.nameOf(ws, p.id);
    }
    return null;
  }

  /// This station's connects of `ws` (config.json's), and each moved to `to` with the chats here as `to`'s: what a station
  /// retired from `ws` does once its chats are there (replica/retire.ts).
  ownIn(ws: string): string[] {
    return this.entries().filter((c) => this.workspaceOf(c) === ws && typeof c?.id === "string").map((c) => c.id as string);
  }
  /// `ownIn`'s with their kind and mode (move/connects.ts).
  ownKinds(ws: string): { id: string; name: string; kind: string; mode: string }[] {
    return this.namedIn(ws).map((c) => ({ ...c, mode: this.entryOf(c.id)?.mode === "single-session" ? "single-session" : "multi-session" }));
  }
  /// The connects of `ws` added on this station that run on another one now (moved there).
  movedAway(ws: string): { id: string; name: string; kind: string; mode: string }[] {
    return this.remote.connects().filter((c) => c.workspace === ws && !c.id.includes("@")).map((c) => ({ id: c.id, name: c.id, kind: c.kind, mode: c.mode }));
  }
  /// The ids of every connect of this station's.
  ownIds(): string[] {
    return this.entries().filter((c) => typeof c?.id === "string").map((c) => c.id as string);
  }
  /// How connect `id` (as this station names it) goes, its own or another station's (null: not known here).
  kindOf(id: string): { kind: string; mode: string } | null {
    const entry = this.entryOf(id);
    if (entry !== undefined) return { kind: kindOf(entry), mode: entry.mode === "single-session" ? "single-session" : "multi-session" };
    const remote = this.remote.surface(id);
    return remote === undefined ? null : { kind: remote.described.kind, mode: remote.described.mode };
  }
  /// The station connect `id` runs on (null: this one, or not known).
  runsOn(id: string): string | null {
    if (this.entryOf(id) !== undefined) return null;
    return this.remote.surface(id)?.station ?? null;
  }
  /// `ownIn`'s, as the app names them: each one's name (its id where it has none) and kind.
  namedIn(ws: string): { id: string; name: string; kind: string }[] {
    return this.entries().filter((c) => this.workspaceOf(c) === ws && typeof c?.id === "string").map((c) => ({ id: c.id as string, name: typeof c.name === "string" && c.name !== "" ? c.name : (c.id as string), kind: kindOf(c) }));
  }
  /// Each connect is there before what was kept of it goes there, in order, as that station's own connect's (`kept`): a
  /// chat it starts a turn in calls it there (2026-11-14: forwarded before it moved, each such turn failed, the connect
  /// not yet on the station). From then on each event goes there as it comes. One that came on its new socket meanwhile
  /// is in its thread's log by its ts. What did not go stays kept, and goes as this is done again.
  async moveAll(ws: string, to: string): Promise<void> {
    await this.inHeld(async () => {
      // (those kept of a connect moved before this was cut first)
      const own = new Set(this.ownIn(ws));
      await this.sendKept(ws, to, (id) => !own.has(id));
      for (const id of own) {
        await this.move(id, to, null, stationLang(), to);
        await this.sendKept(ws, to, (c) => c === id);
      }
      this.heldTo.set(ws, to);
    });
  }

  /// What was kept of `ws`'s connects that `which` names sent to `to`, where they run now, in order; the rest stays kept.
  private async sendKept(ws: string, to: string, which: (id: string) => boolean): Promise<void> {
    const lines = (await this.#file(readFile(this.heldFile, "utf8")).catch(() => "")).split("\n").filter((l) => l !== "");
    if (lines.length === 0) return;
    const rest: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      let e: Json;
      try {
        e = JSON.parse(lines[i]!);
      } catch {
        continue;
      }
      if (e?.ws !== ws || typeof e.id !== "string" || !which(e.id)) {
        rest.push(lines[i]!);
        continue;
      }
      try {
        await this.d.bus.ask(to, { method: EVENT, workspace: ws, connect: knownOf(e.id, this.d.here()), kept: true, event: e.event });
      } catch (error) {
        await this.writeHeld([...rest, ...lines.slice(i)]);
        throw error;
      }
    }
    await this.writeHeld(rest);
  }

  /// What was kept of `ws`'s platforms while its chats were quiet, taken here after all, in order, as it would have been
  /// as it came: its chats work here again (a retirement called off, or a hand-over that failed: replica/retire.ts).
  async takeHeld(ws: string): Promise<void> {
    const mine: { id: string; event: ChatEvent }[] = [];
    await this.inHeld(async () => {
      const lines = (await this.#file(readFile(this.heldFile, "utf8")).catch(() => "")).split("\n").filter((l) => l !== "");
      if (lines.length === 0) return;
      const rest: string[] = [];
      for (const line of lines) {
        let e: Json;
        try {
          e = JSON.parse(line);
        } catch {
          continue;
        }
        if (e?.ws === ws && typeof e.id === "string") mine.push({ id: e.id, event: e.event as ChatEvent });
        else rest.push(line);
      }
      await this.writeHeld(rest);
    });
    for (const { id, event } of mine) {
      await this.receive(id, event).catch((error) => log.warn("connects", "an event kept while a workspace was quiet not taken", { connect: id, error: (error as Error).message }));
    }
  }

  private inHeld(f: () => Promise<void>): Promise<void> {
    const turn = this.heldTurn.then(f);
    this.heldTurn = turn.catch(() => {});
    return turn;
  }

  /// An event of `ws`'s, whose chats here go to another station: kept, or, once its connects and what was kept went
  /// there, sent there as its connect's there.
  private hold(id: string, ws: string, event: ChatEvent): Promise<void> {
    return this.inHeld(async () => {
      const to = this.heldTo.get(ws);
      if (to !== undefined) return void (await this.d.bus.ask(to, { method: EVENT, workspace: ws, connect: knownOf(id, this.d.here()), kept: true, event }));
      await this.#file(mkdir(dirname(this.heldFile), { recursive: true }));
      await this.#file(appendFile(this.heldFile, `${JSON.stringify({ id, ws, event })}\n`));
    });
  }

  private async writeHeld(lines: string[]): Promise<void> {
    await this.#file(writeFile(`${this.heldFile}.tmp`, lines.map((l) => `${l}\n`).join("")));
    await this.#file(rename(`${this.heldFile}.tmp`, this.heldFile));
  }

  /// A connect moved here: its config.json entry, and its threads' stations (none of those whose chats run here). Kept
  /// as under way until its entry is written or it is refused: `connect.holds` meanwhile waits for it.
  private take(peer: string, request: Json, workspace: string | undefined): Promise<Json> {
    const known = knownIn(request?.connect);
    const id = known === null ? "" : localOf(known, this.d.here());
    const work = this.#take(peer, request, workspace);
    if (id !== "") {
      this.#taking.set(id, work.catch(() => {}));
      void work.then(() => {}, () => {}).then(() => this.#taking.delete(id));
    }
    return work;
  }

  async #take(peer: string, request: Json, workspace: string | undefined): Promise<Json> {
    const known = knownIn(request?.connect);
    const entry = request?.entry;
    if (known === null || entry === null || typeof entry !== "object" || typeof workspace !== "string" || entry.workspace !== workspace || !this.inWorkspace(workspace, peer)) throw new Error("no such connect");
    const id = localOf(known, this.d.here());
    if (this.entryOf(id) !== undefined) throw new Error("that connect runs on this station already");
    // (a station moving one the directory says a third holds in as new a term or newer: it lost it, and moves nothing)
    const dir = this.directory.get(workspace, known);
    const given = isEpoch(entry.epoch) ? entry.epoch : null;
    if (dir !== undefined && !dir.removed && dir.holder !== peer && dir.holder !== this.d.here() && dir.epoch >= (given ?? 0)) throw new Error("that connect is held by another station in a newer term");
    // (one handed from here before, back: this station's again)
    this.handing.delete(id);
    // (one of its home workspace says none, as one added here would; the hand-over it came by kept with it, never one
    // it came by before: what `connect.holds` proves; its term as the station it left gave it, a malformed one dropped)
    const { workspace: _, movedIn: _before, movedInFeishuThreads: _receipt, epoch: _term, ...rest } = entry;
    const transfer = typeof request?.transferId === "string" && request.transferId !== "" ? request.transferId : null;
    // (where its Feishu chats' words go, in place before it runs here: else a flat chat's next message would begin a
    // conversation anew, and what was heard there would be read again)
    const threads = await this.takeThreads(id, entry, request);
    // (one stopped here as it moved away before, back: connected as its entry says)
    await this.d.feishuThreads?.resume?.(id);
    // (its term: the one it was given, past any the directory here knows; claimed before its entry makes it run here)
    const term = Math.max(given ?? 1, dir !== undefined ? dir.epoch + (dir.holder === this.d.here() ? 0 : 1) : 1);
    const placed = { ...rest, id, ...(workspace !== this.d.home() ? { workspace } : {}), epoch: term, ...(transfer !== null ? { movedIn: transfer } : {}), ...(transfer !== null && threads ? { movedInFeishuThreads: true } : {}) };
    const claim = claimOfEntry(placed, known, workspace, this.d.here(), term, fingerprint(kindOf(entry), entry?.[kindOf(entry)]));
    await this.#inDir(async () => void this.directory.merge([claim]));
    await this.d.config.updateSoon((raw) => {
      const connects = Array.isArray(raw.connects) ? raw.connects : (raw.connects = []);
      connects.push(placed);
    });
    this.#localIds?.add(id);
    this.#tell([claim]);
    for (const t of Array.isArray(request?.threads) ? request.threads : []) {
      if (typeof t?.channel !== "string" || typeof t?.threadTs !== "string" || typeof t?.station !== "string" || t.station === this.d.here()) continue;
      this.d.store.setConnectThreadStation(id, t.channel, t.threadTs, t.station);
    }
    this.remote.moved(id, this.d.here());
    // (its chats still on their way here: what it says meanwhile is kept for them, delivered once they are here)
    const awaiting = Array.isArray(request?.awaiting) ? request.awaiting.filter((k: unknown): k is string => typeof k === "string") : [];
    if (awaiting.length > 0) await this.await(id, awaiting);
    log.info("connects", "a connect moved here", { connect: id, from: peer });
    // (said so the station it left lets its part go: one from before says nothing, and keeps it)
    return { ok: true, ...(threads ? { feishuThreadsTaken: true } : {}) };
  }

  /// A Feishu connect's part of feishu-threads.json another station sent with it (`feishuThreads`), written here: whether
  /// it was. A write that fails throws: what it asked is refused, the other keeps its own.
  private async takeThreads(id: string, entry: Json, request: Json): Promise<boolean> {
    const part = request?.feishuThreads;
    if (kindOf(entry) !== "feishu" || part === null || typeof part !== "object" || Array.isArray(part) || this.d.feishuThreads === undefined) return false;
    await this.d.feishuThreads.import(id, part);
    return true;
  }

  /// Moves a connect of this station's to `to`, another of its workspace (`viewer`'s, when a person asks): that
  /// station takes its config.json entry and its threads' stations (this one's, for the chats here, which go on here),
  /// then it is gone from here, and the workspace's other stations are told.
  /// `localsTo`: whose the chats here count as there (this station's, or, as it is retired, the one they went to).
  /// `awaiting`: the chats of it (a connect that is not routed) still here, to come there after it: what its platform
  /// says meanwhile is kept there for them (`arrived`).
  async move(id: string, to: string, viewer: string | null, lang = stationLang(), localsTo = this.d.here(), awaiting: string[] = []): Promise<void> {
    to = this.bareStationId(to);
    const entry = this.entryOf(id);
    const ws = entry === undefined ? null : this.workspaceOf(entry);
    if (entry === undefined || ws === null || (viewer !== null && this.d.home() !== null && ws !== viewer)) throw new Refused(404, `unknown connect ${id}`);
    if (to === this.d.here() || !this.inWorkspace(ws, to)) throw new Refused(400, tr(lang, "station.connect.moveWhere"));
    // (one move of it at a time: two would stop and start it under each other)
    if (this.asking.has(id) || entry.hubTransfer !== undefined) throw new Refused(409, `connect ${id} is moving already`);
    // (one whose move is not settled yet: to another station, it goes nowhere else meanwhile (two could take it); to
    // this one, settled first: taken there already, done; not, moved now; still unknown, it waits for that station)
    const pending = this.moving.get(id);
    if (pending !== undefined) {
      if (pending.to !== to) throw new Refused(409, `connect ${id}'s move to another station is not settled yet: it goes once that station answers`);
      await this.settleMoving(to);
      if (this.moving.has(id)) throw new Refused(409, `connect ${id}'s move to that station is not settled yet: it goes once that station answers`);
      if (this.entryOf(id) === undefined) return;
    }
    const known = knownOf(id, this.d.here());
    const feishu = kindOf(entry) === "feishu";
    // (kept before it is asked: a stop from here on is settled by asking it, as this station starts; settled by its
    // answer meanwhile, not by a settling that asks it first)
    this.asking.add(id);
    const taken = Promise.withResolvers<string | null>();
    // (this hand-over's own token, kept there as `movedIn`: what `connect.holds` proves it took; the entry one term on)
    const transferId = randomBytes(16).toString("hex");
    let given: Json = null;
    let term = 0;
    let feishuThreads: FeishuThreadsSnapshot | null = null;
    let answer: Json = null;
    let asked = false;
    let drained = false;
    try {
      // (a Feishu connect stopped first, what it was taking kept: its threads' stations and its part of
      // feishu-threads.json are read still, and nothing it hears goes on here meanwhile; Feishu gives what it says to the
      // station that connects it next. Others go on here and hand what their socket gives to the holder, `handing`)
      if (feishu && this.d.feishuThreads?.pause !== undefined) {
        await this.d.feishuThreads.pause(id);
        drained = true;
      }
      // (as it is now, once nothing edits it any more (`busy`): an edit made as it stopped goes with it, never the entry
      // as it was before; one deleted or turned off meanwhile does not go)
      const latest = this.entryOf(id);
      if (latest === undefined || latest.enabled === false) throw new Refused(409, `connect ${id} was changed as it was to move: move it again`);
      const { movedIn: _before, movedInFeishuThreads: _receipt, ...now } = latest;
      given = now;
      term = nextClaimEpoch(this.directory.get(ws, known)?.epoch, latest.epoch);
      // (a thread routed elsewhere already, a chat of it handed from here to another station, goes on there)
      const routed = this.d.store.connectThreads(id);
      const seen = new Set(routed.map((t) => `${t.channel}\0${t.threadTs}`));
      const threads = [...routed, ...this.d.store.connectLocalThreads(id).filter((t) => !seen.has(`${t.channel}\0${t.threadTs}`)).map((t) => ({ ...t, station: localsTo }))].filter((t) => t.station !== to);
      feishuThreads = feishu ? (this.d.feishuThreads?.snapshot(id) ?? null) : null;
      this.handing.set(id, { to: taken.promise, ws });
      await this.keepMoving({ id, to, ws, localsTo, transferId, epoch: term });
      asked = true;
      answer = await this.d.bus.ask(to, { method: TAKE, workspace: ws, connect: known, entry: { ...given, workspace: ws, epoch: term }, threads, transferId, ...(drained ? { drained: true } : {}), ...(feishuThreads !== null ? { feishuThreads } : {}), ...(awaiting.length > 0 ? { awaiting } : {}) });
    } catch (e) {
      this.handing.delete(id);
      this.asking.delete(id);
      taken.resolve(null);
      // (not asked, or refused there: it did not take it, and runs here again; no answer: it may have, asked as it is
      // heard from, the record kept and the connect stopped until then)
      if (!asked || e instanceof Declined) {
        await this.doneMoving(id);
        await this.d.feishuThreads?.resume?.(id);
      } else void this.settleMoving(to);
      throw e;
    }
    taken.resolve(to);
    // (a station from before takes the connect and says nothing of its Feishu part: the one copy stays here)
    const threadsTaken = feishuThreads === null || answer?.feishuThreadsTaken === true;
    if (!threadsTaken) log.warn("connects", "the station a Feishu connect moved to did not say it took where its chats' words go: kept here", { connect: id, to });
    // (settled by this answer, not by a settling the other's next request starts meanwhile)
    try {
      await this.handedOff(id, to, ws, localsTo, threadsTaken, term);
    } finally {
      this.asking.delete(id);
    }
    log.info("connects", "connect moved to another station", { connect: id, to });
  }

  // ── the workspace's connect directory ────────────────────────────────────────────────────────────────────────

  #inDir<T>(f: () => Promise<T>): Promise<T> {
    const turn = this.#dirTurn.then(f);
    this.#dirTurn = turn.then(() => {}, () => {});
    return turn;
  }

  /// A deadline for `work` (`ms`, by the station's clock): what it gave, or null where it failed or had not ended by then
  /// (it goes on all the same).
  async #bounded<T>(work: Promise<T>, ms: number): Promise<{ ok: T } | null> {
    let out: { ok: T } | null = null;
    const settled = work.then((ok) => void (out = { ok }), () => {});
    await this.waitBounded(settled, ms).catch(() => false);
    return out;
  }

  /// The directory brought in line with config.json (as it is edited, as the station starts): each connect here claimed
  /// as this station holds it, an edit or an add in a new term (`nextClaimEpoch`, written back as the entry's `epoch`),
  /// one gone by a person's delete claimed `removed`; one whose claim another station won since (a takeover, a move
  /// from a station that moved it on) yielded. Told to the others.
  refreshDirectory(): Promise<void> {
    return this.#inDir(() => this.#refresh());
  }

  async #refresh(): Promise<void> {
    const here = this.d.here();
    if (here === "") return;
    const entries = this.entries().filter((e) => typeof e?.id === "string" && e.id !== "");
    const before = this.#localIds;
    const claims: ConnectClaim[] = [];
    const epochs = new Map<string, number>();
    const yields: { id: string; winner: ConnectClaim }[] = [];
    for (const e of entries) {
      const ws = this.workspaceOf(e);
      // (one moving: its move says where it is)
      if (ws === null || this.moving.has(e.id) || this.asking.has(e.id)) continue;
      const known = knownOf(e.id, here);
      const had = this.directory.get(ws, known);
      const print = fingerprint(kindOf(e), e?.[kindOf(e)]);
      const term = isEpoch(e.epoch) ? e.epoch : null;
      const added = before !== null && !before.has(e.id);
      const claim = (epoch: number) => {
        claims.push(claimOfEntry(e, known, ws, here, epoch, print));
        // (none said is the first term: one first claimed in it keeps its entry as it was)
        if (epoch !== (term ?? 1)) epochs.set(e.id, epoch);
      };
      if (had === undefined) claim(added ? nextClaimEpoch(null, term) : (term ?? 1));
      else if (had.holder === here && !had.removed) {
        const now = claimOfEntry(e, known, ws, here, Math.max(had.epoch, term ?? 0), print);
        if (!sameClaim(now, had)) claim(nextClaimEpoch(had.epoch, term));
        else if (now.epoch !== had.epoch) claim(now.epoch);
      }
      // (added again after a delete, or once it went: a term past what the directory says, never yielded to that)
      else if (added) claim(nextClaimEpoch(had.epoch, term));
      else {
        const mine = claimOfEntry(e, known, ws, here, term ?? 1, print);
        if (compareClaims(mine, had) > 0) claims.push(mine);
        else yields.push({ id: e.id, winner: had });
      }
    }
    // (one held here gone from config.json, neither moved nor yielded: deleted by a person, said so in a new term)
    if (before !== null) {
      const now = new Set(entries.map((e) => e.id as string));
      for (const ws of this.#workspaces()) {
        for (const c of this.directory.of(ws)) {
          const id = localOf(c.known, here);
          if (c.holder !== here || c.removed || now.has(id) || !before.has(id) || this.moving.has(id) || this.asking.has(id) || this.handing.has(id)) continue;
          claims.push(sealed({ ...c, removed: true, epoch: c.epoch + 1 }));
        }
      }
    }
    this.#localIds = new Set(entries.map((e) => e.id as string));
    if (epochs.size > 0) {
      await this.d.config.updateSoon((raw) => {
        for (const c of Array.isArray(raw.connects) ? raw.connects : []) if (epochs.has(c?.id)) c.epoch = epochs.get(c.id);
      });
    }
    const won = this.directory.merge(claims);
    for (const y of yields) await this.#yieldTo(y.id, y.winner);
    this.#tell(won);
  }

  /// The workspaces this station knows connects of: its home one, its connects', its directory's.
  #workspaces(): Set<string> {
    const out = new Set<string>();
    const home = this.d.home();
    if (home !== null) out.add(home);
    for (const e of this.entries()) {
      const ws = this.workspaceOf(e);
      if (ws !== null) out.add(ws);
    }
    for (const id of this.remote.connects()) if (typeof id.workspace === "string" && id.workspace !== "") out.add(id.workspace);
    return out;
  }

  /// Claims made here told to the other stations of their workspaces; one not reached is told as it is heard from.
  #tell(claims: ConnectClaim[]): void {
    const byWs = new Map<string, ConnectClaim[]>();
    for (const c of claims) byWs.set(c.workspace, [...(byWs.get(c.workspace) ?? []), c]);
    for (const [ws, cs] of byWs) {
      for (const p of this.d.stations(ws)) {
        if (typeof p?.id !== "string" || p.id === this.d.here() || !this.#full(ws, p.id)) continue;
        // (one not reached is owed them: told whole as it is heard from again)
        void this.d.bus.ask(p.id, { method: CLAIM, workspace: ws, claims: cs }).catch(() => void this.#told.delete(p.id));
      }
    }
  }

  /// Claims another station sent of workspace `ws`, merged: each that won here and takes a connect of this station's
  /// from it (held elsewhere now, or removed) yielded to; one held elsewhere followed by the chats here.
  /// `pusher`: the station that pushed them as its own (`connect.claim`), each held by it; else each held by a full
  /// station of the workspace (or this one). Any other is dropped, never merged.
  async #mergeFrom(ws: string, raw: unknown, pusher?: string): Promise<void> {
    const here = this.d.here();
    const claims = (Array.isArray(raw) ? raw : []).slice(0, PAGE_SIZE * 2).map(claimIn).filter((c): c is ConnectClaim =>
      c !== null && c.workspace === ws && (pusher !== undefined ? c.holder === pusher : c.holder === here || this.#full(ws, c.holder)));
    await this.#inDir(async () => {
      const here = this.d.here();
      for (const c of await this.directory.mergeDurable(claims)) {
        const id = localOf(c.known, here);
        if (this.entryOf(id) === undefined && !c.removed && c.holder !== here) this.remote.moved(id, c.holder);
      }
      // (every connect here the directory says another holds, or removed, let go: not only those this merge won, so a
      // yield cut short before is done now; one that fails throws, and what asked is not taken as settled)
      for (const [id, winner] of this.#lost(ws)) await this.#yieldTo(id, winner);
    });
  }

  /// The connects of `ws` here whose claim lost to the directory's (held elsewhere, or removed): to be let go. One added
  /// since the directory was last brought in line with config.json is that bringing's (`#refresh`), never taken here.
  #lost(ws: string): [string, ConnectClaim][] {
    const here = this.d.here();
    const out: [string, ConnectClaim][] = [];
    for (const e of this.entries()) {
      const id = typeof e?.id === "string" ? e.id : "";
      if (id === "" || this.workspaceOf(e) !== ws || (this.#localIds !== null && !this.#localIds.has(id))) continue;
      const known = knownOf(id, here);
      const c = this.directory.get(ws, known);
      if (c === undefined || (c.holder === here && !c.removed)) continue;
      const mine = claimOfEntry(e, known, ws, here, isEpoch(e.epoch) ? e.epoch : 1, fingerprint(kindOf(e), e?.[kindOf(e)]));
      if (compareClaims(mine, c) < 0) out.push([id, c]);
    }
    return out;
  }

  /// This station's directory of each workspace it shares with `peer` exchanged with it: both merged.
  async #exchange(peer: string): Promise<boolean> {
    const under = this.#exchanging.get(peer);
    if (under !== undefined) return under;
    // (kept as under way before any of it runs: what it asks may be heard back at once, and must not start another)
    const started = Promise.withResolvers<void>();
    const work = started.promise.then(() => this.#exchangeNow(peer));
    this.#exchanging.set(peer, work);
    started.resolve();
    let whole = false;
    try {
      whole = await work;
      return whole;
    } finally {
      if (whole) {
        this.#retries.get(peer)?.cancel();
        this.#retries.delete(peer);
      } else this.#again(peer);
      if (this.#exchanging.get(peer) === work) this.#exchanging.delete(peer);
    }
  }

  /// `peer`, whose exchange failed, asked again later: twice as long each time a retry fails too, at once never.
  #again(peer: string): void {
    const time = this.#time;
    if (time === null) return;
    const was = this.#retries.get(peer);
    if (was !== undefined && !was.due) return;
    if (!this.#fullAnywhere(peer)) return void this.#retries.delete(peer);
    const wait = was === undefined ? RETRY_MS : Math.min(was.wait * 2, RETRY_MOST_MS);
    const next = { wait, due: false, cancel: () => {} };
    next.cancel = time.after(wait, () => { // timer: a retry after a failure, with a backoff
      next.due = true;
      if (this.#told.get(peer) === this.directory.version) return void this.#retries.delete(peer);
      void this.#exchange(peer).catch(() => false);
    });
    this.#retries.set(peer, next);
  }

  /// The rosters changed: each full station never told this one's directory, and not waiting for a retry, asked now
  /// (only once this station fenced).
  #rostersChanged(): void {
    if (this.#localIds === null) return;
    const here = this.d.here();
    for (const ws of this.#workspaces()) {
      for (const p of this.d.stations(ws)) {
        const id = p?.id;
        if (typeof id !== "string" || id === here || !this.#full(ws, id) || this.#told.has(id) || this.#exchanging.has(id) || this.#retries.has(id)) continue;
        void this.#exchange(id).catch(() => false);
      }
    }
  }

  /// Once every directory exchange under way now has ended (tests wait on it, as on `filesWritten`).
  async exchangesDone(): Promise<void> {
    while (this.#exchanging.size > 0) await Promise.allSettled([...this.#exchanging.values()]);
  }

  /// Whether every page went both ways with every workspace shared with `peer` (false: one failed, or too many).
  async #exchangeNow(peer: string): Promise<boolean> {
    let whole = true;
    let any = false;
    const v = this.directory.version;
    for (const ws of this.#workspaces()) {
      if (!this.#full(ws, peer)) continue;
      any = true;
      // (a page of each at a time, both ways, until both are through: never told whole on a part of either)
      let mine = "";
      let theirs: string | null = null;
      let pages = 0;
      for (;;) {
        const page = this.#page(ws, mine);
        const a = await this.d.bus.ask(peer, { method: DIRECTORY, workspace: ws, claims: page.claims, ...(theirs !== null ? { after: theirs } : {}) });
        await this.#mergeFrom(ws, a?.claims);
        theirs = typeof a?.nextCursor === "string" ? a.nextCursor : PAST_ALL;
        mine = page.nextCursor ?? PAST_ALL;
        if (mine === PAST_ALL && theirs === PAST_ALL) break;
        if (++pages >= PAGES_MOST) {
          whole = false;
          break;
        }
      }
    }
    // (none shared with it as a full station: nothing told, so one it becomes later is still asked)
    if (any && whole && this.directory.version === v) this.#told.set(peer, v);
    return whole;
  }

  /// Before this station connects its connects as it starts (agents.ts): the directory brought in line with config.json,
  /// then exchanged with every other station of their workspaces at once, waited for `fenceMs` at most: a connect another
  /// station took meanwhile (a takeover, a move on from the station it went to) yielded before it connects here, never
  /// connected twice. None answering (a station alone, or cut off): it starts as config.json says, never held.
  async fence(): Promise<void> {
    await this.refreshDirectory();
    const here = this.d.here();
    const peers = new Set<string>();
    for (const ws of this.#workspaces()) for (const p of this.d.stations(ws)) if (typeof p?.id === "string" && p.id !== here && this.#full(ws, p.id)) peers.add(p.id);
    if (peers.size === 0) return;
    const ms = this.d.fenceMs ?? FENCE_MS;
    await Promise.all([...peers].map((p) => this.#bounded(this.#exchange(p), ms)));
  }

  /// Connect `id` of this station's yields to `winner`, a claim of another station's (or its removal): stopped, gone
  /// from config.json, no move of it under way here any more, its threads let go; the chats here go on through the
  /// station that holds it now. Not while a move of it to that very station settles it.
  async #yieldTo(id: string, winner: ConnectClaim): Promise<void> {
    const entry = this.entryOf(id);
    if (entry === undefined) return;
    const m = this.moving.get(id);
    if ((m !== undefined || this.asking.has(id)) && m?.to === winner.holder && !winner.removed) return;
    const ws = this.workspaceOf(entry) ?? winner.workspace;
    const d = this.described(id);
    log.warn("connects", winner.removed ? "a connect of this station's was removed on another: let go here" : "a connect of this station's is held by another station now: let go here", { connect: id, holder: winner.holder, epoch: winner.epoch });
    const feishu = kindOf(entry) === "feishu";
    if (feishu) await this.d.feishuThreads?.pause?.(id);
    this.handing.delete(id);
    this.asking.delete(id);
    // (on disk before it is gone from memory: one not written is still here, let go again at the next merge)
    const drop = (raw: Json) => {
      raw.connects = (Array.isArray(raw.connects) ? raw.connects : []).filter((c: Json) => c?.id !== id);
    };
    await (this.d.config.updateDurable !== undefined ? this.d.config.updateDurable(drop) : this.d.config.updateSoon(drop));
    this.#localIds?.delete(id);
    this.d.store.dropConnectThreads(id);
    if (this.moving.has(id)) await this.doneMoving(id);
    if (feishu) await this.d.feishuThreads?.resume?.(id);
    if (winner.removed || winner.holder === this.d.here()) return;
    // (the chats here of it go on through the station that holds it: what it said of itself, else what the directory says
    // until that station's first event tells it whole)
    this.remote.learn(id, winner.holder, d ?? {
      kind: kindOf(entry) as ConnectKind,
      workspace: ws,
      mode: entry.mode === "single-session" ? "single-session" : "multi-session",
      requireMention: entry.requireMention !== false,
      bind: { runtime: typeof entry?.bind?.runtime === "string" ? entry.bind.runtime : "claude" },
      botUserId: "",
      botName: winner.name,
      identity: null,
      platform: null,
      team: winner.team,
      cards: false,
      loginCards: false,
      mention: ["<@", ">"],
      link: null,
      has: [],
    });
  }

  /// A full station of `ws`: of its roster, and neither task-only nor a rig (someone's own machine lent for tasks).
  #full(ws: string, station: string): boolean {
    return this.inWorkspace(ws, station) && !this.isTasksOnly(ws, station);
  }

  #fullAnywhere(station: string): boolean {
    for (const ws of this.#workspaces()) if (this.#full(ws, station)) return true;
    return false;
  }

  #pageSize(): number {
    return Math.max(1, this.d.pageSize ?? PAGE_SIZE);
  }

  /// A page of the directory of `ws` by `(origin, id)` after cursor `after` ("": from the start).
  #page(ws: string, after: string): { claims: ConnectClaim[]; nextCursor: string | null } {
    const key = (c: ConnectClaim) => `${c.known.origin}\0${c.known.id}`;
    const all = this.directory.of(ws).filter((c) => key(c) > after).sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
    const size = this.#pageSize();
    const claims = all.slice(0, size);
    return { claims, nextCursor: all.length > size ? key(claims[claims.length - 1]!) : null };
  }

  /// Whether connect `local` (`known`) is of workspace `ws` as this station knows it: its entry's, the one its chats
  /// here were told of, else the directory's; never one of another workspace's of the same id.
  #connectOf(ws: string, local: string, known: Known): boolean {
    const entry = this.entryOf(local);
    if (entry !== undefined) return this.workspaceOf(entry) === ws;
    const remote = this.remote.surface(local);
    if (remote !== undefined) return remote.described.workspace === ws;
    return this.directory.get(ws, known) !== undefined;
  }

  /// The directory of `ws` as the overview shows it: every connect not removed, wherever it runs, none of its secrets.
  directoryView(ws: string | null): Json[] {
    if (ws === null) return [];
    return this.directory.of(ws).filter((c) => !c.removed).map((c) => shownClaim(c, this.d.here()));
  }

  /// The station of `ws` other than this one that holds a connect of id `id` added here (by its name; null: none), as an
  /// add of that id here is refused (one connect, one station).
  claimedElsewhere(ws: string | null, id: string): string | null {
    if (ws === null || id.includes("@")) return null;
    const c = this.directory.get(ws, { id, origin: this.d.here() });
    return c === undefined || c.removed || c.holder === this.d.here() ? null : this.nameOf(ws, c.holder);
  }

  /// Whether connect `id` is moving now (kept on disk or being asked): not edited meanwhile (409).
  busy(id: string): boolean {
    return this.moving.has(id) || this.asking.has(id);
  }

  /// An owner's or admin's takeover of a connect of `ws` whose holder is down (POST /connects/takeover): run here from
  /// now on in a new term with the credentials given, under its own id there (`<id>@<origin>`), so its chats and threads
  /// stay theirs. Refused where the directory has none (404), where it runs here already or its holder answers that it
  /// holds it (409: moved online instead), or where the credentials are another bot's than the one it had (400) unless
  /// `confirmRotate`. Then the threads whose chats run on stations that answer are routed to them (`connect.threadsOwned`).
  async takeover(ws: string | null, i: Json, by: Json): Promise<{ id: string; epoch: number; routed: number }> {
    const here = this.d.here();
    const id = typeof i?.id === "string" ? i.id : "";
    const origin = typeof i?.origin === "string" ? i.origin : "";
    if (ws === null || here === "" || id === "" || origin === "") throw new Refused(400, "origin and id are required");
    const known: Known = { id, origin };
    const had = this.directory.get(ws, known);
    if (had === undefined || had.removed) throw new Refused(404, `unknown connect ${id}@${origin}`);
    const kind = typeof i?.kind === "string" && i.kind !== "" ? i.kind : had.kind;
    if (kind !== had.kind) throw new Refused(400, `that connect is a ${had.kind} connect`);
    if (had.holder === here) throw new Refused(409, "that connect runs on this station already");
    if (this.isTasksOnly(ws, here)) throw new Refused(403, "a station that only runs tasks takes no connect over: take it over on a full station");
    const local = localOf(known, here);
    if (this.entryOf(local) !== undefined) throw new Refused(409, "that connect runs on this station already");
    const credentials = takeoverCredentials(kind, i?.credentials);
    if (credentials === null) throw new Refused(400, kind === "feishu" ? "credentials need appId and appSecret" : kind === "slack" ? "credentials need botToken and appToken" : `a ${kind} connect is not taken over yet`);
    const print = fingerprint(kind, credentials);
    if (had.fingerprint !== null && print !== had.fingerprint && i?.confirmRotate !== true) {
      throw new Refused(400, "these credentials are another bot's than the one this connect had: give confirmRotate to take it over with them");
    }
    // (its holder asked over the mesh itself, not the roster's word: one that says it holds it is up, and moves it)
    if (this.inWorkspace(ws, had.holder)) {
      const a = await this.#bounded(this.d.bus.ask(had.holder, { method: HOLDS, workspace: ws, connect: known }), this.d.probeMs ?? PROBE_MS);
      if (a?.ok?.holds === true) throw new Refused(409, `${this.nameOf(ws, had.holder)} still holds that connect: move it from there instead`);
    }
    const remote = this.remote.surface(local)?.described;
    return await this.#inDir(async () => {
      // (as it was when its holder was asked: one moved meanwhile to a station that may be up, or changed, is not taken)
      const now = this.directory.get(ws, known);
      if (now === undefined || now.holder !== had.holder || now.epoch !== had.epoch || now.fingerprint !== had.fingerprint || now.removed || now.holder === here) {
        throw new Refused(409, "that connect changed while its station was asked: look again and take it over again");
      }
      const epoch = nextClaimEpoch(now.epoch, null);
      const bind = i?.bind !== null && typeof i?.bind === "object" && typeof i.bind.runtime === "string" ? i.bind : remote !== undefined ? remote.bind : { runtime: "claude" };
      const entry: Json = {
        id: local,
        kind,
        enabled: true,
        mode: now.mode,
        ...(now.name !== "" && now.name !== id ? { name: now.name } : {}),
        bind,
        ...(now.allowlist.length > 0 ? { stations: now.allowlist } : {}),
        [kind]: credentials,
        ...(ws !== this.d.home() ? { workspace: ws } : {}),
        ...(by !== null && typeof by === "object" ? { createdBy: by } : {}),
        epoch,
      };
      const claim = claimOfEntry(entry, known, ws, here, epoch, print);
      // (its entry first, in its term: one that is not written leaves the directory as it was, to be asked again; one
      // written and then cut short is claimed again from it as the station starts)
      const put = (raw: Json) => {
        const connects = Array.isArray(raw.connects) ? raw.connects : (raw.connects = []);
        if (connects.some((c: Json) => c?.id === local)) throw new Refused(409, "that connect runs on this station already");
        connects.push(entry);
      };
      // (on disk before anything hears of it: a write that fails starts no connection and claims nothing)
      await (this.d.config.updateDurable !== undefined ? this.d.config.updateDurable(put) : this.d.config.updateSoon(put));
      this.#localIds?.add(local);
      this.remote.moved(local, here);
      // (it runs here now, whatever comes of the directory's write: one that fails is kept in memory and written with the
      // next change, its claim told and its threads routed all the same, never left half taken over)
      try {
        await this.directory.mergeDurable([claim]);
      } catch (e) {
        log.warn("connects", "a connect taken over: the directory not written yet, kept in memory to be written with the next change", { connect: local, error: (e as Error).message });
        this.directory.merge([claim]);
      }
      this.#tell([claim]);
      for (const p of this.d.stations(ws)) {
        if (typeof p?.id !== "string" || p.id === here) continue;
        void this.d.bus.ask(p.id, { method: MOVED, workspace: ws, connect: known, station: here }).catch(() => {});
      }
      log.warn("connects", "a connect taken over by hand from a station that does not answer", { connect: local, from: now.holder, epoch, by: by?.id ?? null });
      return { id: local, epoch };
    }).then(async (r) => ({ ...r, routed: await this.#threadsOwned(ws, known, r.id) }));
  }

  /// The threads of connect `known` whose chats run on the stations of `ws` that answer, asked of all at once (`probeMs`
  /// each at most), routed to them here: what the station it was taken from routed is had again in one round.
  async #threadsOwned(ws: string, known: Known, local: string): Promise<number> {
    const here = this.d.here();
    let routed = 0;
    await Promise.all(this.d.stations(ws).map(async (p) => {
      if (typeof p?.id !== "string" || p.id === here || !this.#full(ws, p.id)) return;
      // (a page at a time until it says none is left; one that does not answer in time keeps what came)
      let after: string | null = null;
      for (let pages = 0; pages < PAGES_MOST; pages++) {
        const a: { ok: Json } | null = await this.#bounded(this.d.bus.ask(p.id, { method: THREADS_OWNED, workspace: ws, connect: known, ...(after !== null ? { after } : {}) }), this.d.probeMs ?? PROBE_MS);
        for (const t of Array.isArray(a?.ok?.threads) ? a.ok.threads.slice(0, PAGE_SIZE * 2) : []) {
          if (typeof t?.channel !== "string" || t.channel === "" || typeof t?.threadTs !== "string" || t.threadTs === "") continue;
          this.d.store.setConnectThreadStation(local, t.channel, t.threadTs, p.id);
          routed++;
        }
        if (typeof a?.ok?.nextCursor !== "string" || a.ok.nextCursor === after) return;
        after = a.ok.nextCursor;
      }
    }));
    return routed;
  }

  /// Every connect of this station's of `ws` moved to `to` one at a time (POST /connects/drain, before maintenance): what
  /// went and what did not, with why.
  async drain(ws: string | null, to: string, lang = stationLang()): Promise<{ moved: string[]; failed: { id: string; error: string }[] }> {
    const target = this.bareStationId(to);
    if (ws === null || target === "" || target === this.d.here() || !this.#full(ws, target)) throw new Refused(400, tr(lang, "station.connect.moveWhere"));
    const moved: string[] = [];
    const failed: { id: string; error: string }[] = [];
    for (const id of this.ownIn(ws)) {
      try {
        await this.move(id, target, ws, lang);
        moved.push(id);
      } catch (e) {
        failed.push({ id, error: (e as Error).message });
      }
    }
    return { moved, failed };
  }
}

/// A takeover's credentials as the connect's kind keeps them (null: not those of a kind taken over).
function takeoverCredentials(kind: string, c: Json): Json | null {
  const s = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  if (kind === "feishu") {
    if (s(c?.appId) === "" || s(c?.appSecret) === "") return null;
    return { appId: s(c.appId), appSecret: s(c.appSecret), ...(s(c?.domain) !== "" ? { domain: s(c.domain) } : {}), ...(typeof c?.threads === "boolean" ? { threads: c.threads } : {}), ...(typeof c?.directThreads === "boolean" ? { directThreads: c.directThreads } : {}) };
  }
  if (kind === "slack") {
    if (s(c?.botToken) === "" || s(c?.appToken) === "") return null;
    return { botToken: s(c.botToken), appToken: s(c.appToken) };
  }
  return null;
}

/// A connect's move under way, as kept (`moving`); `transferId`: the hand-over's token (none in one kept before it was).
type Moving = { id: string; to: string; ws: string; localsTo: string; transferId?: string; epoch?: number };

/// What a `connect.holds` answer says of a move (`transferId`: the one asked of; host_upkeep connects_move.pion
/// `held_of`): "yes", it holds it; "no", it never took it; "unproven", it holds one of its id and secret but says it did
/// not take it by this hand-over (`verified: false`), which settles nothing. A station from before says no `verified`
/// at all, and a move kept from before has no token to prove: either `holds` alone says it, as it did before.
export function heldOf(a: Json, transferId: string | undefined): "yes" | "no" | "unproven" {
  if (a?.holds !== true) return "no";
  if (a?.verified === true || a?.verified === undefined || transferId === undefined) return "yes";
  return "unproven";
}

const kindOf = (c: Json): string => (typeof c?.kind === "string" ? c.kind : "slack");

export const WorkspaceConnectsLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const { data } = yield* Paths;
    const agents = yield* Agents;
    const bus = yield* Peers;
    const store = yield* Store;
    const config = yield* StationConfig;
    const parts = yield* Parts;
    const mesh = yield* MeshSide;
    const cloud = (yield* ControlPlane).state;
    const clock = yield* Clock.clockWith(Effect.succeed);
    const connects = new WorkspaceConnects({
      data, store, config, bus,
      hub: () => agents.hub,
      here: () => cloud.state?.station ?? "",
      home: () => cloud.home(),
      stations: (ws) => cloud.membership(ws)?.peers ?? [],
      rosters: (f) => cloud.listen(() => f()),
      names: (kind) => agents.nameBooks.get(kind) ?? null,
      connectorHub: (ws) => {
        const client = mesh.hub?.current?.client;
        return client?.carriesConnectors(ws) ? client : null;
      },
      reconcileConnect: async (kind, id) => {
        const platform = agents.connectKinds.get(kind);
        if (platform === undefined) throw new Refused(503, "Wait for the Station to load this connector and retry");
        await platform.reconnect(id);
      },
      selfLoad: () => agents.remote.selfDescribe(),
      sleep: (ms) => Effect.runPromise(Effect.sleep(Duration.millis(ms)).pipe(Effect.provideService(Clock.Clock, clock))),
      connectsReady: () => agents.connectsReady,
      clock,
      // (read as a move asks: the Feishu part is made beside this one, in either order)
      feishuThreads: {
        snapshot: (id) => agents.feishuMoves?.threads.snapshot(id) ?? null,
        import: async (id, snap) => agents.feishuMoves?.threads.importSnapshot(id, snap),
        drop: async (id) => agents.feishuMoves?.threads.drop(id),
        pause: async (id) => agents.feishuMoves?.pause(id),
        resume: async (id) => agents.feishuMoves?.resume(id),
      },
    });
    // (the connects of other stations its chats run on, known before the hub asks for them)
    yield* Effect.promise(() => connects.remote.ready());
    agents.surfaces((id) => connects.remote.surface(id));
    agents.connects(() => connects.remote.connects());
    agents.route((id, event) => connects.receive(id, event));
    agents.connectHeld((ws, kind, own, hubOnly) => connects.heldBy(ws, kind, own, hubOnly));
    agents.workspaceConnects = connects;
    agents.retireConnects = { of: (ws) => connects.ownIn(ws), named: (ws) => connects.namedIn(ws), move: (ws, to) => connects.moveAll(ws, to), takeHeld: (ws) => connects.takeHeld(ws) };
    const routes: Route[] = [
      {
        method: "POST",
        pattern: /^\/*connects\/+([^/]+)\/hub\/(prepare|finish|abort|import)\/*$/,
        handle: async (request, [at, stage]) => {
          if (!manages(request.viewer)) return codedError(403, "Only a workspace owner or admin can move connectors", "station.refused.workspace.managersOnly");
          try {
            const answer = ok(await connects.hubMigration(request.viewer.workspace, segment(at!), stage as "prepare" | "finish" | "abort" | "import", input(request)));
            return { ...answer, headers: { ...answer.headers, "cache-control": "no-store" } };
          } catch (e) {
            if (e instanceof Refused) return error(e.status, e.message);
            return error(503, "The connector move did not complete. Open its current state and retry");
          }
        },
      },
      {
        method: "POST",
        pattern: /^\/*connects\/+([^/]+)\/+move\/*$/,
        handle: async (r, [at]) => {
          try {
            const to = input(r).station;
            if (typeof to !== "string" || to === "") throw new Refused(400, tr(r.lang, "station.connect.moveWhere"));
            const id = segment(at!);
            await connects.move(id, to, r.viewer.workspace, r.lang);
            log.info("admin", "connect moved from the admin page", { connect: id, to, by: r.viewer.email });
            return ok(await agents.overview(r.viewer, r.lang));
          } catch (e) {
            if (e instanceof Refused) return error(e.status, e.message);
            log.error("admin", "admin request failed", { path: r.path, error: (e as Error).message });
            return error(500, (e as Error).message);
          }
        },
      },
    ];
    // (an owner's or admin's alone: they take a connect over, or empty this station of its connects before maintenance)
    const manager = (r: { viewer: { role?: string } }) => {
      if (r.viewer.role !== "owner" && r.viewer.role !== "admin") throw codedRefusal(403, "only the workspace's owners and admins do that", "station.refused.workspace.managersOnly");
    };
    const managed = (what: string, f: (r: Parameters<Route["handle"]>[0]) => Promise<unknown>): Route["handle"] => async (r) => {
      try {
        manager(r);
        return ok(await f(r));
      } catch (e) {
        if (e instanceof Refused) return refusedAnswer(e);
        log.error("admin", `${what} failed`, { path: r.path, error: (e as Error).message });
        return error(500, (e as Error).message);
      }
    };
    routes.push(
      {
        method: "POST",
        pattern: /^\/*connects\/+takeover\/*$/,
        handle: managed("a connect's takeover", async (r) => {
          const i = input(r);
          const done = await connects.takeover(r.viewer.workspace || cloud.home(), i, { id: r.viewer.email, name: r.viewer.name });
          log.info("admin", "connect taken over from the admin page", { connect: done.id, epoch: done.epoch, routed: done.routed, by: r.viewer.email });
          return { ...done, overview: await agents.overview(r.viewer, r.lang) };
        }),
      },
      {
        method: "POST",
        pattern: /^\/*connects\/+drain\/*$/,
        handle: managed("a drain of the connects", async (r) => {
          const to = input(r).to;
          if (typeof to !== "string" || to === "") throw new Refused(400, tr(r.lang, "station.connect.moveWhere"));
          const done = await connects.drain(r.viewer.workspace || cloud.home(), to, r.lang);
          log.info("admin", "connects drained from the admin page", { to, moved: done.moved.length, failed: done.failed.length, by: r.viewer.email });
          return done;
        }),
      },
    );
    parts.routes(routes);
    // (the directory exchanged before the connects connect as the station starts: agents.ts `start`)
    agents.connectsFence = connects.fence().catch((e) => log.warn("connects", "the connect directory not exchanged as the station started", { error: (e as Error).message }));
  }),
);
