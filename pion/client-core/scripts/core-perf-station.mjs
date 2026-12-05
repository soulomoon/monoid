// The loopback still.fail cloud and station both cores are measured against (`core-perf-bench.mjs`): one real HTTP
// server on 127.0.0.1, its cloud the side-by-side harness's (`client/core-ts/harness/cloud.ts` `FakeCloud`: `/v1/me`,
// `/v1/workspaces/*`, tokens, `/v1/events`), its station a workspace at a real size, made of a seed alone (the same
// bytes every run). The TypeScript core reaches the station at the cloud's origin under `/admin/api` (`HostWire`), the
// Pion core's `station.connect` at the origin itself (`shell_http_transport`): both are answered by one `handle`.
//
// The workspace (`makeWorkspace`): `chats` chats (each with its thread, its session and agent, a title, people and a
// last line; one in twenty unread, one in fifteen pinned), each `per` messages long (people and agents in turn, every
// sixth a long Markdown answer with a code block, a formula, a table and links; every eleventh an edit of the one
// before), the first chat `big` messages long (`BIG`: the chat a cold open is measured on), and the first chat's
// session a transcript of `transcript` items (`/sessions/<key>/timeline`). Nothing is random: `seed` picks words.
import { FakeCloud, T0 } from "../../../client/core-ts/harness/cloud.ts";
import { chatsOf } from "../../../client/core-ts/test/station-fixture.ts";

export const WS = "ws1";
export const ST = "st1";
export const BIG = 1;

const WORDS = ["部署", "测试", "合并", "回滚", "索引", "延迟", "内存", "缓存", "同步", "分支", "review", "SQLite", "WAL", "Pion", "core", "bench", "station", "SSE", "patch", "trace"];
const rng = (seed) => {
  let s = seed >>> 0 || 1;
  return () => ((s = (s * 1103515245 + 12345) >>> 0) / 4294967296);
};
const words = (r, n) => Array.from({ length: n }, () => WORDS[Math.floor(r() * WORDS.length)]).join(" ");

function longAnswer(r, n) {
  return [
    `## 第 ${n} 步：${words(r, 4)}`,
    "",
    `${words(r, 30)}，详见 [PR #${1000 + n}](https://github.com/AFK-surf/monoid/pull/${1000 + n}) 与 https://still.fail/docs/${n}。`,
    "",
    "```ts",
    `export function step${n}(db: Db, ids: number[]): number {`,
    "  let total = 0;",
    "  for (const id of ids) total += db.all(\"SELECT n FROM entry WHERE thread = ?\", [id]).length;",
    "  return total;",
    "}",
    "```",
    "",
    `其中 $T(n) = O(n \\log n)$，而块公式：`,
    "",
    "$$",
    `\\sum_{i=1}^{${n}} \\frac{1}{i^2} \\le \\frac{\\pi^2}{6}`,
    "$$",
    "",
    "| 指标 | 前 | 后 |",
    "| --- | --- | --- |",
    `| P50 | ${(r() * 100).toFixed(1)} ms | ${(r() * 50).toFixed(1)} ms |`,
    `| RSS | ${(r() * 300).toFixed(0)} MB | ${(r() * 200).toFixed(0)} MB |`,
    "",
    `- ${words(r, 8)}`,
    `- ${words(r, 8)} **${words(r, 2)}** \`code_${n}\``,
  ].join("\n");
}

