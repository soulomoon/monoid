// A station for the core's tests (station.test.ts, core-flows.test.ts): `ws/st` answering its admin API from a table
// ("GET /path" → JSON) over the host's fetch, its events stream fed by `push`.
import { Effect, Queue } from "effect";
import { zstdCompressSync } from "node:zlib";
import { Core } from "../src/core.ts";
import type { HttpRequest, HttpResponse, Pull } from "../src/host.ts";
import { HostWire, type StationWire } from "../src/station/wire.ts";
import { FakeHost, jsonResponse } from "../src/testing.ts";
import { CoreError, HostError } from "../src/error.ts";
import { digest } from "../src/digest.ts";
import { signIn } from "./helpers.ts";

export type Answers = Record<string, unknown>;

/// A station `ws/st` answering `answers` ("GET /path" → JSON), and its events stream fed by `push`.
/// An answer with a status of its own (a station reply that is not 200).
export class Status {
  readonly code: number;
  readonly body: unknown;
  constructor(code: number, body: unknown) {
    this.code = code;
    this.body = body;
  }
}
export const status = (code: number, body: unknown) => new Status(code, body);
/// An answer as it is, not JSON (a file's bytes, with headers of its own).
export class Raw {
  readonly response: HttpResponse;
  constructor(response: HttpResponse) {
    this.response = response;
  }
}

/// Station answers a test gives by code, before the table (`undefined`: the table's; a `Status`: that status).
const replies = new WeakMap<FakeHost, (req: HttpRequest) => unknown>();
export function stationReplies(host: FakeHost, reply: (req: HttpRequest) => unknown): void {
  replies.set(host, reply);
}

/// Station answers that take a while (a real station behind it): asked first;
/// `undefined`, the others'.
const later = new WeakMap<FakeHost, (req: HttpRequest) => Promise<HttpResponse> | undefined>();
export function stationLater(host: FakeHost, reply: (req: HttpRequest) => Promise<HttpResponse> | undefined): void {
  later.set(host, reply);
}

/// Whether a request asks its answer compressed, as the core's do (requests.ts ZSTD).
const asksCompressed = (req: HttpRequest) => req.headers.some(([k, v]) => k.toLowerCase() === "accept-encoding" && v.split(",").some((e) => e.trim() === "zstd"));

/// An answer as the station sends it to a core that asks (station/src/mesh/compress.ts): JSON from 512 bytes compressed.
function compressedFor(req: HttpRequest, res: HttpResponse): HttpResponse {
  if (!asksCompressed(req) || res.body.length < 512) return res;
  return { ...res, headers: [...res.headers, ["content-encoding", "zstd"]], body: new Uint8Array(zstdCompressSync(res.body)) };
}

/// A stream's chunks as zstd, made at once (the clock here does not wait on a compressor): one frame, each chunk a raw
/// block of it, so it is read as it comes as the station's is (station/test/compress.test.ts compresses it for real).
function zstdBlocks(): (chunk: Uint8Array) => Uint8Array {
  let started = false;
  return (chunk) => {
    const parts: Uint8Array[] = started ? [] : [new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x50])];
    started = true;
    for (let at = 0; at < chunk.length; at += 128 * 1024) {
      const data = chunk.subarray(at, at + 128 * 1024);
      const head = data.length << 3;
      parts.push(new Uint8Array([head & 255, (head >> 8) & 255, (head >> 16) & 255]), data);
    }
    return new Uint8Array(Buffer.concat(parts));
  };
}

/// What changed of a list as the station answers it (station/test/reference/digest.ts `changedOf`): the list as its GET
/// answers, its order, and its rows whose digest is not the one held.
function changedOf(whole: HttpResponse, id: string, req: HttpRequest): HttpResponse {
  if (whole.status !== 200) return whole;
  const rows = JSON.parse(new TextDecoder().decode(whole.body)) as Record<string, unknown>[];
  const held = (JSON.parse(new TextDecoder().decode(req.body ?? new Uint8Array())) as { held: Record<string, string> }).held;
  return jsonResponse(200, { order: rows.map((r) => r[id]), rows: rows.filter((r) => held[String(r[id])] !== digest(r)) });
}

