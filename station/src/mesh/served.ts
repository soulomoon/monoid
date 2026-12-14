// The reads a device asks that the reader answers itself, not this process (stillfail-pion
// `--serve`): the front hands it each request stream of a route given here (front.ts `route`, client/shell
// `conn.hand`), and it answers as serve.ts and the admin API would, its read in its own snapshot of the database. What
// only this process knows it is told: who each connection's member is, as serve.ts let them in (`viewer`, null once the
// connection is gone or no longer let in), people's names, the words of each language and the floors. It tells this
// process the build each device says (kept as serve.ts keeps it), and gives it what it does not answer itself
// (`fallback`: a read refused for what the pool prepares, a core that does not take every runtime), answered here.
import { sep, join } from "node:path";
import { mkdirSync, rmSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { connect } from "node:net";
import { LANGS, type Lang, langOf, tr } from "../ops/i18n.ts";
import { log } from "../ops/log.ts";
import { threadCommand } from "../sessions/args.ts";
import type { ServedTarget } from "../sessions/hub.ts";
import { wall } from "../ops/fibers.ts";
import { pidAlive } from "../platform/processes.ts";
import { MbProcess } from "../read/mb-reader.ts";
import { COUNTED_FROM, OLDEST_CORE, stationBuild } from "../api/oldest.ts";
import { MOVED_FROM_BUILD } from "../../../shared/moved-from.ts";
import { RUNTIME_KINDS } from "../agents/runtime.ts";
import { READS_PENDING } from "../read/pool.ts";
import { LAST_KNOWN } from "../store/store.ts";
import { codedError, thrownAnswer } from "../api/request.ts";

/// Routes the front may hand directly to a reader: reads, read progress, and sends (which claim with
/// Admin before writing). Other writes need Admin's admission before they reach the store. `*` is a segment.
export const FRONT_ROUTES = [
  "GET /admin/api/chats",
  "GET /admin/api/sessions", "GET /admin/api/sessions/*", "GET /admin/api/sessions/*/timeline",
  "GET /admin/api/threads", "GET /admin/api/threads/*", "GET /admin/api/threads/*/entries", "GET /admin/api/threads/*/letters",
  // (not several of those in one, POST /admin/api/batch: a history brought on in the background is Node's, its reads
  // after every other a person waits on, one at a time, read/pool.ts; here it held one of the two programs for its
  // whole batch, and a person's read waited behind it)
  "GET /admin/api/jobs", "GET /admin/api/jobs/*", "GET /admin/api/jobs/*/log",
  // (a list read again as what changed of it: routes/changed.ts)
  "POST /admin/api/changed/chats", "POST /admin/api/changed/shared", "POST /admin/api/changed/sessions", "POST /admin/api/changed/threads",
  // (what changes, as it changes: made by Node's events, carried and compressed by the program, `relay`)
  "GET /admin/api/events",
  "PUT /admin/api/threads/*/read",
  // (a person's message in words and quotes: written there, delivered by Node; with files or copies Node's: `say`)
  "POST /admin/api/threads/*/messages",
];

/// The full reader capability set also includes these direct writes. Their notification to Node is after
/// the write, too late to refuse a change to a moving chat, so the front leaves them with Admin.
export const SERVED_ROUTES = [
  ...FRONT_ROUTES,
  "PUT /admin/api/threads/*/hidden", "PUT /admin/api/threads/*/muted",
  "PUT /admin/api/threads/*/keep", "DELETE /admin/api/threads/*/keep", "PUT /admin/api/sessions/*/pin", "DELETE /admin/api/sessions/*/pin",
  "POST /admin/api/sessions/*/title", "PUT /admin/api/threads/*/title", "PUT /admin/api/threads/*/dismissed",
];

/// How many of the program answer at once (each one read at a time, as a reader of the pool's).
const SERVERS = 2;
/// A program that ran this long before it ended is started again at once; one that ends sooner backs off exponentially
/// from `SERVED_AGAIN_MS` up to `SERVED_BACKOFF_MAX_MS` so a flapping worker does not spin.
export const SERVED_STEADY_MS = 5_000;
export const SERVED_AGAIN_MS = 1_000;
export const SERVED_BACKOFF_MAX_MS = 30_000;
/// End-to-end Unix-socket liveness watchdog timing: probe each live worker every `SERVED_PROBE_EVERY_MS` with a
/// `SERVED_PROBE_TIMEOUT_MS` deadline. On the first miss, take the worker off routes immediately (preventing false
/// restarts during a brief heavy read) and confirm `SERVED_CONFIRM_MS` later; on a second consecutive miss, terminate
/// (escalating to SIGKILL after `SERVED_KILL_MS`) and replace on a fresh generation socket path.
export const SERVED_PROBE_EVERY_MS = 15_000;
export const SERVED_PROBE_TIMEOUT_MS = 5_000;
export const SERVED_CONFIRM_MS = 5_000;
export const SERVED_KILL_MS = 3_000;
/// How long the programs are given to listen as the station starts: its connections are taken only after (mesh.ts).
const SERVED_LISTEN_MS = 15_000;

const PIPE_ACK = 0xffff_fffc;
const PIPE_END = 0xffff_fffe;
const HEAD_KIND_PROBE = 5;

const PROBE_ACK_FRAME = (() => {
  const b = Buffer.alloc(25);
  b[16] = HEAD_KIND_PROBE;
  return b;
})();

const PROBE_LEGACY_FRAME = (() => {
  const b = Buffer.alloc(29);
  b.writeUInt32BE(PIPE_END, 25);
  return b;
})();

/// Minimal socket surface used by `probeUnixServe` so unit tests can drive deterministic fake sockets.
export type ProbeSocket = {
  once(event: "error", listener: (err: Error) => void): unknown;
  once(event: "connect", listener: () => void): unknown;
  once(event: "end", listener: () => void): unknown;
  once(event: "close", listener: (hadError: boolean) => void): unknown;
  on(event: "data", listener: (chunk: Buffer) => void): unknown;
  write(chunk: Buffer): unknown;
  end(chunk: Buffer): unknown;
  resume(): unknown;
  destroy(): unknown;
};

/// End-to-end liveness probe over the worker's own Unix listening socket: verifies `accept` + `read` + `write` +
/// event-loop progress (unlike a stdin ping, which still replies when `tcp.accept` is lost).
export function probeUnixServe(
  path: string,
  ack: boolean,
  timeoutMs: number,
  after: (ms: number, f: () => void) => () => void = wall.after,
  dial: (path: string) => ProbeSocket = (p) => connect(p),
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const socket = dial(path);
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      stop();
      socket.destroy();
      resolve(ok);
    };
    const stop = after(timeoutMs, () => finish(false)); // timer: deadline on --serve Unix socket liveness probe
    let got: Buffer = Buffer.alloc(0);
    socket.once("error", () => finish(false));
    socket.once("connect", () => {
      if (settled) return;
      if (ack) {
        socket.write(PROBE_ACK_FRAME);
      } else {
        socket.end(PROBE_LEGACY_FRAME);
      }
    });
    if (ack) {
      socket.on("data", (chunk: Buffer) => {
        if (settled) return;
        got = got.length === 0 ? chunk : Buffer.concat([got, chunk]);
        if (got.length >= 4) finish(got.readUInt32BE(0) === PIPE_ACK);
      });
      socket.once("close", () => finish(false));
    } else {
      socket.resume();
      socket.once("end", () => finish(true));
      socket.once("close", (hadError) => finish(!hadError));
    }
  });
}

