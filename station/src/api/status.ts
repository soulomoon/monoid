// The local status: what the station is doing, in a summary for a program on this machine (a status display, the
// Monoid Machine's monoid-agent, which shows it as the machine's state): whether it is enrolled, how many agents are at
// work and how many there are, whether one waits for a person, and the tasks behind those numbers. It is this
// machine's alone, on a Unix socket in the data directory, <data>/run/status.sock (mode 0600, the station's user and
// root), never a port: it says chats' titles and what an agent asks of a person.
//
//   GET /v1/status          the status now (LocalStatus, JSON)
//   GET /v1/status?watch=1  a stream of them (NDJSON): one now, then one each time it changes (a session's turn
//                           starts or ends, the station joins or leaves its workspace), a burst said once
//   GET /healthz            200 once the station serves
//   GET /v1/pool/state      what it lends or borrows of an account pool across workspaces (share/pool.ts), never a
//                           credential
//   PUT /v1/pool/config     the pool's desired state, as the machine's agent puts it: taken whole and idempotent by
//                           its `revision`, answered with the state; 400 for one not of its shape (no field the
//                           contract does not name, so no credential is ever taken in); its `login`, the console's
//                           sign-in on a pool station as it wants it now (share/pool-login.ts)
//   POST   /v1/pool/logins          a pool station's subscription signed in from its console (share/pool-login.ts): a
//                                   new account of a runtime or a profile again, by the console's id, answered with
//                                   what a person needs of it in their browser (never a credential); 409 off a pool
//   GET    /v1/pool/logins/:id      that sign-in now
//   POST   /v1/pool/logins/:id/code a code or project the person pasted, typed in once by its `seq`
//   DELETE /v1/pool/logins/:id      that sign-in ended, its home removed
//   GET    /v1/bootstrap            one-shot declarative local bootstrap state (updates/bootstrap.ts)
//   PUT    /v1/bootstrap            apply one-shot local bootstrap (acceptAutoChats + default runtimes) by revision
//
// `curl --unix-socket "$STILLFAIL_DATA/run/status.sock" http://station/v1/status` reads it.
import type { Duplex } from "node:stream";
import { servePoolBrowser } from "../browser/pool-browser-stream.ts";
import { POOL_BROWSER_UPGRADE, poolBrowserUpgrade } from "../browser/pool-browser-wire.ts";
import { chmod, mkdir, rename, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { Fibers } from "../ops/fibers.ts";
import { log } from "../ops/log.ts";
import { platform } from "../platform/index.ts";
import { version } from "../ops/version.ts";
import type { FrontLink } from "../ops/health.ts";
import { AgentsSide, ControlPlane, MeshNative, Paths, Store } from "../services.ts";
import { parsePoolConfig, type PoolConfig, PoolConfigError, PoolNotKept } from "../share/pool.ts";
import { parsePoolLoginCode, parsePoolLoginStart, POOL_NOT_POOL, PoolLoginRefused, type PoolLogins } from "../share/pool-login.ts";
import { BOOTSTRAP_BODY_MOST, BootstrapError, BootstrapManager, type BootstrapRequest, type BootstrapSide, parseBootstrapRequest } from "../updates/bootstrap.ts";

/// Where the socket is.
export const statusSocket = (data: string) => join(data, "run", "status.sock");

/// How far back a turn that asked for a person is looked at: one waiting longer than this is not counted (a reader
/// shows "needs you" while someone can still answer, not for a chat forgotten weeks ago).
export const WAITING_DAYS = 7;
/// The most tasks said (the counts are of all).
export const TASKS_MOST = 50;
/// A burst of changes is said once, this long after its first (timer: debounce).
export const SETTLE_MS = 500;

export type StatusTask = {
  /// The session's key: what the app and the admin API name it by.
  session: string;
  title: string | null;
  /// `working`: a turn is running; `waiting`: its last turn asked for a person and nobody has answered.
  state: "working" | "waiting";
  /// When it started working (its turn), or when it began to wait: ms since the epoch.
  since: number | null;
  /// What it asks of a person, in its words (`waiting` only).
  need: string | null;
};

export type LocalStatus = {
  version: string;
  /// In a workspace of the control plane at `origin` (cloud.json), and not removed from it.
  enrolled: boolean;
  origin: string | null;
  workspace: string | null;
  workspaceName: string | null;
  station: string | null;
  /// Whether it hears its control plane now.
  reached: boolean;
  agents: {
    /// Agents in a turn now.
    busy: number;
    /// Agents whose process is up, waiting for their next turn.
    warm: number;
    /// The agents there are now: at work, warm, or waiting for a person (each once).
    total: number;
  };
  /// Agents waiting for a person.
  waiting: number;
  /// The working ones first, then the waiting, each the latest first; at most TASKS_MOST.
  tasks: StatusTask[];
  /// How its process reaches devices and the cloud (ops/health.ts): its endpoint bound by itself, linked to the front,
  /// or linking to it again (devices cannot reach it meanwhile); whether it hears the cloud. Absent from a station from
  /// before it said it.
  health?: { front: FrontLink; presenceOnline: boolean };
};

/// What the status is made of: the control plane's state, the running sessions (the store's `running`), each live
/// process's state (the hub's: `running` or `warm`), and the sessions waiting for a person.
export type StatusInput = {
  version: string;
  cloud: { origin?: string; workspace?: string; workspace_name?: string; station?: string; removed_at?: number } | null;
  reached: boolean;
  running: { key: string; title: string | null; since: number | null }[];
  processes: Map<string, string>;
  waiting: { key: string; title: string | null; need: string | null; endedAt: number }[];
  health?: { front: FrontLink; presenceOnline: boolean };
};

export function statusOf(i: StatusInput): LocalStatus {
  const c = i.cloud;
  const enrolled = c !== null && !!c.workspace && c.removed_at === undefined;
  const busyKeys = new Set(i.running.map((r) => r.key));
  for (const [key, state] of i.processes) if (state === "running") busyKeys.add(key);
  const warmKeys = [...i.processes].filter(([key, state]) => state === "warm" && !busyKeys.has(key)).map(([key]) => key);
  // One that is at work again is not waiting, whatever its last turn said.
  const waiting = i.waiting.filter((w) => !busyKeys.has(w.key));
  const all = new Set([...busyKeys, ...warmKeys, ...waiting.map((w) => w.key)]);
  const working: StatusTask[] = [...i.running]
    .sort((a, b) => (b.since ?? 0) - (a.since ?? 0))
    .map((r) => ({ session: r.key, title: r.title, state: "working", since: r.since, need: null }));
  // A process in a turn the store does not say runs yet (a moment between them): counted, said without a title.
  for (const key of busyKeys) if (!i.running.some((r) => r.key === key)) working.push({ session: key, title: null, state: "working", since: null, need: null });
  const waits: StatusTask[] = waiting.map((w) => ({ session: w.key, title: w.title, state: "waiting", since: w.endedAt, need: w.need }));
  return {
    version: i.version,
    enrolled,
    origin: c?.origin || null,
    workspace: c?.workspace || null,
    workspaceName: c?.workspace_name || null,
    station: c?.station || null,
    reached: i.reached,
    agents: { busy: busyKeys.size, warm: warmKeys.length, total: all.size },
    waiting: waiting.length,
    tasks: [...working, ...waits].slice(0, TASKS_MOST),
    ...(i.health ? { health: i.health } : {}),
  };
}

/// What a request on the socket is answered: the status, a stream of it, the account pool's state or config, or
/// nothing.
export type StatusRoute = "status" | "watch" | "health" | "poolState" | "poolConfig" | "poolLogin" | "bootstrapGet" | "bootstrapPut" | null;
export function routeOf(method: string | undefined, url: string | undefined): StatusRoute {
  const u = new URL(url ?? "/", "http://station");
  if (method === "PUT" && u.pathname === "/v1/pool/config") return "poolConfig";
  if (method === "PUT" && u.pathname === "/v1/bootstrap") return "bootstrapPut";
  if (poolLoginOf(method, u.pathname) !== null) return "poolLogin";
  if (method !== "GET") return null;
  if (u.pathname === "/v1/pool/state") return "poolState";
  if (u.pathname === "/v1/bootstrap") return "bootstrapGet";
  if (u.pathname === "/healthz") return "health";
  if (u.pathname !== "/v1/status") return null;
  const watch = u.searchParams.get("watch");
  return watch !== null && watch !== "0" && watch !== "false" ? "watch" : "status";
}

/// A pool sign-in's request: which, and of which id (none: a new one).
export type PoolLoginAsk = { kind: "start" } | { kind: "get" | "code" | "cancel" | "browser" | "stream"; id: string };
export function poolLoginOf(method: string | undefined, pathname: string): PoolLoginAsk | null {
  if (pathname === "/v1/pool/logins") return method === "POST" ? { kind: "start" } : null;
  if (!pathname.startsWith("/v1/pool/logins/")) return null;
  const parts = pathname.slice("/v1/pool/logins/".length).split("/");
  let id: string;
  try {
    id = decodeURIComponent(parts[0]!);
  } catch {
    return null;
  }
  if (id === "") return null;
  if (parts.length === 1 && method === "GET") return { kind: "get", id };
  if (parts.length === 1 && method === "DELETE") return { kind: "cancel", id };
  if (parts.length === 2 && parts[1] === "code" && method === "POST") return { kind: "code", id };
  if (parts[1] === "browser") {
    if (parts.length === 2 && method === "POST") return { kind: "browser", id };
    if (parts.length === 3 && parts[2] === "stream" && method === "GET") return { kind: "stream", id };
  }
  return null;
}

/// The account pool's side of the socket (share/index.ts `poolState`, `putPoolConfig`, `poolLogins`); none while the
/// station starts (503).
export type PoolSide = { state(): Promise<unknown>; put(config: PoolConfig): Promise<unknown>; logins?: PoolLogins | null };

/// The most a pool config put may be, and a pool sign-in's request.
const POOL_CONFIG_MOST = 512 << 10;
const POOL_LOGIN_MOST = 16 << 10;

/// The body, or null past `most` bytes: the rest read and let go, so the answer (413) reaches the asker.
function readBody(req: IncomingMessage, most: number): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    let size = 0;
    req.on("data", (b: Buffer) => {
      size += b.length;
      if (size <= most) parts.push(b);
      else parts.length = 0;
    });
    req.on("end", () => resolve(size > most ? null : Buffer.concat(parts)));
    req.on("error", reject);
  });
}