export function stationHost(answers: Answers) {
  const host = new FakeHost();
  signIn(host);
  const streams: { path: string; queue: Queue.Queue<Uint8Array | null>; closed: boolean; headers?: [string, string][] }[] = [];
  host.onFetch((req: HttpRequest) => later.get(host)?.(req) ?? compressedFor(req, answer(req)));
  // How it answers what changed of a list (POST /changed/<list>) and several reads in one (POST /batch): `false`, as a
  // station from before (no such route); a batch a line of JSON a read (`ndjson`, to a core that accepts it), or, as a
  // station from before that, all of them in one `{ answers }`.
  const changes = { on: true };
  const batches = { on: true, ndjson: true };
  // Whether still.fail cloud lists the station as online; the viewer's role in the workspace (none: a member); more of
  // what its view says (`also`); the account's other workspaces, as their views (`more`, no station in them).
  const cloud: { online: boolean; role?: string; also?: Record<string, unknown>; more?: ({ id: string; name: string } & Record<string, unknown>)[]; me?: Record<string, unknown> } = { online: true };
  const personalLocks = new Map<string, unknown[]>();
  const answer = (req: HttpRequest): HttpResponse => {
    const path = req.url.replace("https://stillfail.test", "");
    if (path === "/v1/me") return jsonResponse(200, { workspaces: [{ id: "ws", name: "W" }, ...(cloud.more ?? []).map((w) => ({ id: w.id, name: w.name }))], invitations: [], relay_url: null, ...cloud.me });
    if (path === "/v1/workspaces/ws") return jsonResponse(200, { id: "ws", ...(cloud.role ? { role: cloud.role } : {}), stations: [{ id: "st", name: "studio", online: cloud.online, last_seen: null }], ...cloud.also });
    const other = cloud.more?.find((w) => path === `/v1/workspaces/${w.id}`);
    if (other) return jsonResponse(200, { stations: [], ...other });
    const said = replies.get(host)?.(req);
    if (said instanceof Status) return jsonResponse(said.code, said.body);
    if (said instanceof Raw) return said.response;
    if (said !== undefined) return jsonResponse(200, said);
    if (req.method === "POST" && path === "/admin/api/batch") {
      if (!batches.on) return jsonResponse(404, { error: "no route POST /batch" });
      const gets = (JSON.parse(new TextDecoder().decode(req.body ?? new Uint8Array())) as { gets: string[] }).gets;
      const answers = gets.map((g) => {
        const a = answer({ ...req, method: "GET", url: `https://stillfail.test/admin/api${g}`, body: null });
        return { status: a.status, body: a.body.length > 0 ? JSON.parse(new TextDecoder().decode(a.body)) : null };
      });
      const accept = req.headers.find(([k]) => k.toLowerCase() === "accept")?.[1] ?? "";
      const tokens = accept.split(",").map((p) => p.split(";", 1)[0]!.trim().toLowerCase());
      const streamType = !batches.ndjson ? null : tokens.includes("application/vnd.stillfail.batch-lines+json") ? "application/vnd.stillfail.batch-lines+json" : tokens.includes("application/x-ndjson") ? "application/x-ndjson" : null;
      if (streamType !== null) return { status: 200, headers: [["content-type", streamType]], body: new TextEncoder().encode(answers.map((a) => `${JSON.stringify(a)}\n`).join("")) };
      return jsonResponse(200, { answers });
    }
    const list = /^\/admin\/api\/changed\/(chats|threads|sessions|shared)(\?|$)/.exec(path);
    if (req.method === "POST" && list) {
      if (!changes.on) return jsonResponse(404, { error: `no route POST ${path.replace("/admin/api", "").split("?")[0]}` });
      const targetUrl = list[1] === "shared"
        ? req.url.replace("/admin/api/changed/shared", "/admin/api/chats?shared=1")
        : req.url.replace("/admin/api/changed/", "/admin/api/");
      return changedOf(answer({ ...req, method: "GET", url: targetUrl, body: null }), list[1] === "sessions" ? "key" : "id", req);
    }
    let key = `${req.method} ${path.replace("/admin/api", "")}`;
    // A session's detail with its latest turns alone (`?turns=`): as a station from before, which lists them all, unless
    // the test answers it as asked.
    if (!(key in answers) && /^GET \/sessions\/[^/?]+\?turns=\d+(&jobs=now)?$/.test(key)) key = key.split("?")[0]!;
    // The archive a page at a time (`&page=`): as a station from before, the whole list, unless the test answers pages.
    if (!(key in answers) && /^GET \/chats\?archived=1&page=/.test(key)) key = "GET /chats?archived=1";
    // The sidebar's marks (`marks=1&own=1` -> `marks=1`) and shared list (`shared=1`): empty defaults unless the test answers them.
    if (!(key in answers) && key.startsWith("GET /chats?marks=1&own=1")) {
      const legacy = key.replace("&own=1", "");
      if (legacy in answers) key = legacy;
    }
    if (!(key in answers) && /^GET \/chats\?marks=1/.test(key)) return jsonResponse(200, MARKS);
    if (!(key in answers) && key === "GET /chats?shared=1") return jsonResponse(200, []);
    // The open jobs without their chats (`chats=0`): as a station from before, the list as the test answers it.
    if (!(key in answers) && key === "GET /jobs?chats=0") key = "GET /jobs";
    // The live chats' threads (`archived=0`): as a station from before, which reads past it, the list as the test answers it.
    if (!(key in answers) && key === "GET /threads?archived=0") key = "GET /threads";
    if (key in answers) return answers[key] instanceof Status ? jsonResponse((answers[key] as Status).code, (answers[key] as Status).body) : jsonResponse(200, answers[key]);
    if (path === "/v1/me/personal-lock" && req.method === "POST") {
      const auth = req.headers.find(([k]) => k.toLowerCase() === "authorization")?.[1] ?? "";
      const sent = (JSON.parse(new TextDecoder().decode(req.body ?? new Uint8Array())) as { entries?: { seq: number; ws?: string }[] }).entries ?? [];
      const keyFor = typeof sent[0]?.ws === "string" ? sent[0]!.ws : auth;
      const cur = personalLocks.get(keyFor) ?? [];
      const next = sent[0]?.seq === 0 ? sent : [...cur, ...sent];
      personalLocks.set(keyFor, next);
      return jsonResponse(200, { entries: next });
    }
    if (path.startsWith("/admin/api/threads/") && path.includes("/entries")) return jsonResponse(200, { last: 0, entries: [] });
    // Supported stations serve preset records and stars even when the person has none.
    if (req.method === "GET" && (path === "/admin/api/presets/kept" || path === "/admin/api/presets/others")) return jsonResponse(200, { records: [] });
    if (req.method === "GET" && path === "/admin/api/stars") return jsonResponse(200, { stars: {} });
    if (/^\/admin\/api\/(preset-projects|projects\/info|board\/drafts|progress|workspace-settings|inbox-state)$/.test(path)) return jsonResponse(404, { error: `no route ${req.method} ${path.replace("/admin/api", "")}` });
    return jsonResponse(404, { error: "no" });
  };
  // How its events stream answers: opens, fails (the station is not reached), hangs (a try that takes long), a status
  // of its own (a number, saying 没有权限; a `Status`, its body), or the station's refusal of the link (a CoreError, as the mesh says it: a security mode's); `resumes`:
  // one asked `since` an event says it was told first what came after it; `marks`: one not resumed is told where the
  // log is, an id alone (station/src/api/events.ts); `follows`: one asked `running=1` says it follows the sessions at work
  // itself (FOLLOWS); `build`: the build its stream's answer says (`stillfail-build`, oldest.ts), none unless given;
  // `head`: where its log was as a resumed one joined (`stillfail-head`), what it tells up to it told again.
  const gate: { stream: "open" | "fail" | "hang" | "held" | number | Status | CoreError; resumes: boolean; marks: boolean; follows: boolean; rates: boolean; usageDays?: boolean; replayEnd?: boolean; build?: string; head?: string; asked: number } = { stream: "open", resumes: false, marks: false, follows: true, rates: false, asked: 0 };
  let marked = 0;
  // What it tells as events besides its events stream (GET /resources asked as events), by path: those named here tell
  // what is offered on them (`tell`); one it has an answer for answers that whole, as a station from before does.
  const told = new Map<string, { queues: Set<Queue.Queue<Uint8Array | null>>; asked: number }>();
  const tell = (path: string, name: string, data: unknown) => {
    for (const q of told.get(path)?.queues ?? []) Queue.offerUnsafe(q, new TextEncoder().encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`));
  };
  host.onFetchStream((req) =>
    Effect.gen(function* () {
      const asked = req.url.replace("https://stillfail.test/admin/api", "");
      const feed = told.get(asked);
      if (feed || `GET ${asked}` in answers || asked.startsWith("/usage?")) {
        if (!feed) {
          const whole = answer(req);
          let given = false;
          return { status: whole.status, headers: whole.headers, body: { take: Effect.sync(() => (given ? null : ((given = true), whole.body))) } };
        }
        const queue = yield* Queue.unbounded<Uint8Array | null>();
        feed.asked++;
        feed.queues.add(queue);
        yield* Effect.addFinalizer(() => Effect.sync(() => feed.queues.delete(queue)));
        return { status: 200, headers: [["content-type", "text/event-stream"]] as [string, string][], body: { take: Queue.take(queue) } };
      }
      if (asked.startsWith("/events")) gate.asked++;
      // `held`: opening till the test says otherwise (then as it says)
      while (gate.stream === "held") yield* Effect.sleep("50 millis");
      if (gate.stream === "fail") return yield* Effect.fail(new HostError("connection refused"));
      if (gate.stream instanceof CoreError) return yield* Effect.fail(gate.stream);
      if (gate.stream === "hang") return yield* Effect.never;
      const build: [string, string][] = gate.build !== undefined ? [["stillfail-build", gate.build]] : [];
      if (typeof gate.stream === "number" || gate.stream instanceof Status) {
        const code = typeof gate.stream === "number" ? gate.stream : gate.stream.code;
        const said = new TextEncoder().encode(typeof gate.stream === "number" ? '{"error":"没有权限"}' : JSON.stringify(gate.stream.body));
        let given = false;
        return { status: code, headers: build, body: { take: Effect.sync(() => (given ? null : ((given = true), said))) } };
      }
      const queue = yield* Queue.unbounded<Uint8Array | null>();
      const path = req.url.replace("https://stillfail.test/admin/api", "");
      const open = { path, queue, closed: false, headers: req.headers };
      yield* Effect.addFinalizer(() => Effect.sync(() => (open.closed = true)));
      streams.push(open);
      // It opens as the station's does (a reader of zstd starts once it has 18 bytes), and asked compressed, each chunk
      // goes as it comes.
      Queue.offerUnsafe(queue, new TextEncoder().encode("retry: 3000\n\n"));
      // As every station's since 0.1.7143: it makes the chat list once for everyone and keeps the viewer's marks.
      Queue.offerUnsafe(queue, new TextEncoder().encode(`event: made\ndata: ${JSON.stringify({ rows: true, marks: true, shared: true })}\n\n`));
      const resumed = gate.resumes && path.includes("since=");
      if (gate.marks && !resumed) Queue.offerUnsafe(queue, new TextEncoder().encode(`id: abcdef.${++marked}\n\n`));
      const compress = asksCompressed(req) ? zstdBlocks() : null;
      const body: Pull<Uint8Array> = { take: Effect.map(Queue.take(queue), (c) => (c && compress ? compress(c) : c)) };
      const follows = gate.follows && path.includes("running=1");
      const headers: [string, string][] = [...build, ...(gate.usageDays ? [["stillfail-usage-days", "1"] as [string, string]] : []), ...(resumed ? [["stillfail-resumed", "1"] as [string, string]] : []), ...(resumed && gate.head !== undefined ? [["stillfail-head", gate.head] as [string, string]] : []), ...(resumed && gate.replayEnd ? [["stillfail-replay-end", "1"] as [string, string]] : []), ...(follows ? [["stillfail-follows", "running"] as [string, string]] : []), ...(follows && gate.rates ? [["stillfail-live-rates", "1"] as [string, string]] : []), ...(compress ? [["content-encoding", "zstd"] as [string, string]] : [])];
      return { status: 200, headers, body };
    }),
  );
  /// Sends an event on the newest open stream; `id`: its place in the station's log.
  const push = (name: string, data: unknown, id?: string) => {
    const s = [...streams].reverse().find((x) => !x.closed)!;
    Queue.offerUnsafe(s.queue, new TextEncoder().encode(`${id !== undefined ? `id: ${id}\n` : ""}event: ${name}\ndata: ${JSON.stringify(data)}\n\n`));
  };
  /// Sends an event on the newest open stream whose request said `header` (a test's wire naming its station so).
  const pushOn = (header: [string, string], name: string, data: unknown) => {
    const s = [...streams].reverse().find((x) => !x.closed && (x.headers ?? []).some(([k, v]) => k === header[0] && v === header[1]))!;
    Queue.offerUnsafe(s.queue, new TextEncoder().encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`));
  };
  const end = () => {
    const s = streams[streams.length - 1];
    Queue.offerUnsafe(s.queue, null);
  };
  return { host, streams, push, pushOn, end, gate, changes, batches, cloud, told, tell };
}