/// What a request given back is answered with.
export type Handled = { status: number; headers: Record<string, string>; body: Buffer };

/// A program answering (an MbProcess; a test's own).
export type ServingProcess = {
  on(event: "message", f: (said: any) => void): unknown;
  on(event: "error", f: (error: Error) => void): unknown;
  on(event: "exit", f: (code: number) => void): unknown;
  postMessage(message: unknown): void;
  terminate(): Promise<number>;
  kill?(): void;
};

/// `ready`: listening, so eligible for routing (`onRoutes`) unless `quarantined`.
/// `ack`: worker announced `ack: true` (supports `PIPE_ACK` on stream kind 4 and probe kind 5).
/// `quarantined`: missed a liveness probe; taken off routes pending confirmation probe.
/// `ended`: its process exited.
type Server = {
  slot: number;
  process: ServingProcess;
  path: string;
  listening: Promise<void>;
  startedAt: number;
  ready: boolean;
  ack: boolean;
  quarantined: boolean;
  probing: boolean;
  healthyProbes: number;
  ended: boolean;
  restarting: boolean;
  stopProbe?: () => void;
  stopKill?: () => void;
};

/// What a test gives in place of the programs and the machine's time, or an async binary resolver for restarts.
export type ServedWith = {
  spawn?: (binary: string, args: string[]) => ServingProcess;
  now?: () => number;
  after?: (ms: number, f: () => void) => () => void;
  probe?: (path: string, ack: boolean, timeoutMs: number) => Promise<boolean>;
  resolveBinary?: () => Promise<string>;
};