const answerJson = (res: ServerResponse, status: number, body: unknown) =>
  void res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(`${JSON.stringify(body)}\n`);

async function answerPool(route: "poolState" | "poolConfig", req: IncomingMessage, res: ServerResponse, pool: () => PoolSide | null) {
  const side = pool();
  if (route === "poolConfig") {
    const body = await readBody(req, POOL_CONFIG_MOST);
    if (body === null) return answerJson(res, 413, { error: "the pool config is too large" });
    let config: PoolConfig;
    try {
      config = parsePoolConfig(JSON.parse(body.toString("utf8") || "null"));
    } catch (e) {
      return answerJson(res, 400, { error: e instanceof PoolConfigError ? e.message : "the pool config is not JSON" });
    }
    if (side === null) return answerJson(res, 503, { error: "the station is starting; ask again" });
    try {
      return answerJson(res, 200, await side.put(config));
    } catch (e) {
      if (e instanceof PoolConfigError) return answerJson(res, 400, { error: e.message });
      if (e instanceof PoolNotKept) return answerJson(res, 500, { error: e.message });
      if (e instanceof PoolLoginRefused) return answerJson(res, e.status, e.body());
      log.warn("status", "the pool config was not taken", { error: (e as Error).message });
      return answerJson(res, 500, { error: "the pool config was not taken" });
    }
  }
  if (side === null) return answerJson(res, 503, { error: "the station is starting; ask again" });
  try {
    return answerJson(res, 200, await side.state());
  } catch (e) {
    log.warn("status", "the pool state was not made", { error: (e as Error).message });
    return answerJson(res, 503, { error: "the station is starting; ask again" });
  }
}