/// The workspace's chats, their messages and the big chat's transcript, made of `seed` alone.
export function makeWorkspace({ chats = 400, per = 25, big = 3000, transcript = 3000, seed = 7 } = {}) {
  const r = rng(seed);
  const threads = [];
  for (let id = 1; id <= chats; id++) {
    const count = id === BIG ? big : per;
    const entries = [];
    for (let n = 1; n <= count; n++) {
      const person = n % 2 === 1;
      const at = (T0 - (chats - id) * 600 - (count - n) * 30) * 1000;
      const edit = n > 1 && n % 11 === 0;
      const text = edit
        ? `（改过）${words(r, 12)}`
        : person
          ? `${words(r, 6 + (n % 9))}？ @alice 看下 https://example.com/${id}/${n}`
          : n % 6 === 0
            ? longAnswer(r, n)
            : words(r, 20 + (n % 30));
      entries.push({
        thread: id, n, kind: edit ? "edit" : "message", target: edit ? n - 1 : null, ts: `${T0 + n}.${id}`,
        authorKind: person ? "person" : "agent", author: person ? "alice@x.test" : `k${id}`, authorName: person ? "Alice" : null,
        text, at, attachments: [], quotes: [], declared: null,
      });
    }
    threads.push({ id, key: `k${id}`, title: `${words(r, 3)} #${id}`, entries, read: id % 20 === 0 ? Math.max(0, count - 3) : count, pinned: id % 15 === 0 });
  }
  const items = [];
  for (let i = 0; i < transcript; i++) items.push(transcriptItem(r, i));
  return { threads, transcript: items, entriesTotal: threads.reduce((a, t) => a + t.entries.length, 0) };
}

/// A transcript item as a station's timeline gives it (`client/core-ts/src/history.ts` reads `kind`, `at`, `text`).
function transcriptItem(r, i) {
  const at = new Date((T0 - 3600 + i) * 1000).toISOString();
  if (i % 4 === 0) return { at, kind: "user", text: words(r, 10) };
  if (i % 4 === 1) return { at, kind: "tool_call", tool: "Bash", callId: `c${i}`, text: JSON.stringify({ command: `rg -n "${words(r, 1)}" src | head -${i % 40}` }) };
  if (i % 4 === 2) return { at, kind: "tool_result", tool: "Bash", callId: `c${i - 1}`, ok: true, text: words(r, 40) };
  return { at, kind: "text", text: words(r, 25) };
}

const session = (key, id) => ({
  key, connect: "ember", scope: "thread", title: null, createdBy: null, boundTo: [], creator: null, participants: [], runtime: "claude", profile: "p1",
  profilePinned: false, model: null, effort: null, runtimeSessionId: null, workspace: "/w", running: id === BIG, createdAt: T0 * 1000, lastActiveAt: T0 * 1000, archivedAt: null,
  process: id === BIG ? "warm" : "cold", turns: 0, pending: 0, firstText: null, lastTurn: null,
});

const message = (e) => ({ seq: e.n, thread: e.thread, ts: e.ts, authorKind: e.authorKind, author: e.author, authorName: e.authorName, text: e.text, attachments: [], quotes: [], declared: null, createdAt: e.at, editedAt: null });

export function overviewOf(name = "studio", rev = 0) {
  return {
    viewer: { via: "mesh", email: "alice@x.test", admin: true },
    connects: [{ id: "ember", name: "still.fail", team: null, enabled: true, kind: "ember", mode: "multi-session", requireMention: false, bind: { runtime: "claude", model: null, effort: null, profile: null }, slack: { appToken: "", botToken: "" }, connection: { state: "connected" }, createdBy: null, sessions: 1, session: null }],
    profiles: [], processes: [], counts: { sessions: rev, running: 0, warm: 0 }, mesh: null, slackUsers: [], slackTeams: [], slackApps: [], disk: null, logins: [], name,
  };
}

/// The station: answers its admin API (`/admin/api/<path>`, or `<path>` itself for the Pion core's loopback link) of
/// `data`, keeps every `/events` stream to push on, and counts what it was asked.
export class PerfStation {
  constructor(data) {
    this.data = data;
    this.streams = new Set();
    this.asked = [];
    this.sentBytes = 0;
    this.byId = new Map(data.threads.map((t) => [t.id, t]));
    this.lists = null;
  }