export class Served {
  #binary: string;
  readonly #resolveBinary: (() => Promise<string>) | undefined;
  readonly #data: string;
  readonly #answer: (viewer: any, head: any, body: Buffer) => Promise<Handled>;
  readonly #stream: ((viewer: any, head: any, body: Buffer) => Promise<{ status: number; headers: Record<string, string>; body: Buffer | AsyncIterable<Buffer> }>) | undefined;
  /// The answers made as they come for each program, by its request's number: what lets each go when it stops.
  readonly #streaming = new Map<ServingProcess, Map<number, () => void>>();
  readonly #built: (viewer: any, build: number | null) => void;
  #servers: Server[] = [];
  /// Monotonic generation counter for unique worker socket paths (`serve-<pid>-<slot>-<gen>.sock`).
  #gen = 0;
  /// Consecutive rapid-exit / wedge failure count per slot for exponential restart backoff.
  readonly #streak: number[] = Array(SERVERS).fill(0);
  /// What each connection's program is told of it, as said last (said again only as it changes).
  readonly #told = new Map<number, string>();
  readonly #names = new Map<string, string>();
  #closed = false;
  /// Past `start`: a program that ends, misses probes, or listens again changes the routes (`onRoutes`).
  #started = false;
  readonly #spawn: (binary: string, args: string[]) => ServingProcess;
  readonly #now: () => number;
  readonly #after: (ms: number, f: () => void) => () => void;
  readonly #probe: ((path: string, ack: boolean, timeoutMs: number) => Promise<boolean>) | undefined;
  /// The sockets of the healthy listening programs now (and whether all support accept-ack), said each time that
  /// changes after `start`: the front updates live routes across existing and new connections (mesh.ts, front.ts `route`).
  onRoutes: ((paths: string[], ack: boolean) => void) | undefined;
  /// A person's message the program writes: claimed before (the key's first answer, the timestamp), told once written
  /// (admin.ts `claimSay`, `saidElsewhere`).
  says: {
    claim(viewer: any, path: string, key: string | null, lang: Lang): Promise<{ kept: Handled } | { refused: Handled } | { ts: string; settle: (answer: Handled | null) => void }>;
    said(thread: number, n: number, text: string, row: Record<string, unknown>, targets?: ServedTarget[]): void;
  } | undefined;
  /// What settles each claim's key once its answer is here, by its program and the claim's number (each program numbers
  /// its own from 0).
  readonly #claims = new Map<ServingProcess, Map<number, (answer: Handled | null) => void>>();
  /// What the program wrote (a device's marks), told the store's followers (store.ts `told`); `titled`, the chats it
  /// named by hand (store.ts `retitled`).
  changed: ((changes: any[], titled: number[]) => void) | undefined;

  /// `answer`: a request of a connection's member given back, answered as serve.ts answers one; `built`: the build a
  /// connection's device says.
  /// `stream`: one answered as it comes (GET /events), its body's pieces given the program as they are made.
  constructor(binary: string, data: string, answer: (viewer: any, head: any, body: Buffer) => Promise<Handled>, built: (viewer: any, build: number | null) => void,
    stream?: (viewer: any, head: any, body: Buffer) => Promise<{ status: number; headers: Record<string, string>; body: Buffer | AsyncIterable<Buffer> }>,
    given: ServedWith = {}) {
    this.#spawn = given.spawn ?? ((bin, args) => new MbProcess(bin, args));
    this.#now = given.now ?? wall.now;
    this.#after = given.after ?? wall.after;
    this.#probe = given.probe ?? (given.spawn === undefined ? (path, ack, timeoutMs) => probeUnixServe(path, ack, timeoutMs, this.#after) : undefined);
    this.#binary = binary;
    this.#resolveBinary = given.resolveBinary;
    this.#data = data;
    this.#answer = answer;
    this.#built = built;
    this.#stream = stream;
  }