async function answerPoolLogin(req: IncomingMessage, res: ServerResponse, pool: () => PoolSide | null) {
  const ask = poolLoginOf(req.method, new URL(req.url ?? "/", "http://station").pathname)!;
  const logins = pool()?.logins;
  if (logins === undefined || logins === null) return answerJson(res, 503, { error: "the station is starting; ask again" });
  // (off a pool every request is refused alike, before its body is read; capture role generation here so a leave while
  // the body arrives invalidates the request, matching Pion's `pool_login_before_body`)
  if (!logins.isPool()) return answerJson(res, 409, { error: POOL_NOT_POOL });
  const gen = logins.leftGen();
  let body: unknown = null;
  if (ask.kind === "start" || ask.kind === "code") {
    const raw = await readBody(req, POOL_LOGIN_MOST);
    if (raw === null) return answerJson(res, 413, { error: "the pool login request is too large" });
    try {
      body = JSON.parse(raw.toString("utf8") || "null");
    } catch {
      return answerJson(res, 400, { error: "the pool login request is not JSON" });
    }
  }
  try {
    if (ask.kind === "start") return answerJson(res, 200, await logins.start(parsePoolLoginStart(body), gen));
    if (ask.kind === "browser") {
      const browser = await logins.openBrowser(ask.id, gen);
      return answerJson(res, 200, { ok: true, id: ask.id, browser_open: true, ...browser.tabs() });
    }
    if (ask.kind === "stream") return answerJson(res, 400, { error: "a pool browser stream needs an HTTP upgrade" });
    if (ask.kind === "get") return answerJson(res, 200, await logins.get(ask.id));
    if (ask.kind === "code") {
      const { code, seq } = parsePoolLoginCode(body);
      return answerJson(res, 200, await logins.code(ask.id, code, seq, gen));
    }
    return answerJson(res, 200, { ok: true, login: await logins.cancel(ask.id) });
  } catch (e) {
    if (e instanceof PoolLoginRefused) return answerJson(res, e.status, e.body());
    log.warn("status", "a pool login request failed", { error: (e as Error).message });
    return answerJson(res, 500, { error: "the pool login request failed" });
  }
}