/// What a station keeps beside the shared chat list, none of it (GET /chats?marks=1).
export const MARKS = { card: {}, need: {}, answered: {}, suggested: [], verdicts: {}, reviews: false, kept: [], hidden: [], muted: [], pins: {}, openers: {}, opened: {}, shares: {}, clientKeys: {}, teams: {}, selves: [], dismissed: [], reads: {} };

/// What makes the sidebar rows `rows` (as they were once told whole: `id`, `thread`, `session`, `title`, `agents`,
/// `lastActiveAt`, `last`, `unread`, `need`, `card`), as a station since 0.1.7143 gives them: its shared chat list
/// (`GET /chats?shared=1`), its sessions, its threads and its viewer marks (`GET /chats?marks=1`). A row made so is
/// named by its first agent's session.
export function chatsOf(rows: { id?: string; thread: number | null; session?: string; title?: string | null; agents?: { key: string; process?: string; [k: string]: unknown }[]; lastActiveAt?: number; last?: { seq: number; text?: string } | null; unread?: boolean; mine?: boolean; connect?: string | null; origin?: { channel?: string; threadTs?: string } | null; need?: unknown; card?: unknown; xshare?: unknown; opener?: unknown; opened?: unknown[]; creator?: { id: string; [k: string]: unknown } }[]): Answers {
  const sessions = new Map<string, unknown>();
  const threads: unknown[] = [];
  const shared: Record<string, unknown>[] = [];
  const reads: Record<string, number> = {};
  for (const r of rows) {
    const at = r.lastActiveAt ?? 1;
    const agents = r.agents && r.agents.length > 0 ? r.agents : [{ key: r.session ?? r.id ?? "k1" }];
    const key0 = agents[0]!.key;
    const owner = r.creator !== undefined ? r.creator : r.mine === false ? null : { id: "a@x.com", name: "A", email: "a@x.com", via: "cloud" };
    for (const a of agents) {
      const { key, ...rest } = a;
      const own = owner !== null ? { creator: owner } : {};
      if (!sessions.has(key)) sessions.set(key, { ...session(key), lastActiveAt: at, ...own, ...(r.thread === null ? { title: r.title ?? null } : {}), ...rest });
    }
    const slack = typeof r.connect === "string" && r.connect !== "ember";
    const last = r.last?.seq ?? 0;
    const agentRows = agents.map((a) => ({
      key: a.key,
      runtime: a.runtime ?? "claude",
      model: a.model ?? null,
      effort: a.effort ?? null,
      process: a.process ?? "cold",
      pending: a.pending ?? 0,
      lastTurn: a.lastTurn ?? null,
      ...(a.watch !== undefined ? { watch: a.watch } : {}),
    }));
    const origin = slack ? { teamName: null, channel: r.origin?.channel ?? "C1", channelName: null, threadTs: r.origin?.threadTs ?? "1.0", surface: "slack:T1" } : null;
    const sharedRow: Record<string, unknown> = {
      id: key0,
      session: key0,
      thread: r.thread,
      title: r.title ?? "",
      agents: agentRows,
      last: r.thread !== null && last > 0 ? { seq: last, authorKind: "agent", author: key0, authorName: null, text: r.last?.text ?? "…", createdAt: at } : null,
      unread: false,
      mine: false,
      lastActiveAt: at,
      connect: slack ? r.connect : null,
      origin,
      creator: r.creator ?? null,
      people: r.creator !== undefined && r.thread === null ? [r.creator] : [],
      ws: null,
      mineOf: owner !== null ? [owner] : [],
      said: r.thread !== null ? (last > 0 ? { n: last, authorKind: "agent", author: key0, other: last } : r.unread ? { n: 1, authorKind: "agent", author: key0, other: 1 } : null) : null,
      pinned: null,
    };
    if (r.thread !== null) {
      sharedRow.named = { thread: { surface: slack ? "slack:T1" : "ember", title: r.title ?? null, ...(slack ? { channel: r.origin?.channel ?? "C1" } : {}) }, firstText: null, channelName: null };
    } else if (!r.title) {
      sharedRow.named = { thread: { surface: "ember", title: null }, firstText: null, channelName: null };
    }
    if (r.xshare !== undefined) sharedRow.xshare = r.xshare;
    if (r.opener !== undefined) sharedRow.opener = r.opener;
    if (r.opened !== undefined) sharedRow.opened = r.opened;
    if (r.card !== undefined) {
      sharedRow.card = r.card;
      const cardObj = r.card as Record<string, unknown>;
      const inner = cardObj.card as Record<string, unknown> | undefined;
      if (inner && inner.type === "options") {
        const { card: _c, ...rest } = cardObj;
        sharedRow.decision = { ...rest, options: inner.options ?? null };
      }
    } else if (r.need !== undefined) {
      sharedRow.need = r.need;
    }
    shared.push(sharedRow);
    if (r.thread === null) continue;
    reads[String(r.thread)] = r.unread ? Math.max(0, last - 1) : last;
    const view = threadView(r.thread, last, r.unread ? Math.max(0, last - 1) : last, r.unread ? 1 : 0);
    threads.push({
      ...view, title: r.title ?? null,
      ...(r.creator !== undefined ? { creator: r.creator, createdBy: r.creator.id } : {}),
      ...(slack ? { surface: "slack:T1", channel: r.origin?.channel ?? "C1", threadTs: r.origin?.threadTs ?? "1.0" } : {}),
      sessions: agents.map((a) => ({ thread: r.thread, session: a.key, connect: slack ? r.connect : "ember", joinedAt: 1 })),
      lastMessage: view.lastMessage === null ? null : { ...view.lastMessage, text: r.last?.text ?? "…", createdAt: at },
    });
  }
  return { "GET /sessions": [...sessions.values()], "GET /threads": threads, "GET /chats?shared=1": shared, "GET /chats?marks=1": { ...MARKS, reads } };
}