  /// Where the programs listen, once each listened or ended, or `SERVED_LISTEN_MS` passed: those that listen by then,
  /// the rest put on the routes as they listen (`onRoutes`). One that neither listened nor ended in that time is ended
  /// (and started again as one that ended). None listening fails it: this process answers every request till one does.
  async start(): Promise<string[]> {
    void this.#sweepStaleSockets();
    for (let i = 0; i < SERVERS; i++) this.#servers.push(this.#start(i));
    let stop = () => {};
    const late = new Promise<void>((resolve) => (stop = this.#after(SERVED_LISTEN_MS, resolve))); // timer: a deadline on child processes starting
    await Promise.race([Promise.allSettled(this.#servers.map((s) => s.listening)), late]).finally(stop);
    this.#started = true;
    for (const s of this.#servers) {
      if (!s.ready && !s.ended) {
        log.warn("served", "a serving program did not listen in time; ending it", { path: s.path });
        this.#terminateWedged(s);
      }
    }
    const live = this.#livePaths();
    if (live.length === 0) throw new Error("no serving program listens");
    return live;
  }

  /// Whether every currently live routed worker announced accept-ack support (`ack: true`).
  routesAck(): boolean {
    const live = this.#servers.filter((s) => s.ready && !s.quarantined && !s.ended);
    return live.length > 0 && live.every((s) => s.ack);
  }

  /// The sockets of the healthy programs listening now.
  #livePaths(): string[] {
    return this.#servers.filter((s) => s.ready && !s.quarantined && !s.ended).map((s) => s.path);
  }

  #notifyRoutes() {
    if (this.#started && !this.#closed) this.onRoutes?.(this.#livePaths(), this.routesAck());
  }

  async #sweepStaleSockets(): Promise<void> {
    const dir = join(this.#data, "run");
    const names = await readdir(dir).catch(() => [] as string[]);
    for (const name of names) {
      const m = /^serve-(\d+)-\d+(?:-\d+)?\.sock$/.exec(name);
      if (!m) continue;
      const pid = Number(m[1]);
      if (pid === process.pid || pidAlive(pid)) continue;
      await rm(join(dir, name), { force: true }).catch(() => {});
    }
  }

  #scheduleProbe(server: Server, delayMs: number) {
    if (this.#probe === undefined || this.#closed || server.ended || server.restarting) return;
    server.stopProbe?.();
    server.stopProbe = this.#after(delayMs, () => void this.#probeServer(server)); // timer: heartbeat, end-to-end Unix socket accept check on --serve worker
  }

  async #probeServer(server: Server) {
    if (this.#probe === undefined || this.#closed || server.ended || server.restarting || server.probing || !server.ready) return;
    server.stopProbe = undefined;
    server.probing = true;
    let ok = false;
    try {
      ok = await this.#probe(server.path, server.ack, SERVED_PROBE_TIMEOUT_MS);
    } catch {
      ok = false;
    }
    server.probing = false;
    if (this.#closed || server.ended || server.restarting) return;
    if (ok) {
      server.healthyProbes++;
      if (server.quarantined) {
        server.quarantined = false;
        log.info("served", "a serving program answered probe again; restoring it to routes", { path: server.path });
        this.#notifyRoutes();
      }
      this.#scheduleProbe(server, SERVED_PROBE_EVERY_MS);
      return;
    }
    if (!server.quarantined) {
      server.quarantined = true;
      log.warn("served", "a serving program missed liveness probe; taking it off routes", { path: server.path });
      this.#notifyRoutes();
      this.#scheduleProbe(server, SERVED_CONFIRM_MS);
      return;
    }
    server.restarting = true;
    log.warn("served", "a serving program stopped accepting; terminating and restarting it", { path: server.path });
    this.#terminateWedged(server);
  }

  #terminateWedged(server: Server) {
    server.stopProbe?.();
    server.stopProbe = undefined;
    void rm(server.path, { force: true }).catch(() => {});
    if (!server.ended) {
      server.stopKill?.();
      server.stopKill = this.#after(SERVED_KILL_MS, () => {
        server.stopKill = undefined;
        if (!server.ended) {
          log.warn("served", "a wedged serving program ignored terminate; sending SIGKILL", { path: server.path });
          server.process.kill?.();
        }
      }); // timer: deadline to escalate SIGTERM to SIGKILL on a wedged serving worker
      void server.process.terminate().catch(() => {});
    }
  }

  #start(i: number, binary = this.#binary): Server {
    // Unique path per generation so a dying/wedged worker cannot race on the same Unix socket with its replacement,
    // and client/shell's per-path cooldown resets immediately when conn.routes swaps in the new path.
    const path = join(this.#data, "run", `serve-${process.pid}-${i}-${++this.#gen}.sock`);
    mkdirSync(join(this.#data, "run"), { recursive: true }); // sync: one step before the program listens there
    rmSync(path, { force: true }); // sync: one step before the program listens there
    const child = this.#spawn(binary, ["--data", this.#data, "--sep", sep, "--serve", path]);
    let listened = () => {};
    let failed = (_: Error) => {};
    const listening = new Promise<void>((resolve, reject) => ((listened = resolve), (failed = reject)));
    // (`start` waits on it; one started again later, nothing)
    listening.catch(() => {});
    const server: Server = {
      slot: i,
      process: child,
      path,
      listening,
      startedAt: this.#now(),
      ready: false,
      ack: false,
      quarantined: false,
      probing: false,
      healthyProbes: 0,
      ended: false,
      restarting: false,
    };
    child.on("message", (said: any) => {
      if (typeof said?.listening === "string") {
        this.#settle(server);
        server.ready = true;
        server.ack = said.ack === true;
        server.quarantined = false;
        listened();
        this.#notifyRoutes();
        this.#scheduleProbe(server, SERVED_PROBE_EVERY_MS);
      } else if (said?.build !== undefined) {
        const viewer = this.#viewerOf(Number(said.build.conn));
        if (viewer !== null) this.#built(viewer, typeof said.build.build === "number" ? said.build.build : null);
      }
      else if (typeof said?.fallback === "number") void (said.stream === true ? this.#relay(server, said) : this.#fallback(server, said));
      else if (Array.isArray(said?.changes)) this.changed?.(said.changes, Array.isArray(said.titled) ? said.titled : []);
      else if (typeof said?.claim === "number") void this.#claim(server, said);
      else if (said?.said !== undefined) this.#said(server, said);
      else if (typeof said?.stop === "number") this.#streaming.get(child)?.get(said.stop)?.();
      // (a read the program took long on, said as the readers' are: `waitedMs` from the host having the whole request)
      else if (said?.slow !== null && typeof said?.slow === "object") log.warn("readers", "a read went slowly", { mode: "serve", ...said.slow });
    });
    child.on("error", (error: Error) => log.warn("served", "a serving program failed", { error: error.message }));
    child.on("exit", (code: number) => {
      server.stopProbe?.();
      server.stopProbe = undefined;
      server.stopKill?.();
      server.stopKill = undefined;
      void rm(server.path, { force: true }).catch(() => {});
      // (what it was given as it came goes with it, and a message it claimed and did not say written is not)
      for (const stop of this.#streaming.get(child)?.values() ?? []) stop();
      this.#streaming.delete(child);
      const claims = this.#claims.get(child);
      this.#claims.delete(child);
      for (const settle of claims?.values() ?? []) settle(null);
      this.#queued.delete(server);
      const wasRouted = server.ready && !server.quarantined;
      server.ready = false;
      server.quarantined = false;
      server.ended = true;
      failed(new Error(`a serving program ended (${code})`));
      if (this.#closed) return;
      const at = this.#servers.indexOf(server);
      if (at < 0) return;
      // Off the routes immediately across existing and new connections, till the replacement listens.
      if (this.#started && (wasRouted || !server.restarting)) this.#notifyRoutes();
      const restartWith = (nextBinary?: string) => {
        if (this.#closed || this.#servers[at] !== server) return;
        try {
          if (nextBinary !== undefined) this.#binary = nextBinary;
          this.#servers[at] = this.#start(i, nextBinary ?? this.#binary);
        } catch (err) {
          if (this.#closed || this.#servers[at] !== server) return;
          log.warn("served", "starting serving program failed; retrying after backoff", {
            error: err instanceof Error ? err.message : String(err),
          });
          this.#after(SERVED_AGAIN_MS, again); // timer: a retry after a failure, with a backoff
        }
      };
      const again = () => {
        if (this.#closed || this.#servers[at] !== server) return;
        if (this.#resolveBinary === undefined) {
          restartWith();
          return;
        }
        void this.#resolveBinary().then(
          (nextBinary) => restartWith(nextBinary),
          (err) => {
            if (this.#closed || this.#servers[at] !== server) return;
            log.warn("served", "resolving serving binary failed; retrying after backoff", {
              error: err instanceof Error ? err.message : String(err),
            });
            this.#after(SERVED_AGAIN_MS, again); // timer: a retry after a failure, with a backoff
          },
        );
      };
      const ranMs = this.#now() - server.startedAt;
      const steady = ranMs >= SERVED_STEADY_MS && (!server.restarting || server.healthyProbes > 0);
      if (steady) {
        this.#streak[i] = 0;
        log.warn("served", "a serving program ended; starting it again", { code });
        again();
      } else {
        const streak = (this.#streak[i] = (this.#streak[i] ?? 0) + 1);
        const delayMs = Math.min(SERVED_AGAIN_MS * (1 << (streak - 1)), SERVED_BACKOFF_MAX_MS);
        log.warn("served", "a serving program ended soon after it started; starting it again after backoff", { code, delayMs, streak });
        this.#after(delayMs, again); // timer: a retry after a failure, with exponential backoff
      }
    });
    return server;
  }

  /// A program that listens told all it is to know.
  #settle(server: Server) {
    const words = Object.fromEntries(LANGS.map((lang) => [lang, {
      // (a device's reads say no words: the client says them, read/pool.ts `WORDED`; what it is refused writing is said)
      updateApp: tr(lang, "station.admin.updateApp"), badN: tr(lang, "station.admin.badN"),
      postOnlyStillfail: tr(lang, "station.admin.postOnlyStillfail"), emptyMessage: tr(lang, "station.admin.emptyMessage"),
      tooManyQuotes: tr(lang, "station.admin.tooManyQuotes"),
      renameOnlyStillfail: tr(lang, "station.admin.renameOnlyStillfail"), nothingWaiting: tr(lang, "station.admin.nothingWaiting"), updateClientForOption: tr(lang, "station.admin.updateClientForOption"),
      // (a write to a chat handed to another station: seen.ts `went`)
      movedThere: tr(lang, "station.move.movedThere"),
    }]));
    server.process.postMessage({
      set: { lastKnown: LAST_KNOWN, words, oldestCore: OLDEST_CORE, countedFrom: COUNTED_FROM, movedFromBuild: MOVED_FROM_BUILD, build: stationBuild(), runtimes: RUNTIME_KINDS, pending: READS_PENDING },
      wall: wall.now(),
    });
    if (this.#names.size > 0) server.process.postMessage({ names: [...this.#names] });
    for (const told of this.#told.values()) server.process.postMessage(JSON.parse(told));
  }

  /// Who connection `conn`'s member is now (null: gone, or no longer let in), whether its workspace's chain moved, and
  /// the build under which a core is too old there (serve.ts `movedFloor`; null: none). A program from before `floor`
  /// goes by `moved` alone, under MOVED_FROM_BUILD.
  viewer(conn: number, viewer: { email: string; name?: string } | null, moved = false, floor: number | null = null) {
    if (viewer !== null && viewer.name !== undefined && viewer.name !== "" && this.#names.get(viewer.email) !== viewer.name) {
      this.#names.set(viewer.email, viewer.name);
      this.#tell({ names: [[viewer.email, viewer.name]] });
    }
    const told = JSON.stringify({ viewer: { conn, viewer, moved, floor } });
    if (this.#told.get(conn) === told) return;
    if (viewer === null) this.#told.delete(conn);
    else this.#told.set(conn, told);
    this.#tell({ ...JSON.parse(told), wall: wall.now() });
  }

  /// Connection `conn`'s member as told last; null for none.
  #viewerOf(conn: number): any {
    const told = this.#told.get(conn);
    return told === undefined ? null : JSON.parse(told).viewer.viewer;
  }

  #tell(said: unknown) {
    for (const s of this.#servers) s.process.postMessage(said);
  }

  async #fallback(server: Server, said: { fallback: number; conn: number; head: any; body?: string }) {
    let handled: Handled;
    try {
      const viewer = this.#viewerOf(Number(said.conn));
      handled = viewer === null ? { status: 502, headers: { "content-type": "application/json" }, body: Buffer.from('{"error":"the connection is gone"}') }
        : await this.#answer(viewer, said.head, Buffer.from(said.body ?? ""));
    } catch (e) {
      // (a 500 with its words, as before codes, and the code the error carries, if any)
      handled = { status: 500, headers: { "content-type": "application/json" }, body: thrownAnswer(e, 500).body as Buffer };
    }
    server.process.postMessage({ answered: said.fallback, status: handled.status, headers: handled.headers, text: handled.body.toString() });
  }

  /// A request the program writes as it comes (`stream`: GET /events): its head, then each piece, then its end.
  async #relay(server: Server, said: { fallback: number; conn: number; head: any; body?: string }) {
    const n = said.fallback;
    const viewer = this.#viewerOf(Number(said.conn));
    const post = (m: unknown) => server.process.postMessage(m);
    let answer;
    try {
      if (viewer === null || this.#stream === undefined) throw new Error("the connection is gone");
      answer = await this.#stream(viewer, said.head, Buffer.from(said.body ?? ""));
    } catch (e) {
      post({ answered: n, status: 500, headers: { "content-type": "application/json" } });
      post({ chunk: n, text: (thrownAnswer(e, 500).body as Buffer).toString() });
      return post({ done: n });
    }
    post({ answered: n, status: answer.status, headers: answer.headers });
    if (Buffer.isBuffer(answer.body)) {
      if (answer.body.length > 0) post({ chunk: n, text: answer.body.toString() });
      return post({ done: n });
    }
    // A body that is told as it is made (api/events.ts `relay`): each piece given here at once, one told several streams
    // of this program at once given it once (`#tell`).
    const relay = (answer.body as { relay?: (send: (text: string) => void, ended: () => void) => void }).relay;
    if (relay !== undefined) {
      let streams = this.#streaming.get(server.process);
      if (streams === undefined) this.#streaming.set(server.process, (streams = new Map()));
      const body = answer.body as AsyncIterableIterator<Buffer>;
      let over = false;
      streams.set(n, () => {
        over = true;
        void body.return?.();
      });
      relay.call(answer.body, (text) => this.#piece(server, n, text), () => {
        streams!.delete(n);
        if (!over) this.#piece(server, n, null);
      });
      return;
    }
    const pieces = answer.body[Symbol.asyncIterator]();
    let streams = this.#streaming.get(server.process);
    if (streams === undefined) this.#streaming.set(server.process, (streams = new Map()));
    let stopped = false;
    streams.set(n, () => {
      stopped = true;
      void pieces.return?.();
    });
    try {
      for (;;) {
        const next = await pieces.next();
        if (next.done || stopped) break;
        post({ chunk: n, text: Buffer.from(next.value).toString() });
      }
    } finally {
      streams.delete(n);
      if (!stopped) post({ done: n });
    }
  }

  /// What is to be told each program, in order, till the turn ends: identical pieces sent to distinct streams in the
  /// same turn coalesce into one `{ pieces, to }` write (preserving strict per-stream order whenever a stream gets
  /// more than one piece in the turn); `null`, a stream's end.
  readonly #queued = new Map<Server, { items: { text: string | null; to: number[] }[]; byText: Map<string, { text: string | null; to: number[] }>; seen: Set<number> }>();

  #piece(server: Server, n: number, text: string | null) {
    let batch = this.#queued.get(server);
    if (batch === undefined) {
      this.#queued.set(server, (batch = { items: [], byText: new Map(), seen: new Set() }));
      queueMicrotask(() => {
        this.#queued.delete(server);
        for (const p of batch!.items) {
          if (p.text === null) for (const k of p.to) server.process.postMessage({ done: k });
          else if (p.to.length === 1) server.process.postMessage({ chunk: p.to[0], text: p.text });
          else server.process.postMessage({ pieces: p.text, to: p.to });
        }
      });
    }
    if (text !== null && !batch.seen.has(n)) {
      const existing = batch.byText.get(text);
      if (existing !== undefined) {
        existing.to.push(n);
        batch.seen.add(n);
        return;
      }
      const entry = { text, to: [n] };
      batch.items.push(entry);
      batch.byText.set(text, entry);
      batch.seen.add(n);
      return;
    }
    const last = batch.items.at(-1);
    if (last !== undefined && last.text === text && text !== null) last.to.push(n);
    else batch.items.push({ text, to: [n] });
    batch.seen.add(n);
  }

  async #claim(server: Server, said: { claim: number; conn: number; path: string; key?: string | null; lang?: string; enqueue?: boolean; candidate?: string }) {
    const n = said.claim;
    const viewer = this.#viewerOf(Number(said.conn));
    const give = (m: Record<string, unknown>) => server.process.postMessage({ claimed: n, ...m });
    const text = (h: Handled) => ({ status: h.status, headers: h.headers, text: h.body.toString() });
    if (viewer === null || this.says === undefined) return give({ refused: text(codedError(503, "station starting", "station.refused.station.starting") as Handled) });
    try {
      const got = await this.says.claim(viewer, said.path, said.key ?? null, langOf(said.lang));
      if ("kept" in got) return give({ kept: text(got.kept) });
      if ("refused" in got) return give({ refused: text(got.refused) });
      // (its program ended meanwhile: nobody is to say it written)
      if (server.ended) return got.settle(null);
      let claims = this.#claims.get(server.process);
      if (claims === undefined) this.#claims.set(server.process, (claims = new Map()));
      claims.set(n, got.settle);
      try {
        // Older programs send no candidate, even for commands. They leave delivery to Node.
        give(said.enqueue ? { ts: got.ts, command: threadCommand(said.candidate ?? "") !== null } : { ts: got.ts });
      } catch (e) {
        claims.delete(n);
        got.settle(null);
        throw e;
      }
    } catch (e) {
      give({ refused: { status: 500, headers: { "content-type": "application/json" }, text: (thrownAnswer(e, 500).body as Buffer).toString() } });
    }
  }

  #said(server: Server, said: { said: { thread: number; n: number; text: string; row: Record<string, unknown>; targets?: ServedTarget[] } | null; of: number; answer?: { status: number; headers: Record<string, string>; text: string } }) {
    const claims = this.#claims.get(server.process);
    const settle = claims?.get(said.of);
    if (!settle) return;
    claims!.delete(said.of);
    // Keep the committed answer even if a listener fails or the program exits during notification.
    settle(said.answer === undefined ? null : { status: said.answer.status, headers: said.answer.headers, body: Buffer.from(said.answer.text) });
    if (said.said === null) return;
    const { thread, n, text, row, targets } = said.said;
    try {
      this.says?.said(thread, n, text, row, targets);
    } catch {
      log.warn("served", "could not notify the station of a saved message", { thread, n });
    }
  }

  async close() {
    this.#closed = true;
    await Promise.all(
      this.#servers.map((s) => {
        s.stopProbe?.();
        s.stopProbe = undefined;
        s.stopKill?.();
        s.stopKill = undefined;
        if (s.ended) return Promise.resolve();
        let stopKill = () => {};
        stopKill = this.#after(SERVED_KILL_MS, () => {
          if (!s.ended) s.process.kill?.();
        }); // timer: deadline to escalate SIGTERM to SIGKILL on shutdown
        return s.process.terminate().finally(stopKill);
      }),
    );
    for (const s of this.#servers) rmSync(s.path, { force: true }); // sync: the station stopping
  }
}