async function answerBootstrap(route: "bootstrapGet" | "bootstrapPut", req: IncomingMessage, res: ServerResponse, bootstrap: () => BootstrapSide | null) {
  const side = bootstrap();
  if (side === null) return answerJson(res, 503, { error: "the station is starting; ask again" });
  if (route === "bootstrapPut") {
    const body = await readBody(req, BOOTSTRAP_BODY_MOST);
    if (body === null) return answerJson(res, 413, { error: "the bootstrap request is too large" });
    let parsed: BootstrapRequest;
    try {
      parsed = parseBootstrapRequest(JSON.parse(body.toString("utf8") || "null"));
    } catch (e) {
      return answerJson(res, 400, { error: e instanceof BootstrapError ? e.message : "the bootstrap request is not JSON" });
    }
    try {
      return answerJson(res, 200, await side.put(parsed));
    } catch (e) {
      if (e instanceof BootstrapError) return answerJson(res, e.status, { error: e.message });
      log.warn("status", "the bootstrap request failed", { error: (e as Error).message });
      return answerJson(res, 500, { error: "the bootstrap request failed" });
    }
  }
  try {
    return answerJson(res, 200, await side.get());
  } catch (e) {
    if (e instanceof BootstrapError) return answerJson(res, e.status, { error: e.message });
    log.warn("status", "the bootstrap state was not read", { error: (e as Error).message });
    return answerJson(res, 500, { error: "the bootstrap state was not read" });
  }
}

function rejectUpgrade(socket: Duplex, status: number, words: string, body: unknown) {
  const text = JSON.stringify(body);
  socket.end(`HTTP/1.1 ${status} ${words}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}`);
}