  /// The station's lists as a station makes them (`client/core-ts/test/station-fixture.ts` `chatsOf`: `/sessions`,
  /// `/threads`, the shared chat list and the viewer's marks), made again only after a change.
  listed() {
    if (this.lists) return this.lists;
    const rows = this.data.threads.map((t) => {
      const last = t.entries.at(-1);
      return { id: t.key, thread: t.id, session: t.key, title: t.title, agents: [{ key: t.key, process: t.id === BIG ? "warm" : "cold" }], lastActiveAt: last.at, last: { seq: last.n, text: last.text.slice(0, 200) }, unread: t.read < t.entries.length, mine: true };
    });
    this.lists = chatsOf(rows);
    // The station leaves shared titles to the viewer's language and naming inputs.
    for (const row of this.lists["GET /chats?shared=1"]) if (row.named) row.title = "";
    return this.lists;
  }

  thread(t) {
    const last = t.entries.at(-1);
    return {
      id: t.id, surface: "ember", channel: "EMBER", channelName: null, threadTs: `${t.id}.0`, title: t.title, createdBy: "alice@x.test", creator: null, createdAt: T0 * 1000,
      sessions: [{ thread: t.id, session: t.key, connect: "ember", joinedAt: T0 * 1000 }], last: t.entries.length, lastMessage: message(last), read: t.read,
      unread: Math.max(0, t.entries.length - t.read), people: [], firstText: null,
    };
  }

  row(t) {
    const last = t.entries.at(-1);
    return {
      id: String(t.id), thread: t.id, session: t.key, title: t.title, mine: true, pinned: t.pinned, keep: false, createdAt: T0 * 1000, lastActiveAt: last.at,
      agents: [{ key: t.key, connect: "ember", runtime: "claude", profile: "p1", process: t.id === BIG ? "warm" : "cold", pending: 0, title: null, lastTurn: null }],
      last: message(last), unread: t.read < t.entries.length,
    };
  }

  /// A message added to chat `id` (an agent's reply), told on every stream as a station tells it.
  say(id, text) {
    const t = this.byId.get(id);
    const n = t.entries.length + 1;
    const e = { thread: id, n, kind: "message", target: null, ts: `${T0 + n}.${id}`, authorKind: "agent", author: t.key, authorName: null, text, at: (T0 + 10 + n) * 1000, attachments: [], quotes: [], declared: null };
    t.entries.push(e);
    t.read = n;
    this.lists = null;
    this.event("thread", { id, entries: [e] });
    this.event("chat", this.row(t));
    return e;
  }