/// A session as the station lists it (core/tests.rs `session`).
export const session = (key: string, turns = 0) => ({
  key, connect: "ember", scope: "thread", title: null, createdBy: null, boundTo: [], creator: null, participants: [], runtime: "claude", profile: "p1",
  profilePinned: false, model: null, effort: null, runtimeSessionId: null, workspace: "/w", running: false, createdAt: 1, lastActiveAt: 1, archivedAt: null,
  process: "cold", turns, pending: 0, firstText: null, lastTurn: null,
});
export const overview = { viewer: { via: "local" }, connects: [], profiles: [], processes: [], counts: { sessions: 1, running: 0, warm: 0 }, mesh: null, slackUsers: [], slackTeams: [], slackApps: [], disk: null, logins: [] };
export const entry = (n: number, text: string) => ({ thread: 7, n, kind: "message", target: null, ts: `${n}.0`, authorKind: "person", author: "a@x.com", text, at: n });
export const entries = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => entry(from + i, `m${from + i}`));
export const threadView = (id: number, last: number, read = last, unread = 0) => ({
  id, surface: "ember", channel: "EMBER", channelName: null, threadTs: `${id}.0`, title: null, createdBy: null, creator: null, createdAt: id,
  sessions: [{ thread: id, session: "k1", connect: "ember", joinedAt: 1 }], last, lastMessage: last > 0 ? { seq: last, thread: id, ts: `${last}.0`, authorKind: "agent", author: "k1", authorName: null, text: "…", attachments: [], quotes: [], declared: null, createdAt: last, editedAt: null } : null, read, unread, people: [], firstText: null,
});