function upgradePoolBrowser(req: IncomingMessage, socket: Duplex, head: Buffer, pool: () => PoolSide | null) {
  const ask = poolLoginOf(req.method, new URL(req.url ?? "/", "http://station").pathname);
  if (ask?.kind !== "stream") return rejectUpgrade(socket, 404, "Not Found", { error: "not found" });
  const logins = pool()?.logins;
  if (!logins) return rejectUpgrade(socket, 503, "Service Unavailable", { error: "the station is starting; ask again" });
  if (!logins.isPool()) return rejectUpgrade(socket, 409, "Conflict", { error: POOL_NOT_POOL });
  if (req.httpVersion !== "1.1" || !poolBrowserUpgrade(req.headers.connection, req.headers.upgrade)) {
    return rejectUpgrade(socket, 400, "Bad Request", { error: "a pool browser stream needs an HTTP upgrade" });
  }
  const gen = logins.leftGen();
  try {
    const browser = logins.browserForStream(ask.id, gen);
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: ${POOL_BROWSER_UPGRADE}\r\nConnection: Upgrade\r\n\r\n`);
    void servePoolBrowser(socket, head, browser, () => {
      try { return logins.browserForStream(ask.id, gen) === browser; } catch { return false; }
    }).catch(() => socket.destroy());
  } catch (e) {
    if (e instanceof PoolLoginRefused) return rejectUpgrade(socket, e.status, "Conflict", e.body());
    rejectUpgrade(socket, 500, "Internal Server Error", { error: "the pool login request failed" });
  }
}

/// The socket's server: `now` makes the status; `changed` registers a listener for anything it is made of changing
/// (the store's, the control plane's) and gives back how to take it off; `time` the debounce's clock; `pool` the
/// account pool's side (none: 503); `bootstrap` the local bootstrap side (none: 503).
export function statusServer(
  now: () => LocalStatus,
  changed: (f: () => void) => () => void,
  time: Fibers,
  pool: () => PoolSide | null = () => null,
  bootstrap: () => BootstrapSide | null = () => null,
) {
  const watchers = new Set<ServerResponse>();
  let last = "";
  let pending: (() => void) | null = null;
  const tell = () => {
    pending = null;
    if (watchers.size === 0) return;
    const text = JSON.stringify(now());
    if (text === last) return;
    last = text;
    for (const res of watchers) res.write(`${text}\n`);
  };
  const off = changed(() => {
    if (watchers.size === 0 || pending !== null) return;
    pending = time.after(SETTLE_MS, tell);
  });
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const route = routeOf(req.method, req.url);
    if (route === null) return void res.writeHead(404, { "content-type": "application/json" }).end(`{"error":"not found"}`);
    if (route === "health") return void res.writeHead(200, { "content-type": "text/plain" }).end("ok\n");
    if (route === "poolState" || route === "poolConfig") {
      void answerPool(route, req, res, pool).catch(() => {
        if (!res.headersSent) answerJson(res, 500, { error: "the pool request failed" });
      });
      return;
    }
    if (route === "poolLogin") {
      void answerPoolLogin(req, res, pool).catch(() => {
        if (!res.headersSent) answerJson(res, 500, { error: "the pool login request failed" });
      });
      return;
    }
    if (route === "bootstrapGet" || route === "bootstrapPut") {
      void answerBootstrap(route, req, res, bootstrap).catch(() => {
        if (!res.headersSent) answerJson(res, 500, { error: "the bootstrap request failed" });
      });
      return;
    }
    let text: string;
    try {
      text = JSON.stringify(now());
    } catch (e) {
      log.warn("status", "the local status was not made", { error: (e as Error).message });
      return void res.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ error: "the station is starting; ask again" }));
    }
    if (route === "status") return void res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(`${text}\n`);
    res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
    res.write(`${text}\n`);
    last = text;
    watchers.add(res);
    res.on("close", () => void watchers.delete(res));
  });
  const upgraded = new Set<Duplex>();
  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    upgraded.add(socket);
    socket.once("close", () => upgraded.delete(socket));
    try { upgradePoolBrowser(req, socket, head, pool); } catch { socket.destroy(); }
  });
  return {
    server,
    close: () => {
      off();
      pending?.();
      for (const res of watchers) res.end();
      watchers.clear();
      for (const socket of upgraded) socket.destroy();
      server.close();
    },
  };
}

export type WaitingSession = { key: string; title: string | null; need: string | null; endedAt: number };

export type WaitingStore = {
  waitingForPeople(since: number, limit: number): WaitingSession[];
  waitingForPersonOf?(key: string, since: number): WaitingSession | null;
};

const WAITING_DIRTY_CAP = 64;

/// Incremental cache of `store.waitingForPeople(since, limit)` for the local status socket: seeds once on first read,
/// then updates only sessions that changed via O(1) `waitingForPersonOf(key, since)` PK seeks so debounced status
/// pushes never rescan cold unarchived sessions on the main thread. Re-seeds only if the top-`limit` set was truncated
/// and shrinks below `limit`, or if too many distinct keys accumulated unread.
export class WaitingTracker {
  readonly #store: WaitingStore;
  #known: Map<string, WaitingSession> | null = null;
  #truncated = false;
  #floorEndedAt = 0;
  #lastSince = 0;
  #lastLimit = 0;
  readonly #dirty = new Set<string>();
  readonly #removed = new Set<string>();

  constructor(store: WaitingStore) {
    this.#store = store;
  }

  note(c: { type: string; key?: string }): void {
    if (this.#known === null) return;
    if (c.type === "session" && typeof c.key === "string") {
      this.#removed.delete(c.key);
      this.#dirty.add(c.key);
      if (this.#dirty.size > WAITING_DIRTY_CAP) this.reset();
    } else if (c.type === "sessionRemoved" && typeof c.key === "string") {
      this.#dirty.delete(c.key);
      if (this.#known.has(c.key)) this.#removed.add(c.key);
    }
  }

  reset(): void {
    this.#known = null;
    this.#truncated = false;
    this.#floorEndedAt = 0;
    this.#dirty.clear();
    this.#removed.clear();
  }

  read(since: number, limit: number): WaitingSession[] {
    if (typeof this.#store.waitingForPersonOf !== "function" || limit <= 0) {
      return this.#store.waitingForPeople(since, limit);
    }
    if (this.#known !== null && (since < this.#lastSince || (limit > this.#lastLimit && this.#truncated))) {
      this.reset();
    }
    if (this.#known === null) {
      const rows = this.#store.waitingForPeople(since, limit + 1);
      this.#truncated = rows.length > limit;
      const kept = rows.slice(0, limit);
      this.#known = new Map(kept.map((r) => [r.key, r]));
      this.#floorEndedAt = this.#truncated ? kept[kept.length - 1]!.endedAt : 0;
      this.#lastSince = since;
      this.#lastLimit = limit;
      this.#dirty.clear();
      this.#removed.clear();
      return kept;
    }

    const floor = this.#floorEndedAt;
    let lost = 0;
    let gainedAboveFloor = 0;

    for (const k of this.#removed) {
      if (this.#known.delete(k)) lost++;
    }
    this.#removed.clear();
    for (const k of this.#dirty) {
      const prev = this.#known.get(k);
      const row = this.#store.waitingForPersonOf(k, since);
      if (row !== null) {
        if (prev === undefined) {
          if (row.endedAt > floor) gainedAboveFloor++;
        } else if (row.endedAt < prev.endedAt) {
          lost++;
        }
        this.#known.set(k, row);
      } else if (prev !== undefined) {
        this.#known.delete(k);
        lost++;
      }
    }
    this.#dirty.clear();

    for (const [k, row] of this.#known) {
      if (row.endedAt < since) {
        this.#known.delete(k);
        lost++;
      }
    }
    // When truncated, every unseen waiting row has endedAt <= floor. If we lost more known slots than we gained
    // strictly above floor, an unseen row may now outrank a newly inserted <= floor row or fill a vacated slot.
    if (this.#truncated && (this.#known.size < limit || lost > gainedAboveFloor)) {
      this.reset();
      return this.read(since, limit);
    }

    const sorted = [...this.#known.values()].sort((a, b) => b.endedAt - a.endedAt);
    if (sorted.length > limit) {
      const kept = sorted.slice(0, limit);
      this.#known = new Map(kept.map((r) => [r.key, r]));
      this.#truncated = true;
      this.#floorEndedAt = kept[kept.length - 1]!.endedAt;
      this.#lastSince = since;
      this.#lastLimit = limit;
      return kept;
    }
    if (this.#truncated && sorted.length === limit) {
      this.#floorEndedAt = sorted[sorted.length - 1]!.endedAt;
    }
    this.#lastSince = since;
    this.#lastLimit = limit;
    return sorted;
  }
}

/// The local status's socket, for as long as the station runs: none where there are no Unix sockets (Windows, as
/// stillfail-pion has it).
export const StatusLive = Layer.effectDiscard(
  Effect.gen(function* () {
    if (!platform.hasUnixSockets) return;
    const { data } = yield* Paths;
    const store = yield* Store;
    const plane = yield* ControlPlane;
    const side = yield* AgentsSide;
    const mesh = yield* MeshNative;
    let bootstrapOwner: unknown = null;
    let bootstrapMgr: BootstrapManager | null = null;
    const bootstrap = () => {
      const cur = side.current;
      if (!cur || !cur.taken()) return null;
      if (bootstrapOwner !== cur) {
        bootstrapOwner = cur;
        bootstrapMgr = new BootstrapManager({ data, config: cur.config, updates: () => side.current?.updates ?? null });
      }
      return bootstrapMgr;
    };
    const time = yield* Effect.acquireRelease(Effect.sync(() => new Fibers("status")), (t) => Effect.promise(() => t.close()));
    const waiting = new WaitingTracker(store);
    const now = () => statusOf({
      version: version(),
      cloud: plane.state.state,
      reached: plane.state.reached,
      running: store.runningSessions().map((r) => ({ key: r.key, title: r.title, since: r.lastActiveAt })),
      processes: side.current?.hub.processes() ?? new Map(),
      waiting: waiting.read(store.now() - WAITING_DAYS * 24 * 60 * 60_000, TASKS_MOST),
      health: { front: mesh.frontLink?.() ?? "direct", presenceOnline: plane.state.reached },
    });
    const changed = (f: () => void) => {
      const offStore = store.subscribe((c) => {
        if (c.type === "session" || c.type === "sessionRemoved") {
          waiting.note(c);
          f();
        }
      });
      const offCloud = plane.state.listen(() => f());
      return () => { offStore(); offCloud(); };
    };
    const path = statusSocket(data);
    // Bound at a path of this process's own and renamed into place: at a handover the next process takes the name
    // while this one still serves, and Node, closing a server, unlinks the path it bound (this one's own, gone by then).
    const own = `${path}.${process.pid}`;
    yield* Effect.acquireRelease(
      Effect.promise(async () => {
        const s = statusServer(now, changed, time, () => {
          const sharing = side.current?.sharing;
          return sharing ? { state: () => sharing.poolState(), put: (c) => sharing.putPoolConfig(c), logins: sharing.poolLogins } : null;
        }, bootstrap);
        // Any step that fails (a full disk refuses the rename: ENOSPC) leaves the station without its local status,
        // as a listen that fails does, never ends it: a defect here failed the whole layer and the station.
        try {
          await mkdir(join(data, "run"), { recursive: true });
          await rm(own, { force: true });
          await new Promise<void>((resolve, reject) => {
            s.server.once("error", reject);
            s.server.listen(own, () => resolve()); // path: a Unix socket in the data directory, this machine's only
          });
          await chmod(own, 0o600);
          await rename(own, path);
          log.info("status", "local status on its socket", { path });
        } catch (e) {
          const error = e as NodeJS.ErrnoException;
          log.warn("status", "the local status's socket is not had", { path, error: error.message, ...(error.code ? { code: error.code } : {}) });
          s.close();
          await rm(own, { force: true }).catch(() => {});
        }
        return s;
      }),
      (s) => Effect.sync(() => s.close()),
    );
  }),
);