  event(name, data) {
    const line = `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of this.streams) res.write(line);
    return Buffer.byteLength(line);
  }

  close() {
    for (const res of this.streams) res.end();
    this.streams.clear();
  }

  handle(req, res, url, body) {
    let path = url.pathname;
    if (path.startsWith("/admin/api/")) path = path.slice("/admin/api".length);
    else if (path.startsWith("/v1/") || path.startsWith("/__dev/")) return false;
    const method = req.method ?? "GET";
    this.asked.push(`${method} ${path}${url.search}`);
    if (path === "/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(": hello\n\n");
      this.streams.add(res);
      req.on("close", () => this.streams.delete(res));
      return true;
    }
    // (several reads in one: `{answers}` whole, as a station from before line-by-line answers did)
    const [status, value] =
      path === "/batch" && method === "POST" && Array.isArray(body?.gets)
        ? [200, { answers: body.gets.map((g) => {
            const u = new URL(String(g), "http://x");
            const p = u.pathname.startsWith("/admin/api/") ? u.pathname.slice("/admin/api".length) : u.pathname;
            this.asked.push(`BATCH GET ${p}${u.search}`);
            const [st, b] = this.answer("GET", p, u.searchParams, null);
            return { status: st, body: b };
          }) }]
        : this.answer(method, path, url.searchParams, body);
    const text = JSON.stringify(value);
    this.sentBytes += Buffer.byteLength(text);
    res.writeHead(status, { "content-type": "application/json" });
    res.end(text);
    return true;
  }

  /// One read or write of the admin API: `[status, answer]`.
  answer(method, path, q, body) {
    const threads = this.data.threads;
    if (path === "/overview") return [200, overviewOf()];
    if (path === "/lock") return [404, { error: "no such route" }];
    if (path === "/sessions") return [200, this.listed()["GET /sessions"]];
    const sess = /^\/sessions\/([^/]+)(\/timeline)?$/.exec(path);
    if (sess) {
      const t = threads.find((x) => x.key === sess[1]);
      if (!t) return [404, { error: "no such session" }];
      if (sess[2]) {
        // (numbered from 0; `from`..`to`, else the latest `limit` before `before`, after `after`)
        const items = t.id === BIG ? this.data.transcript : [];
        const end = items.length;
        const limit = Number(q.get("limit") ?? 200);
        let lo;
        let hi;
        if (q.get("from") !== null) [lo, hi] = [Number(q.get("from")), Math.min(end, Number(q.get("to") ?? q.get("from")) + 1)];
        else {
          hi = Math.min(end, Number(q.get("before") ?? end));
          lo = Math.max(q.get("after") !== null ? Number(q.get("after")) + 1 : 0, hi - limit);
        }
        lo = Math.max(0, Math.min(lo, hi));
        return [200, { start: lo, end, entries: items.slice(lo, hi) }];
      }
      return [200, { session: session(t.key, t.id), threads: [this.thread(t)], turns: [], jobs: [] }];
    }
    if (path === "/threads" && method === "GET") return [200, this.listed()["GET /threads"]];
    if (path === "/chats" && q.get("archived") === "1") return [200, []];
    if (path === "/chats" && q.get("shared") === "1") return [200, this.listed()["GET /chats?shared=1"]];
    if (path === "/chats" && q.get("marks") === "1") return [200, this.listed()["GET /chats?marks=1"]];
    if (path === "/chats") return [200, { chats: threads.map((t) => this.row(t)) }];
    const one = /^\/threads\/(\d+)$/.exec(path);
    if (one && method === "GET" && this.byId.has(Number(one[1]))) return [200, this.thread(this.byId.get(Number(one[1])))];
    if (path === "/jobs") return [200, []];
    if (path === "/footprint") return [200, {}];
    if (path === "/usage") return [200, { days: [], total: {} }];
    const listed = /^\/threads\/(\d+)\/entries$/.exec(path);
    if (listed && this.byId.has(Number(listed[1]))) {
      const all = this.byId.get(Number(listed[1])).entries;
      const page = (list) => [200, { last: all.length, entries: list }];
      const after = q.get("after");
      const before = q.get("before");
      const from = q.get("from");
      const limit = Number(q.get("limit") ?? 50);
      if (after !== null) return page(all.filter((e) => e.n > Number(after)).slice(0, limit > 50 ? limit : 500));
      if (from !== null) return page(all.filter((e) => e.n >= Number(from) && e.n <= Number(q.get("to") ?? from)));
      const below = before !== null ? all.filter((e) => e.n < Number(before)) : all;
      return page(below.slice(-limit));
    }
    const read = /^\/threads\/(\d+)\/read$/.exec(path);
    if (read && method === "PUT") return [200, { viewer: "alice@x.test", thread: Number(read[1]), n: Number(body?.n ?? 0) }];
    if (/^\/profiles\/[^/]+\/check$/.test(path)) return [200, {}];
    return [404, { error: "no such route" }];
  }
}

/// The cloud and the station on one loopback port: resolves to `{origin, cloud, station, close}`. `token` is an access
/// token the cloud takes for Alice without a sign-in (the Pion core's seeded `accounts`).
export async function startLoopback(data, { token = "acc-pion-bench" } = {}) {
  const station = new PerfStation(data);
  const cloud = new FakeCloud(station);
  // (one station up: the host wire answers every station of the workspace at this one origin, so a second would be the
  // same station twice)
  const ws = cloud.workspaces.get(WS);
  ws.stations.splice(0, ws.stations.length, { ...ws.stations[0], id: ST });
  cloud.tokens.set(token, "u-alice");
  cloud.tokens.set(`ref-${token}`, "u-alice");
  await cloud.listen(0);
  const origin = `http://127.0.0.1:${cloud.port()}`;
  return { origin, cloud, station, close: () => cloud.close() };
}

export { T0 };