export function base(): Answers {
  return {
    "GET /overview": overview,
    "GET /sessions": [session("k1")],
    "GET /sessions/k1": { session: session("k1"), threads: [], turns: [], jobs: [] },
    "GET /threads": [{ ...threadView(7, 3), title: "部署" }],
    "GET /chats?shared=1": [{
      id: "k1", session: "k1", thread: 7, title: "部署",
      agents: [{ key: "k1", runtime: "claude", model: null, effort: null, process: "cold", pending: 0, lastTurn: null }],
      last: { seq: 3, authorKind: "agent", author: "k1", authorName: null, text: "…", createdAt: 3 },
      unread: false, mine: false, lastActiveAt: 7, connect: null, origin: null, creator: null, people: [],
      ws: null, named: { thread: { surface: "ember", title: "部署" }, firstText: null, channelName: null },
      mineOf: [], said: { n: 3, authorKind: "agent", author: "k1", other: 3 }, pinned: null,
    }],
    "GET /chats?marks=1": { ...MARKS, reads: { "7": 3 } },
    "GET /chats?archived=1": [],
    "GET /jobs": [],
    "GET /threads/7/entries?limit=50": { last: 3, entries: entries(1, 3) },
    "GET /sessions/k1/timeline?before=1000000000000000&limit=200&brief=1": { start: 0, entries: [] },
  };
}

export async function started(answers = base(), sample = 0, wire?: (host: FakeHost) => StationWire, before?: (s: ReturnType<typeof stationHost>) => void) {
  const s = stationHost(answers);
  before?.(s);
  const core = await Core.create(s.host, { clock: s.host.time.clock, sample, ...(sample > 0 ? { reports: true } : {}), wire: () => (wire ? wire(s.host) : new HostWire(s.host)) });
  await s.host.time.pass(500);
  return { ...s, core };
}
