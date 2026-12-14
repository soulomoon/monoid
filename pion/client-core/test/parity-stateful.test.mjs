// Both cores fed one station, step for step, and what their pages say held the same (stateful parity): the TypeScript
// core (`client/core-ts`, on its tests' station fixture `station-fixture.ts`) and the Pion core (`parity_cli`'s session
// on real SQLite, its station's every request answered by a copy of the same fixture: `stateful_handlers.pion`). Each
// scenario does to both what a page asks, what the station tells on its stream and the clock passing, and compares the
// topics' values whole: a chat's unread line as it opens, is shown and read; a read the station refused and asked again;
// a second agent and a new chat merged into the list; the prefs (language, workspace) and every page after them; the
// stream's cursor as it ends, resumes and goes quiet; another workspace beside. Where the cores are known to say
// something apart, the test says what and why, and holds both to it.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { buildPion, nodeSql } from "./parity-b6d2-budgets-support.mjs";
import { unpackChatFrame } from "../../../client/core-ts/test/inline-preview-wire.ts";
import { setCurrent } from "../../../client/core-ts/src/i18n.ts";
import { MARKS, base, chatsOf, started, stationHost, stationLater, stationReplies, status, threadView } from "../../../client/core-ts/test/station-fixture.ts";
import { apply as applyOps } from "../../../client/core-ts/src/delta.ts";

// (the TypeScript core's own Effect, from its packages)
const { Effect } = await import(pathToFileURL(createRequire(new URL("../../../client/core-ts/package.json", import.meta.url)).resolve("effect")).href);

const ORIGIN = "https://stillfail.test/admin/api";

/// `parity_cli`, its `sql.*` asks answered by a `node:sqlite` database and its station's requests by a station
/// fixture of the TypeScript core's tests (`stationHost`), as the TypeScript core's are.
class PionCore {
  constructor(bin, sql, station) {
    this.proc = spawn(bin, [], { stdio: ["pipe", "pipe", "pipe"] });
    this.sql = sql;
    this.station = station;
    this.buf = "";
    this.waiting = [];
    this.stderr = "";
    this.chain = Promise.resolve();
    this.proc.stderr.on("data", (c) => (this.stderr = (this.stderr + c).slice(-4000)));
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk) => {
      this.buf += chunk;
      for (let nl; (nl = this.buf.indexOf("\n")) >= 0; ) {
        const msg = JSON.parse(this.buf.slice(0, nl));
        this.buf = this.buf.slice(nl + 1);
        if ("sqlReq" in msg) this.#sql(msg.sqlReq);
        else if ("stationReq" in msg) this.chain = this.chain.then(() => this.#station(msg.stationReq));
        else this.waiting.shift()?.(msg);
      }
    });
  }
  #reply(o) {
    this.proc.stdin.write(`${JSON.stringify(o)}\n`);
  }
  #sql({ op, args }) {
    try {
      if (op === "sql.open") return this.#reply({ ok: { id: 1 } });
      if (op === "sql.close") return this.#reply({ ok: null });
      if (op === "sql.inTransaction") return this.#reply({ ok: this.sql.raw.isTransaction });
      if (op === "sql.exec") return this.#reply({ ok: (this.sql.exec(args.sql), null) });
      if (op === "sql.run") return this.#reply({ ok: this.sql.run(args.sql, args.params ?? []) });
      if (op === "sql.all") return this.#reply({ ok: this.sql.all(args.sql, args.params ?? []) });
      this.#reply({ err: `unsupported ${op}` });
    } catch (e) {
      this.#reply({ err: String(e?.message ?? e) });
    }
  }
  async #station({ method, path: p, headers, body }) {
    const bytes = Buffer.from(body, "base64");
    // (asked plain: what is compared is what the station says, not how it is packed)
    const req = { method, url: ORIGIN + p, headers: headers.filter(([k]) => k.toLowerCase() !== "accept-encoding"), body: bytes.length > 0 || method !== "GET" ? new Uint8Array(bytes) : null };
    const res = await Effect.runPromise(Effect.result(this.station.host.fetch(req)));
    if (res._tag === "Failure") return this.#reply({ unreached: true });
    const r = res.success;
    this.#reply({ status: r.status, headers: r.headers, body: Buffer.from(r.body).toString("base64") });
  }
  async call(op, args) {
    const resp = await new Promise((resolve) => {
      this.waiting.push(resolve);
      this.proc.stdin.write(`${JSON.stringify({ op, args })}\n`);
    });
    if ("err" in resp) throw new Error(`${op}: ${resp.err} ${this.stderr}`);
    return resp.ok;
  }
  close() {
    this.proc.stdin.end();
    this.proc.kill();
  }
}

let dir, bin;
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-stateful-"));
  const p = buildPion(dir);
  bin = p.proc.spawnfile;
  p.close();
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const ME = { user: { sub: "s1", email: "a@x.com", name: "" }, workspaces: [{ id: "ws", name: "W", role: "owner" }] };
/// What the station's `/events` stream says first as it opens (station-fixture.ts `stationHost`).
const FIRST = `retry: 3000\n\nevent: made\ndata: ${JSON.stringify({ rows: true, marks: true, shared: true })}\n\n`;

/// One station (`station-fixture.ts`'s `ws/st`, as `answers` and `setup` make it) feeding both cores, each through its
/// own copy, and every step done to both: what the page asks, what the station tells, the clock passing.
class Pair {
  /// `answers`: what each core's station answers (made once for each: a station changes its own as it is written to);
  /// `setup(s, answers)`: anything more of each; `sample`: the TypeScript core's spans sampled (its traces read).
  static async of(name, answersOf, setup, more = [], sample = 0) {
    // (the TypeScript core's words are in one language for the process: each pair starts in Chinese)
    setCurrent("zh");
    const tsAnswers = answersOf();
    const piAnswers = answersOf();
    const p = new Pair();
    p.ts = await started(tsAnswers, sample, undefined, (st) => {
      if (more.length > 0) st.cloud.more = more;
      setup?.(st, tsAnswers);
    });
    p.answers = [tsAnswers, piAnswers];
    p.t0 = p.ts.host.nowMs() - 500;
    p.ui = p.ts.core.connect();
    p.tsValues = new Map();
    p.piValues = new Map();
    p.piFrames = [];
    p.wire = [];
    p.station = stationHost(piAnswers);
    if (more.length > 0) p.station.cloud.more = more;
    setup?.(p.station, piAnswers);
    p.sql = nodeSql(path.join(dir, `${name}.db`));
    p.pi = new PionCore(bin, p.sql, p.station);
    try {
      await p.#begin(more);
    } catch (e) {
      p.close();
      throw e;
    }
    return p;
  }
  async #begin(more) {
    const p = this;
    await p.pi.call("l5real.initPionDb", {});
    await p.pi.call("budget.open", { workspace: "ws", station: "ws/st", email: "a@x.com", sub: "s1", openAccount: true, live: true, startMs: p.t0, online: ["ws/st"], me: { ...ME, workspaces: [...ME.workspaces, ...more.map((w) => ({ id: w.id, name: w.name, role: w.role ?? "member" }))] } });
    // (the workspace as still.fail cloud says it to the TypeScript core: its stations' names, its role)
    const view = await Effect.runPromise(p.station.host.fetch({ method: "GET", url: "https://stillfail.test/v1/workspaces/ws", headers: [], body: null }));
    p.#took(await p.pi.call("budget.cloudWorkspace", { value: { name: "W", ...JSON.parse(Buffer.from(view.body).toString()) }, shortFixtureIds: true }));
    for (const w of more) {
      const other = await Effect.runPromise(p.station.host.fetch({ method: "GET", url: `https://stillfail.test/v1/workspaces/${w.id}`, headers: [], body: null }));
      p.#took(await p.pi.call("budget.cloudWorkspace", { value: { name: w.name, ...JSON.parse(Buffer.from(other.body).toString()) }, shortFixtureIds: true, otherWorkspace: true }));
    }
    p.#took(await p.pi.call("stateful.attach", { station: "ws/st", workspace: "ws", first: FIRST, cloudOrigin: p.ts.host.cloudOrigin(), deviceApp: "", resumes: p.station.gate.resumes, marks: p.station.gate.marks }));
    p.#took(await p.pi.call("budget.advance", { ms: 500 }));
    await p.settle();
    // (as every app says first what it is)
    await p.say({ id: 100, call: "client.device", params: { app: "desktop", build: "0.1.7200", client: "still.fail mbui", locale: "zh-CN" } });
  }
  #frame(core, frame) {
    if (!frame.bytes && frame.previewBytes64 === undefined && !this.measureChatFrames) return frame;
    const { message, jsonBytes, sideBytes } = unpackChatFrame(frame);
    this.wire.push({ core, id: message.id, delta: "delta" in message, jsonBytes, sideBytes });
    return message;
  }
  #took(frames) {
    for (const frame of Array.isArray(frames) ? frames : [frames]) {
      if (!frame) continue;
      const m = this.#frame("pion", frame);
      if (process.env.DBG && m && ("ok" in m || "error" in m)) console.log("PI-ANS", JSON.stringify(m).slice(0, 300));
      if (!m || typeof m.id !== "number") continue;
      this.piFrames.push(m);
      if ("value" in m) this.piValues.set(m.id, m.value);
      else if ("delta" in m) this.piValues.set(m.id, applyOps(this.piValues.get(m.id), m.delta));
    }
  }
  #tsTook() {
    for (const [, frame] of this.ts.host.takeEmitted()) {
      const m = this.#frame("ts", frame);
      if (process.env.DBG && ("ok" in m || "error" in m)) console.log("TS-ANS", JSON.stringify(m).slice(0, 300));
      if ("value" in m) this.tsValues.set(m.id, m.value);
      else if ("delta" in m) this.tsValues.set(m.id, applyOps(this.tsValues.get(m.id), m.delta));
    }
  }
  /// What the page says, to both (`{id, subscribe}`, `{id, call, params}`).
  async say(msg) {
    this.ts.core.receiveJson(this.ui, JSON.stringify(msg));
    this.#took(await this.pi.call("core.wire", { msg }));
    await this.settle();
  }
  /// An event the station tells on its open stream.
  async tell(name, data, id) {
    this.ts.push(name, data, id);
    this.#took(await this.pi.call("stateful.tell", { station: "ws/st", chunk: `${id !== undefined ? `id: ${id}\n` : ""}event: ${name}\ndata: ${JSON.stringify(data)}\n\n` }));
    await this.settle();
  }
  /// The station's open `/events` stream ends (each core opens it again).
  async end() {
    this.ts.end();
    this.#took(await this.pi.call("stateful.end", { station: "ws/st" }));
    await this.settle();
  }
  /// The `/events` paths each core opened, in order.
  async opened() {
    return [this.ts.streams.map((x) => x.path), await this.pi.call("stateful.paths", { station: "ws/st" })];
  }
  async pass(ms) {
    await this.ts.host.time.pass(ms);
    this.#took(await this.pi.call("budget.advance", { ms }));
    this.#tsTook();
  }
  /// What both did by now (the TypeScript core's `settle`: its coalescing window passed).
  async settle() {
    await this.pass(220);
  }
  values(id) {
    return [this.tsValues.get(id), this.piValues.get(id)];
  }
  asked(re) {
    const of = (h) => h.requests.filter((r) => re.test(`${r.method} ${r.url.replace(ORIGIN, "")}`)).length;
    return [of(this.ts.host), of(this.station.host)];
  }
  close() {
    this.ts.core.close();
    this.pi.close();
    this.sql.close();
  }
}

/// Both cores' values of one subscription the same, `pick` of it where given; and what they are.
function same(pair, id, what, pick = (v) => v) {
  const [t, p] = pair.values(id).map((v) => (v === undefined ? undefined : pick(v)));
  assert.notEqual(t, undefined, `${what}: the TypeScript core said nothing`);
  assert.deepEqual(p, t, `${what}: the Pion core says otherwise`);
  return t;
}

const said = (n, at = n) => ({ thread: 7, n, kind: "message", ts: `${n}.0`, authorKind: "agent", author: "k1", authorName: null, text: `好 ${n}`, at });

test("other presets: both cores ask only on press and never fall back to the station list", async () => {
  const pair = await Pair.of("other-presets", () => ({
    ...base(),
    "GET /presets/others": status(404, { error: "no route GET /presets/others" }),
  }));
  try {
    assert.deepEqual(pair.asked(/^GET \/presets\/others$/), [0, 0]);
    const lists = pair.asked(/^GET \/presets$/);
    await pair.say({ id: 1, subscribe: { topic: "otherPresets", scope: "ws" } });
    assert.deepEqual(pair.asked(/^GET \/presets\/others$/), [1, 1]);
    assert.deepEqual(pair.asked(/^GET \/presets$/), lists);
    assert.deepEqual(same(pair, 1, "no route"), { reading: false, presets: [] });
  } finally {
    pair.close();
  }
});

test("unreadLine: as the chat opens, as it is shown, read with its end in view, and opened again", async () => {
  const pair = await Pair.of("unread", () => ({
    ...base(),
    "GET /threads": [threadView(7, 3, 1, 2)],
    "GET /threads/7/entries?limit=50": { first: 1, last: 3, entries: [said(1), said(2), said(3)] },
    "PUT /threads/7/read": { n: 3 },
  }));
  try {
    await pair.say({ id: 1, subscribe: { topic: "chat", station: "ws/st", thread: 7 } });
    assert.equal(same(pair, 1, "opened", (v) => v).unreadLine, 2);
    await pair.say({ id: 2, call: "client.focus", params: { visible: true, focused: true, chat: { station: "ws/st", thread: 7, end: false } } });
    same(pair, 1, "shown, its end out of view");
    assert.deepEqual(pair.asked(/^PUT \/threads\/7\/read/), [0, 0]);
    await pair.say({ id: 3, call: "client.focus", params: { chat: { station: "ws/st", thread: 7, end: true } } });
    await pair.say({ id: 4, call: "client.focus", params: { visible: true } });
    assert.equal(same(pair, 1, "its end in view").unreadLine, 2);
    assert.deepEqual(pair.asked(/^PUT \/threads\/7\/read/), [1, 1]);
  } finally {
    pair.close();
  }
});

test("a read the station refused: kept or rolled back, asked again, then told by the station", async () => {
  const unread = () => ({
    ...base(),
    "GET /threads": [threadView(7, 3, 1, 2)],
    "GET /threads/7/entries?limit=50": { first: 1, last: 3, entries: [said(1), said(2), said(3)] },
    "GET /chats?marks=1": { ...MARKS, reads: { "7": 1 } },
  });
  // (each core's station refuses its first read; it takes the next, and says so after)
  const setup = (s, answers) => stationReplies(s.host, (req) => {
    if (req.method !== "PUT" || !req.url.endsWith("/threads/7/read")) return undefined;
    if (!s.refused) {
      s.refused = true;
      return status(500, { error: "busy" });
    }
    answers["GET /threads"] = [threadView(7, 3, 3, 0)];
    answers["GET /chats?marks=1"] = { ...MARKS, reads: { "7": 3 } };
    return { n: 3 };
  });
  const pair = await Pair.of("read-refused", unread, setup);
  try {
    await pair.say({ id: 5, subscribe: { topic: "chats", scope: "ws" } });
    await pair.say({ id: 1, subscribe: { topic: "chat", station: "ws/st", thread: 7 } });
    same(pair, 5, "the list before");
    same(pair, 1, "the chat before");
    await pair.say({ id: 2, call: "client.focus", params: { visible: true, focused: true, chat: { station: "ws/st", thread: 7, end: true } } });
    await pair.pass(1000);
    assert.deepEqual(pair.asked(/^PUT \/threads\/7\/read/), [1, 1]);
    // The one thing the cores say apart while a refused read waits to be asked again: the TypeScript core keeps the
    // thread read as it asked it (station/sync.ts `read`: `putRead` and `#heldReads` before the answer, kept until the
    // station's next summary says otherwise), the Pion core never writes it before a 2xx and takes back what it held
    // (cc_read_recovery.pion `rollback_viewer_mark_read`): its row and its thread are unread again.
    const unreadOf = (v) => v.days[0].items[0].unread;
    assert.deepEqual(pair.values(5).map(unreadOf), [false, true], "the row after a refused read");
    assert.deepEqual(pair.values(1).map((v) => v.thread.unread), [0, 2], "the thread after a refused read");
    same(pair, 5, "the list once the read was refused", (v) => ({ ...v, days: v.days.map((d) => ({ ...d, items: d.items.map((i) => ({ ...i, unread: null })) })) }));
    same(pair, 1, "the chat once the read was refused", (v) => ({ ...v, thread: { ...v.thread, unread: null } }));
    // (the page leaves and comes back: each asks again, the TypeScript core on its retry's time, the Pion core at once)
    await pair.say({ id: 3, call: "client.focus", params: { visible: false } });
    await pair.say({ id: 4, call: "client.focus", params: { visible: true, focused: true, chat: { station: "ws/st", thread: 7, end: true } } });
    await pair.pass(90_000);
    assert.deepEqual(pair.asked(/^PUT \/threads\/7\/read/), [2, 2], "each asked once more, and taken");
    same(pair, 5, "the list read again");
    same(pair, 1, "the chat read again");
    // (the station says it read, as another device of the person's read it)
    await pair.tell("read", { thread: 7, n: 3 });
    same(pair, 5, "the list told read");
    same(pair, 1, "the chat told read");
  } finally {
    pair.close();
  }
});

function pickerStation() {
  const answers = base();
  const model = "gpt-6-astra";
  const profiles = ["p1", "p2"].map((id) => ({
    id, name: id + "@example.com", runtime: "codex", runtimes: ["codex"], models: [model], access: { kind: "subscription" }, check: { state: "ok" },
  }));
  answers["GET /overview"] = { ...answers["GET /overview"], profiles, accountSubsets: true };
  Object.assign(answers["GET /chats?shared=1"][0].agents[0], { runtime: "codex", model });
  const session = { ...answers["GET /sessions"][0], runtime: "codex", model, profile: "p1" };
  answers["GET /sessions"] = [session];
  answers["GET /sessions/k1"].session = session;
  return answers;
}

test("a session picker leaves an unknown account selection alone when saving effort", async () => {
  const pair = await Pair.of("session-save", () => {
    const answers = pickerStation();
    answers["GET /sessions"] = status(503, {});
    answers["GET /sessions/k1"] = status(503, {});
    answers["POST /sessions/k1/settings"] = { ok: true };
    return answers;
  });
  try {
    await pair.tell("overview", pair.answers[0]["GET /overview"]);
    const params = { station: "ws/st", of: "session:k1" };
    await pair.say({ id: 1, subscribe: { topic: "pick", ...params } });
    await pair.say({ id: 2, call: "pick.save", params: { ...params, effort: "medium" } });
    const writes = [pair.ts, pair.station].map(({ host }) => host.requests
      .filter((r) => r.method === "POST" && r.url.endsWith("/sessions/k1/settings"))
      .map((r) => JSON.parse(new TextDecoder().decode(r.body))));
    assert.deepEqual(writes, [[{ model: "gpt-6-astra", effort: "medium" }], [{ model: "gpt-6-astra", effort: "medium" }]]);
  } finally {
    pair.close();
  }
});

test("the open session picker follows the current account and a later pin", async () => {
  const pair = await Pair.of("session-pick", pickerStation);
  const selection = (v) => ({ current: v.accounts.find((a) => a.current)?.id, pinned: v.draft.profile, repick: v.repick });
  try {
    await pair.say({ id: 1, subscribe: { topic: "session", station: "ws/st", key: "k1" } });
    await pair.say({ id: 2, subscribe: { topic: "pick", station: "ws/st", of: "session:k1" } });
    await pair.tell("overview", pair.answers[0]["GET /overview"]);
    const auto = same(pair, 2, "automatic allocation", selection);
    assert.equal(auto.current, "p1");
    assert.ok(auto.repick);
    await pair.tell("session", { ...pair.answers[0]["GET /sessions"][0], profile: "p2", profilePinned: true });
    assert.deepEqual(same(pair, 2, "pinned account", selection), { current: "p2", pinned: "p2", repick: undefined });
  } finally {
    pair.close();
  }
});

test("a second agent joins a chat and a new chat comes: sessions and threads merged into the list", async () => {
  const pair = await Pair.of("merge", base);
  try {
    await pair.say({ id: 5, subscribe: { topic: "chats", scope: "ws" } });
    await pair.say({ id: 1, subscribe: { topic: "chat", station: "ws/st", thread: 7 } });
    same(pair, 5, "the list before");
    const now = chatsOf([
      { thread: 7, title: "部署", agents: [{ key: "k1" }, { key: "k2", process: "warm" }], lastActiveAt: 9, last: { seq: 3 } },
      { thread: 9, title: "登录", agents: [{ key: "k3" }], lastActiveAt: 10, last: { seq: 1, text: "修一下登录" }, unread: true },
    ]);
    for (const answers of pair.answers) Object.assign(answers, now, { "GET /threads/9/entries?limit=50": { first: 1, last: 1, entries: [{ ...said(1, 10), thread: 9 }] } });
    await pair.tell("session", now["GET /sessions"][1]);
    same(pair, 5, "a session alone");
    await pair.tell("thread", { id: 7, sessions: now["GET /threads"][0].sessions });
    await pair.tell("chat-shared", now["GET /chats?shared=1"][0]);
    same(pair, 5, "bound to its thread");
    same(pair, 1, "its chat");
    await pair.tell("session", now["GET /sessions"][2]);
    await pair.tell("thread", { id: 9, entries: [{ ...said(1, 10), thread: 9 }] });
    await pair.tell("chat-shared", now["GET /chats?shared=1"][1]);
    await pair.pass(2000);
    same(pair, 5, "a new chat with its first message");
  } finally {
    pair.close();
  }
});

test("prefs: the language and the workspace set, and every page after them", async () => {
  const pair = await Pair.of("prefs", base);
  try {
    await pair.say({ id: 6, subscribe: { topic: "prefs" } });
    await pair.say({ id: 1, subscribe: { topic: "chat", station: "ws/st", thread: 7 } });
    await pair.say({ id: 5, subscribe: { topic: "chats", scope: "ws" } });
    // The one thing the cores say apart of the prefs: where none is kept, the Pion core says the workspace it runs in
    // (`prefs_view.pion` `default_workspace`, which `core_runtime` holds the account's mounted workspace to), the
    // TypeScript core none (`prefs.ts` `shown`: as kept).
    assert.deepEqual(pair.values(6).map((v) => v.workspace), [undefined, "ws"]);
    same(pair, 6, "the device's prefs", (v) => ({ ...v, workspace: v.workspace === "ws" ? undefined : v.workspace }));
    for (const [i, params] of [{ workspace: "ws" }, { otherWorkspaces: true }, { language: "en" }, { language: "ja" }, { language: "zh" }].entries()) {
      // (the TypeScript core's tests hold its words' language, `helpers.ts` `holdLanguage`: here it follows the prefs
      // as `prefs.ts` `followLang` has it follow them in the app)
      if (params.language) setCurrent(params.language);
      await pair.say({ id: 20 + i, call: "prefs.set", params });
      const said = JSON.stringify(params);
      same(pair, 6, `prefs after ${said}`);
      // (the pages say it at once. What the cores keep worded beside a record, a list's rows and a message's times, is
      // worded again as the core's language follows the prefs, which the TypeScript core's tests hold: compared where
      // the language does not change)
      const unworded = (v) => ({ ...v, messages: v.messages.map((m) => ({ ...m, time: null })), thread: { ...v.thread, lastMessage: null, time: null } });
      const kept = !params.language || params.language === "zh";
      same(pair, 1, `the chat after ${said}`, kept ? (v) => v : unworded);
      await pair.pass(60_000);
      same(pair, 1, `the chat a minute after ${said}`, kept ? (v) => v : unworded);
      if (kept) same(pair, 5, `the list a minute after ${said}`);
    }
  } finally {
    pair.close();
  }
});

test("the stream's cursor: told where the log is, resumed from the last event, and what it says after", async () => {
  const pair = await Pair.of("cursor", () => ({ ...base(), "GET /threads/7/entries?limit=50": { first: 1, last: 3, entries: [said(1), said(2), said(3)] } }), (s) => {
    s.gate.marks = true;
    s.gate.resumes = true;
  });
  try {
    await pair.say({ id: 1, subscribe: { topic: "chat", station: "ws/st", thread: 7 } });
    await pair.say({ id: 5, subscribe: { topic: "chats", scope: "ws" } });
    await pair.tell("thread", { id: 7, entries: [said(4, 4)] }, "abcdef.4");
    same(pair, 1, "told a message");
    // (a stream told an event and ended: each opens it again from that event)
    await pair.end();
    await pair.pass(5000);
    const [tsPaths, piPaths] = await pair.opened();
    const since = (p) => /since=([^&]*)/.exec(p)?.[1] ?? null;
    assert.deepEqual(piPaths.map(since), tsPaths.map(since), `the cursors each stream was opened from: ${JSON.stringify([tsPaths, piPaths])}`);
    assert.equal(since(tsPaths.at(-1)), "abcdef.4");
    await pair.tell("thread", { id: 7, entries: [said(5, 5)] }, "abcdef.5");
    same(pair, 1, "told a message on the resumed stream");
    await pair.tell("read", { thread: 7, n: 5 }, "abcdef.6");
    same(pair, 1, "told on the resumed stream");
    same(pair, 5, "the list after it");
    // (ended once more: from the newest)
    await pair.end();
    await pair.pass(5000);
    const [tsAgain, piAgain] = await pair.opened();
    assert.deepEqual(piAgain.map(since), tsAgain.map(since));
    assert.equal(since(tsAgain.at(-1)), "abcdef.6");
    // (a stream that says nothing for long is let go and opened again, from where it was)
    await pair.pass(120_000);
    const [tsQuiet, piQuiet] = await pair.opened();
    assert.deepEqual(piQuiet.map(since), tsQuiet.map(since), `after a quiet stream: ${JSON.stringify([tsQuiet, piQuiet])}`);
    same(pair, 1, "the chat after a quiet stream");
  } finally {
    pair.close();
  }
});

// (the account's workspaces as the cloud says them reach each core by its own way here, the TypeScript core's from its
// cloud's answers and the Pion core's as the rig hands them over: what the pages of each workspace say is compared)
test("another workspace beside: what each says stays its own, as the one in view moves", async () => {
  const pair = await Pair.of("workspaces", base, undefined, [{ id: "w2", name: "Lab", role: "member" }]);
  try {
    await pair.say({ id: 5, subscribe: { topic: "chats", scope: "ws" } });
    await pair.say({ id: 8, subscribe: { topic: "chats", scope: "w2" } });
    await pair.say({ id: 9, subscribe: { topic: "workspaceMarks" } });
    same(pair, 5, "the first's list");
    same(pair, 8, "the other's list: none of the first's chats");
    assert.deepEqual(pair.values(8).map((v) => v.days.length), [0, 0]);
    same(pair, 9, "the marks of each");
    await pair.tell("thread", { id: 7, entries: [said(4, 4)] });
    for (const [i, ws] of ["w2", "ws"].entries()) {
      await pair.say({ id: 30 + i, call: "prefs.set", params: { workspace: ws } });
      await pair.pass(2000);
      same(pair, 5, `the first's list, ${ws} in view`);
      same(pair, 8, `the other's list, ${ws} in view`);
      same(pair, 9, `the marks, ${ws} in view`);
    }
  } finally {
    pair.close();
  }
});

// (the jobs' chats as each core finds them, `data.ts` `chatsOfJobs`, `cc_job_chats.pion`: a job's session a chat's id,
// listed or archived; a chat's own session; a sub-agent's, among a chat's agents alone; one no chat has; one that is an
// archived chat's id and a listed chat's session at once, where the listed one comes first; a job that names its chat)
test("jobs' chats: by a chat's id listed or archived, its session, a sub-agent's, none, and a listed one before an archived one", async () => {
  const startedAt = 1;
  const job = (id, session, more = {}) => ({ id, session, name: `job ${id}`, command: `run ${id}`, state: "running", port: null, startedAt, notices: [], ...more });
  const jobs = [
    job("j-id", "c-a"),
    job("j-session", "k-a"),
    job("j-sub", "k-sub"),
    job("j-archived", "c-arch"),
    job("j-none", "nope"),
    job("j-both", "c-x"),
    job("j-chat", "k-other", { chat: { id: "c-a", title: "部署", archived: false } }),
  ];
  const answers = () => {
    const listed = chatsOf([
      { thread: 7, title: "部署", agents: [{ key: "k-a" }], lastActiveAt: 7, last: { seq: 3 } },
      { thread: 8, title: "子代理", agents: [{ key: "k-b" }, { key: "k-sub" }], lastActiveAt: 8, last: { seq: 1 }, mine: false },
      { thread: 9, title: "同名", agents: [{ key: "c-x" }], lastActiveAt: 9, last: { seq: 1 } },
    ]);
    // (a chat's id apart from its session: the first one's)
    listed["GET /chats?shared=1"][0].id = "c-a";
    const archivedRow = (id, session, title, at) => ({ id, session, thread: null, title, agents: [{ key: session, runtime: "claude", model: null, effort: null, process: "cold", pending: 0, lastTurn: null }], last: null, lastActiveAt: at, archived: { at, by: "manual", alone: false } });
    return {
      ...base(),
      ...listed,
      "GET /chats?archived=1": [archivedRow("c-arch", "k-arch", "旧的", 5), archivedRow("c-x", "k-x", "旧的同名", 4)],
      "GET /jobs": jobs,
    };
  };
  const pair = await Pair.of("jobs-chats", answers, (s) => {
    // (two members: whose a job is comes of its chat, `mine`)
    s.cloud.also = { members: [{ id: "s1", email: "a@x.com", name: "A", role: "owner" }, { id: "s2", email: "b@x.com", name: "B", role: "member" }] };
  });
  try {
    await pair.pi.call("budget.stationJobs", { station: "ws/st", body: jobs });
    await pair.say({ id: 2, subscribe: { topic: "archive", scope: "ws" } });
    await pair.say({ id: 5, subscribe: { topic: "longJobs", scope: "ws", every: true } });
    await pair.say({ id: 6, subscribe: { topic: "fleet", scope: "ws" } });
    await pair.say({ id: 7, subscribe: { topic: "chatJobs", station: "ws/st", thread: 7 } });
    await pair.pass(2000);
    const chatsOfJobs = same(pair, 5, "the long jobs and their chats", (v) => v);
    same(pair, 6, "the fleet");
    same(pair, 7, "a chat's jobs");
    assert.ok(JSON.stringify(chatsOfJobs).includes("c-arch"), `the archived chat is named: ${JSON.stringify(chatsOfJobs).slice(0, 600)}`);
    // (a job told again as it is held changes nothing; one moved is told)
    await pair.tell("job", jobs[0]);
    same(pair, 5, "a job told again as held");
    await pair.tell("job", { ...jobs[2], name: "job j-sub moved" });
    same(pair, 5, "a job moved");
    same(pair, 6, "the fleet after a job moved");
  } finally {
    pair.close();
  }
});

const version = (text) => createHash("sha256").update(text).digest().subarray(0, 8).toString("base64").slice(0, 11);
const preview = (name, inlinePreview, path = "/w/" + name) => ({ name, path, size: Buffer.byteLength(inlinePreview), inlinePreview });
const placed = (n, ...attachments) => ({ ...said(n), text: attachments.map((a) => "[看](" + a.name + ")").join("\n\n"), attachments });
const chat = { topic: "chat", station: "ws/st", thread: 7 };
function previewPair(name, entries, read = entries.length) {
  const last = entries.length;
  return Pair.of(name, () => ({
    ...base(),
    "GET /threads": [threadView(7, last, read, last - read)],
    "GET /chats?marks=1": { ...MARKS, reads: { "7": read } },
    "GET /threads/7/entries?limit=50": { first: 1, last, entries },
    [`GET /threads/7/entries?from=1&to=${last}`]: { first: 1, last, entries },
  }));
}

test("inline previews in chat and compact chat: first page, addition and removal by edit", async () => {
  const a = preview("a.mbui", '{"title":"检查进度","root":["检查完成"]}');
  const b = preview("b.mbui", '{"title":"发布计划","root":["明日发布"]}');
  const c = preview("mini.html", "<p>你好</p>\n");
  const pair = await previewPair("inline", [said(1), said(2), {
    ...placed(3, a, b), text: "本次进展\n\n[检查](a.mbui)\n\n后续安排\n\n[发布](b.mbui)\n\n以上为本周汇总",
  }]);
  try {
    function check(id, stage, sources, bytes, delta) {
      const { inlinePreviews, ...rest } = same(pair, id, stage);
      assert.deepEqual(inlinePreviews, sources);
      assert.deepEqual(rest.messages[2].attachments.map((f) => f.pv), sources ? [version(a.inlinePreview), version(b.inlinePreview)] : []);
      assert.deepEqual(rest.messages[3]?.attachments[0]?.pv, stage === "append" ? version(c.inlinePreview) : undefined);
      assert.doesNotMatch(JSON.stringify(rest), /inlinePreview|检查完成|明日发布|<p>你好/);
      for (const core of ["ts", "pion"]) {
        const frames = pair.wire.filter((f) => f.core === core && f.id === id && f.sideBytes);
        assert.equal(frames.length, bytes ? 1 : 0);
        for (const f of frames) {
          assert.equal(f.delta, delta);
          assert.equal(f.sideBytes, bytes);
          assert.ok(f.jsonBytes + f.sideBytes <= (delta ? 4096 : 32768));
          console.log(stage, core, "JSON", f.jsonBytes, "side", f.sideBytes, "total", f.jsonBytes + f.sideBytes);
        }
      }
    }
    for (const id of [1, 2]) {
      await pair.say({ id, subscribe: id === 1 ? chat : { ...chat, compact: true } });
      check(id, "first", { [a.path]: a.inlinePreview, [b.path]: b.inlinePreview }, a.size + b.size, false);
    }
    pair.wire.length = 0;
    await pair.tell("thread", { id: 7, entries: [placed(4, c)] });
    for (const id of [1, 2]) check(id, "append", { [a.path]: a.inlinePreview, [b.path]: b.inlinePreview, [c.path]: c.inlinePreview }, c.size, true);
    pair.wire.length = 0;
    await pair.tell("thread", { id: 7, entries: [3, 4].map((target) => ({ ...said(target + 2), kind: "edit", target, text: "已更新", attachments: [] })) });
    for (const id of [1, 2]) check(id, "edit", undefined, 0, true);
  } finally {
    pair.close();
  }
});

test("inline previews: the full side buffer is delivered once on open or append, in both chat layouts", async () => {
  for (const count of [1, 4]) {
    const files = Array.from({ length: count }, (_, i) => preview("file" + i + ".html", String(i) + "x".repeat(16384 / count - 1)));
    const expected = Object.fromEntries(files.map((file) => [file.path, file.inlinePreview]));
    const report = placed(2, ...files);
    for (const append of [false, true]) {
      const pair = await previewPair("max-" + count + "-" + append, append ? [said(1)] : [said(1), report]);
      try {
        pair.measureChatFrames = true;
        for (const id of [1, 2]) await pair.say({ id, subscribe: id === 1 ? chat : { ...chat, compact: true } });
        if (append) {
          for (const id of [1, 2]) assert.deepEqual(same(pair, id, "existing chat").messages.map((m) => m.text), [said(1).text]);
          pair.wire.length = 0;
          await pair.tell("thread", { id: 7, entries: [report] });
        }
        for (const following of [false, true]) {
          if (following) {
            pair.wire.length = 0;
            await pair.tell("thread", { id: 7, entries: [said(3)] });
          }
          const delta = append || following;
          const stage = following ? "next" : append ? "append" : "open";
          for (const id of [1, 2]) {
            const page = same(pair, id, stage);
            assert.deepEqual(page.messages.map((m) => m.text), [said(1).text, report.text, ...(following ? [said(3).text] : [])]);
            assert.deepEqual(page.inlinePreviews, expected);
            for (const core of ["ts", "pion"]) {
              const frames = pair.wire.filter((f) => f.core === core && f.id === id);
              assert.equal(frames.length, 1, core + " " + stage);
              const [frame] = frames;
              assert.equal(frame.delta, delta);
              assert.equal(frame.sideBytes, following ? 0 : 16384);
              assert.ok(frame.jsonBytes <= (delta ? 4096 : 32768));
              console.log(count, append ? "append" : "open", stage, id === 1 ? "chat" : "compact", core,
                "JSON", frame.jsonBytes, "side", frame.sideBytes, "total", frame.jsonBytes + frame.sideBytes);
            }
          }
        }
      } finally {
        pair.close();
      }
    }
  }
});

test("inline previews: missing and invalid sources, duplicate, quoted, unplaced and other authors", async () => {
  const f = { ...preview("a.HTM", "秘密"), pv: "AAAAAAAAAAA" };
  const pair = await previewPair("invalid", [
    placed(1, { ...f, inlinePreview: undefined }),
    placed(2, { ...f, inlinePreview: 42 }),
    placed(3, { ...f, size: 2 }, { ...f, path: "/w/dup" }),
    { ...placed(4, f), text: "no link" },
    { ...placed(5, f), authorKind: "person", author: "a@x.com" },
    { ...placed(6, f), quotes: [{ file: f.name, author: "k1", text: "quoted", comment: "look" }] },
    placed(7, preview("nil.html", ""), preview("bad.html", "a\0b"), preview("a.txt", "txt"), preview("a.html", "x", " ")),
  ]);
  try {
    await pair.say({ id: 1, subscribe: chat });
    const v = same(pair, 1, "no sources");
    assert.equal(v.messages.length, 7);
    assert.doesNotMatch(JSON.stringify(v), /inlinePreview|"pv"|秘密/);
    assert.ok(pair.wire.every((f) => !f.sideBytes));
  } finally {
    pair.close();
  }
});

test("inline previews: last four by default, from the first unread forward then backward", async () => {
  const entries = Array.from({ length: 6 }, (_, i) => placed(i + 1, preview("page.MBUI", String(i), "/w/" + i)));
  for (const [read, order] of [[6, [5, 4, 3, 2]], [1, [1, 2, 3, 4]], [4, [4, 5, 3, 2]]]) {
    const pair = await previewPair("order" + read, entries, read);
    try {
      await pair.say({ id: 1, subscribe: chat });
      const v = same(pair, 1, "read " + read);
      assert.deepEqual(v.messages.map((m) => m.attachments[0]?.pv), entries.map((_, i) => version(String(i))));
      assert.equal(v.at, read === 6 ? undefined : read + 1);
      assert.deepEqual(v.inlinePreviews, Object.fromEntries(order.map((i) => ["/w/" + i, String(i)])));
    } finally {
      pair.close();
    }
  }
});

test("inline previews: exact UTF-8 and quoted path limits, skipping a file without truncation", async () => {
  const path = '/"' + "x".repeat(1019);
  assert.equal(Buffer.byteLength(JSON.stringify(path)), 1024);
  const a = preview("a.html", "🌊".repeat(4096), path);
  const pair = await previewPair("limits", [placed(1, preview("c.htm", "other")), placed(2, a), placed(3,
    preview("b.html", "x", path + "y"), preview("d.htm", a.inlinePreview + "x"))]);
  try {
    await pair.say({ id: 1, subscribe: chat });
    assert.deepEqual(same(pair, 1, "limits").inlinePreviews, { [path]: a.inlinePreview });
    assert.deepEqual(pair.wire.filter((f) => f.sideBytes).map((f) => f.sideBytes), [16384, 16384]);
  } finally {
    pair.close();
  }
});

test("inline previews stay out of both cores' stored thread summaries on message and edit", async () => {
  const pair = await previewPair("summary", [said(1)]);
  try {
    await pair.say({ id: 1, subscribe: chat });
    const image = { name: "a.png", path: "/w/a.png", size: 33, width: 4, height: 5 };
    const query = "SELECT json FROM thread WHERE station = ? AND id = ?";
    const args = ["ws/st", 7];
    for (const n of [2, 3]) {
      const file = { name: "page.html", path: "/w/" + n + "/page.html", size: 8 };
      const entry = {
        ...placed(n, { ...file, inlinePreview: n === 2 ? "<p>a</p>" : "<p>b</p>" }, image),
        ...(n === 2 ? { declared: "final", ending: "all_done" } : { kind: "edit", target: 2 }),
      };
      await pair.tell("thread", { id: 7, entries: [entry] });
      await Effect.runPromise(pair.ts.core.inner.data.written);
      const ts = [...pair.ts.host.sqls.values()].flatMap((db) => db.all("SELECT 1 FROM sqlite_master WHERE name = 'thread'").length ? db.all(query, args) : []);
      const pion = pair.sql.all(query, args);
      const expected = {
        agentIdentity: null, seq: 2, thread: 7, ts: "2.0", authorKind: "agent", author: "k1", authorName: null,
        text: entry.text, attachments: [file, image], quotes: [], declared: "final", ending: "all_done", createdAt: 2, editedAt: null,
      };
      for (const rows of [ts, pion]) {
        assert.equal(rows.length, 1);
        assert.doesNotMatch(rows[0][0], /inlinePreview|"pv"/);
        assert.deepEqual(JSON.parse(rows[0][0]).lastMessage, expected);
      }
    }
  } finally {
    pair.close();
  }
});

test("inline previews: 50 uploads read only the chosen source, ordinary appends read none", async () => {
  const files = Array.from({ length: 50 }, (_, i) => preview("one.html", String(i).padStart(2, "0") + "x".repeat(16382), "/w/" + i));
  const pair = await previewPair("split", files.map((f, i) => placed(i + 1, f)));
  try {
    const dbs = [pair.ts.core.inner.data.of(chat.station).sql, pair.sql];
    const reads = dbs.map((db) => {
      const all = db.all.bind(db);
      const got = [];
      db.all = (stmt, args) => {
        const rows = all(stmt, args);
        if (/\bentry_preview\b/.test(stmt)) got.push(rows);
        return rows;
      };
      return got;
    });
    await pair.say({ id: 1, subscribe: chat });
    const full = same(pair, 1, "full window");
    assert.deepEqual(full.inlinePreviews, { "/w/49": files[49].inlinePreview });
    const versions = files.map((f) => version(f.inlinePreview));
    assert.deepEqual(full.messages.map((m) => m.attachments[0]?.pv), versions);
    for (const got of reads) {
      assert.equal(got.length, 1, "one batch of chosen originals");
      assert.equal(got[0].length, 1);
      assert.ok(JSON.stringify(got[0]).length < 16500);
      got.length = 0;
    }
    await pair.tell("thread", { id: 7, entries: [said(51)] });
    const appended = same(pair, 1, "plain append");
    assert.deepEqual(appended.inlinePreviews, { "/w/49": files[49].inlinePreview });
    assert.deepEqual(appended.messages.map((m) => m.attachments[0]?.pv), [...versions, undefined]);
    assert.deepEqual(reads, [[], []]);
    await Effect.runPromise(pair.ts.core.inner.data.written);
    for (const db of dbs) {
      const rows = db.all("SELECT json FROM entry WHERE station = 'ws/st' AND thread = 7");
      assert.equal(rows.length, 51);
      assert.ok(rows.every(([json]) => json.length < 1024));
      assert.equal(Number(db.all("SELECT count(*) FROM entry_preview")[0][0]), 50);
    }
  } finally {
    pair.close();
  }
});

test("inline previews: replacing a source of equal length, editing and removing it", async () => {
  const page = (n, text) => placed(n, preview("a.html", text));
  const pair = await previewPair("replace-source", [page(1, "old")]);
  try {
    await pair.say({ id: 1, subscribe: chat });
    const check = (text) => {
      const v = same(pair, 1, text);
      assert.deepEqual(v.inlinePreviews, { "/w/a.html": text });
      assert.deepEqual(v.messages[0].attachments[0].pv, version(text));
    };
    check("old");
    for (const text of ["new", "new", "end"]) {
      await pair.tell("thread", { id: 7, entries: [page(1, text)] });
      check(text);
    }
    await pair.tell("thread", { id: 7, entries: [{ ...page(2, "now"), kind: "edit", target: 1 }] });
    check("now");
    await pair.tell("thread", { id: 7, entries: [{ ...page(3, "bad"), kind: "edit", target: 1,
      attachments: [{ ...preview("a.html", "bad"), inlinePreview: [2, "a".repeat(64)] }] }] });
    assert.doesNotMatch(JSON.stringify(same(pair, 1, "invalid")), /inlinePreview|"pv"/);
  } finally {
    pair.close();
  }
});

test("inline previews: versions follow attachment ordinals across path reuse and budget eviction", async () => {
  const file = preview("a.html", "old");
  const pair = await previewPair("versions", [
    placed(1, file),
    placed(2, preview("skip.txt", "skip"), file, { ...file, path: "/w/other" }, preview("b.htm", "new", file.path)),
    placed(3, ...["", "constructor", "prototype", "__proto__"].map((path, i) => preview(i + ".html", "bad", path))),
  ]);
  try {
    await pair.say({ id: 1, subscribe: chat });
    const first = same(pair, 1, "placed");
    assert.deepEqual(first.inlinePreviews, { [file.path]: "old" });
    const versions = [[version("old")], [undefined, version("old"), undefined, version("new")], Array(4).fill(undefined)];
    assert.deepEqual(first.messages.map((m) => m.attachments.map((f) => f.pv)), versions);
    const large = preview("big.mbui", "x".repeat(16384));
    await pair.tell("thread", { id: 7, entries: [placed(4, large)] });
    const next = same(pair, 1, "evicted");
    assert.deepEqual(next.inlinePreviews, { [large.path]: large.inlinePreview });
    assert.deepEqual(next.messages.map((m) => m.attachments.map((f) => f.pv)), [...versions, [version(large.inlinePreview)]]);
  } finally {
    pair.close();
  }
});

test("inline previews: a placed file without a version is given none, and another owner's original is carried for its own", async () => {
  const x = preview("x.html", "one", "/shared/x");
  const y = preview("y.html", "two", "/shared/y");
  const z = preview("z.html", "old", "/shared/z");
  const w = preview("w.html", "own"); // Both authors' /w files resolve to k1.
  const bare = ({ name, path, size }) => ({ name, path, size });
  for (const reverse of [false, true]) {
    const other = { ...placed(reverse ? 8 : 1, bare(x)), author: "k2" };
    const source = placed(reverse ? 1 : 8, x, y, z, w);
    const entries = [
      reverse ? source : other,
      { ...placed(2, bare(y)), author: "k2", text: "not placed" },
      { ...placed(3, bare(y)), author: "k2", quotes: [{ file: y.name, author: "k1", text: "quoted", comment: "look" }] },
      { ...placed(4, { ...z, inlinePreview: "new" }), author: "k2" },
      { ...placed(5, bare(w)), author: "k2" },
      placed(6, bare(y)),
      placed(7, bare(x)),
      reverse ? other : source,
    ];
    const pair = await previewPair("owner-" + reverse, entries);
    try {
      const reads = [pair.ts.core.inner.data.of(chat.station).sql, pair.sql].map((db) => {
        const all = db.all.bind(db);
        const keys = [];
        db.all = (stmt, args) => {
          if (/\bentry_preview\b/.test(stmt)) keys.push(...JSON.parse(args[0]));
          return all(stmt, args);
        };
        return keys;
      });
      for (const id of [1, 2]) {
        await pair.say({ id, subscribe: id === 1 ? chat : { ...chat, compact: true } });
        const page = same(pair, id, "overlap " + reverse);
        assert.equal(page.messages[other.n - 1].attachments[0].owner, "k2");
        assert.equal(page.messages[other.n - 1].attachments[0].pv, undefined);
        assert.equal(page.messages[4].attachments[0].owner, "k1");
        assert.deepEqual(page.messages[source.n - 1].attachments.map((f) => f.pv), [x, y, z, w].map((f) => version(f.inlinePreview)));
        assert.equal(page.messages[3].attachments[0].pv, version("new"));
        // (the app takes text by a placement's version alone: the unversioned placements of these paths read their files)
        assert.deepEqual(page.inlinePreviews, { [x.path]: "one", [y.path]: "two", [z.path]: reverse ? "new" : "old", [w.path]: "own" });
      }
      for (const keys of reads) assert.ok(keys.length > 0);
    } finally {
      pair.close();
    }
  }
});

test("inline previews: a page still carrying the original agrees with a split entry", async () => {
  const file = preview("a.html", "<p>例🌊</p>");
  const pair = await previewPair("unsplit", [placed(1, file)]);
  try {
    // Let Pion see the page as it was before separation. TS reads the local marker and its original.
    const marker = JSON.stringify([1, createHash("sha256").update(file.inlinePreview).digest("hex")]);
    const all = pair.sql.all;
    let restored = false;
    pair.sql.all = (query, params) => {
      const rows = all(query, params);
      if (!/\bentry\b/.test(query)) return rows;
      return rows.map((row) => row.map((v) => {
        if (typeof v !== "string" || !v.includes(marker)) return v;
        restored = true;
        return v.replace(marker, JSON.stringify(file.inlinePreview));
      }));
    };
    await pair.say({ id: 1, subscribe: chat });
    assert.ok(restored);
    const expected = version(file.inlinePreview);
    assert.deepEqual(same(pair, 1, "original").messages[0].attachments[0].pv, expected);
    await pair.tell("thread", { id: 7, entries: [said(2)] });
    assert.deepEqual(same(pair, 1, "append").messages[0].attachments[0].pv, expected);
  } finally {
    pair.close();
  }
});

test("inline previews by session: missing, malformed or unreadable originals leave the file placed", async () => {
  for (const failure of ["missing", "malformed", "unreadable"]) {
    const file = preview("a.html", "abc");
    const pair = await previewPair("fallback-" + failure, [placed(1, file)]);
    try {
      const reads = [pair.ts.core.inner.data.of(chat.station).sql, pair.sql].map((db) => {
        const all = db.all.bind(db);
        let count = 0;
        db.all = (query, params) => {
          if (!/\bentry_preview\b/.test(query)) return all(query, params);
          count++;
          if (failure === "unreadable") throw new Error("file read failed");
          return failure === "missing" ? [] : [[0, "x"]];
        };
        return () => count;
      });
      await pair.say({ id: 1, subscribe: { topic: "chat", station: chat.station, session: "k1" } });
      const value = same(pair, 1, failure);
      assert.deepEqual(reads.map((n) => n() > 0), [true, true]);
      assert.equal(value.inlinePreviews, undefined);
      assert.deepEqual(value.messages[0].placed, [file.name]);
      assert.deepEqual(value.messages[0].attachments[0].pv, version(file.inlinePreview));
      assert.equal(value.messages[0].attachments[0].path, file.path);
    } finally {
      pair.close();
    }
  }
});

/// How each send said since ended, as both cores' `chat.send.e2e` spans say it: its outcome, where it failed (its
/// `error.type`, none where it says none) and whether it is failed.
async function sendEnds(pair, bodies) {
  // (both clocks on together, only so the TypeScript core's batch goes out: `Pair.pass`)
  await pair.pass(10_000);
  const spans = bodies.splice(0).flatMap((b) => b.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((x) => x.spans))).filter((x) => x.name === "chat.send.e2e");
  const attr = (x, k) => x.attributes.find((a) => a.key === k)?.value.stringValue ?? null;
  const ts = spans.map((x) => ({ outcome: attr(x, "stillfail.outcome"), why: attr(x, "error.type"), failed: x.status.code === 2 }));
  const pi = await pair.pi.call("stateful.sends", {});
  return [ts, pi];
}

test("a send that failed: both cores say it failed, and where, in the same word, of the same station's answers", async () => {
  // refused: the station answers the POST 503; moving: 409 as its chat is being moved (kept for the person to send
  // again, never sent again by itself); unanswered: the station is not reached for it; answered: acknowledged, then
  // nothing heard for 30 s (no error.type)
  for (const mode of ["refused", "moving", "unanswered", "answered"]) {
    const pair = await Pair.of(`send-fails-${mode}`, () => ({
      ...base(),
      "POST /threads/7/messages": mode === "refused" ? status(503, { error: "secret words", code: "secret_code" })
        : mode === "moving" ? status(409, { error: "moving", errorCode: { key: "station.refused.chat.moving" } })
          : { n: 4 },
    }), (st) => {
      if (mode === "unanswered") stationLater(st.host, (req) => req.method === "POST" && req.url.endsWith("/threads/7/messages") ? Promise.reject(new Error("secret transport words")) : undefined);
    }, [], 1);
    try {
      const bodies = [];
      pair.ts.core.inner.tracer.setExport((b) => Effect.sync(() => void bodies.push(JSON.parse(new TextDecoder().decode(b)))));
      await pair.say({ id: 1, call: "client.reports", params: { on: true } });
      const [tsBefore, piBefore] = await sendEnds(pair, bodies);
      assert.deepEqual([tsBefore, piBefore], [[], []], `${mode}: no send before it is sent`);
      await pair.say({ id: 2, call: "chat.send", params: { station: "ws/st", thread: 7, text: "hello private message" } });
      if (mode === "answered") await pair.pass(30_000);
      const [ts, pi] = await sendEnds(pair, bodies);
      const want = mode === "refused" || mode === "moving" ? [{ outcome: "failed", why: "post_refused", failed: true }]
        : mode === "unanswered" ? [{ outcome: "failed", why: "post_failed", failed: true }]
          : [{ outcome: "timeout", why: null, failed: false }];
      assert.equal(ts.length, 1, `${mode}: one send ended, once: ${JSON.stringify(ts)}`);
      assert.equal(pi.length, 1, `${mode}: one send ended, once: ${JSON.stringify(pi)}`);
      assert.deepEqual(ts, want, `${mode}: the TypeScript core`);
      assert.deepEqual(pi, want, `${mode}: the Pion core says otherwise`);
      // (a refusal is never sent again by itself: one POST each)
      if (mode === "refused" || mode === "moving") assert.deepEqual(pair.asked(/^POST \/threads\/7\/messages$/), [1, 1], `${mode}: each core POSTed it once`);
    } finally {
      pair.close();
    }
  }
});

// A shared upload can change in place. The normal history stays at its original, closed
// span throughout: only the revision reads can give a client the corrected attachments.
const reportFile = preview("report.html", "old");
const noteFile = { name: "note.txt", size: 3, path: "/w/note.txt" };
const memo = (file) => ({
  ...said(1), ts: "l1", text: "发给 [记录](https://example.com/o/w/s/chat)：\n\n记录",
  letter: { way: "out", title: "记录", link: "https://example.com/o/w/s/chat" }, attachments: [file],
});
const revisionPages = [chat, { ...chat, compact: true }, { topic: "chat", station: chat.station, session: "k1" }];
function revisionStation() {
  const thread = { ...threadView(7, 3), letters: 1, lettersLast: 1 };
  const page = { first: 1, last: 3, entries: [said(1), placed(2, reportFile), said(3)] };
  return {
    ...base(), "GET /threads": [thread], "GET /threads/7": thread,
    "GET /threads/7/entries?limit=50": page, "GET /threads/7/entries?from=1&to=3": page,
    "GET /threads/7/entries?after=3&limit=50": { last: 3, entries: [] },
    "GET /threads/7/letters?from=1&to=1": { last: 1, letters: [memo(noteFile)] },
    "GET /threads/7/letters?after=1&limit=50": { last: 1, letters: [] },
    reads: [],
  };
}

function revisionReads(s, answers) {
  s.gate.resumes = s.gate.marks = true;
  // Include individual reads inside /batch as well as requests sent alone.
  stationReplies(s.host, (req) => {
    const path = req.url.replace(ORIGIN, "");
    if (!/^\/(?:changed\/threads|threads|sessions\/[^/]+\/(?:files|parts|peek|open))\b/.test(path)) return;
    const body = answers[req.method + " " + path];
    const rows = body?.entries ?? body?.letters;
    answers.reads.push({ path, ...(Array.isArray(rows) ? { rows: rows.map((r) => r.n), bytes: Buffer.byteLength(JSON.stringify(body)) } : {}) });
  });
}

async function revisionView(pair, counts, stage, file, letter, expected, writes) {
  await Effect.runPromise(pair.ts.core.inner.data.written);
  const dbs = [pair.ts.core.inner.data.of(chat.station).sql, pair.sql];
  const stored = dbs.map((db) => {
    const rows = (table) => db.all(`SELECT n, json FROM ${table} WHERE station = 'ws/st' AND thread = 7 ORDER BY n`).map(([n, json]) => [n, JSON.parse(json)]);
    const entries = rows("entry");
    assert.deepEqual(entries.map(([n]) => n), [1, 2, 3]);
    assert.deepEqual([entries[0][1].text, entries[2][1].text], [said(1).text, said(3).text]);
    return { file: entries[1][1].attachments[0], previews: rows("entry_preview"), letter: rows("letter")[0][1].attachments[0] };
  });
  const pages = revisionPages.map((_, i) => pair.values(i + 1).map((v) => ({
    files: v.messages[1].attachments, sources: v.inlinePreviews,
  })));
  const letters = pair.values(4).map((v) => v.chats[0].letters[0].attachments[0].path);
  const reads = pair.answers.map((a) => a.reads.splice(0));
  console.log(stage, JSON.stringify({ reads, pages, letters, stored }));
  for (const [i, requests] of reads.entries()) {
    assert.deepEqual(requests.filter((r) => r.path.includes("revisedAfter")).map((r) => [r.path, r.rows]).sort(), expected);
    if (writes) {
      const changed = dbs[i].all("SELECT DISTINCT log, n FROM touched ORDER BY log, n");
      assert.deepEqual(changed, writes, stage);
      dbs[i].exec("DELETE FROM touched");
      for (const r of requests) if (/\/(entries|letters)\b/.test(r.path) && !r.path.includes("revisedAfter")) assert.deepEqual(r.rows, [], r.path);
    }
  }
  assert.deepEqual(pair.asked(/\/sessions\/[^/]+\/(files|parts|peek|open)\b|^PUT .*\/read\b|^POST .*\/messages\b/), [0, 0]);
  const { inlinePreview: text, ...meta } = file;
  const hash = text && (await import("node:crypto")).createHash("sha256").update(text).digest("hex");
  for (const data of stored) {
    assert.deepEqual(data, {
      file: text ? { ...meta, inlinePreview: [2, hash] } : meta,
      previews: text ? [[2, { 0: text }]] : [],
      letter,
    });
  }
  for (const [i] of revisionPages.entries()) {
    // The chat's letter count can be absent on one core. Neither count may change.
    const page = same(pair, i + 1, stage, ({ letters, ...rest }) => rest);
    assert.deepEqual(pair.values(i + 1).map((v) => v.letters), counts[i], stage);
    assert.deepEqual(page.messages.map((m) => [m.seq, m.text, !!m.said]), [said(1), placed(2, reportFile), said(3)].map((e) => [e.n, e.text, false]));
    assert.deepEqual([page.firstEntry, page.lastEntry, page.thread.unread, page.unreadLine], [1, 3, 0, undefined]);
    assert.deepEqual(page.messages[1].attachments.map((a) => a.path), [file.path]);
    assert.deepEqual(page.inlinePreviews, text ? { [file.path]: text } : undefined);
    if (writes && expected.length) {
      const pv = text ? Buffer.from(hash, "hex").subarray(0, 8).toString("base64").replace(/=$/, "") : undefined;
      assert.equal(page.messages[1].attachments[0].pv, pv);
    }
  }
  assert.deepEqual(letters, [letter.path, letter.path]);
  const inbox = same(pair, 4, stage);
  assert.ok(inbox.whole);
  assert.equal(inbox.chats[0].letters[0].attachments[0].pv, undefined);
}

for (const mode of ["live", "resume", "missed", "unchanged", "legacy"]) {
  test("attachment revisions: " + mode, async () => {
    const pair = await Pair.of("revision-" + mode, revisionStation, revisionReads);
    try {
      for (const [i, subscribe] of revisionPages.entries()) await pair.say({ id: i + 1, subscribe });
      await pair.say({ id: 4, subscribe: { ...chat, topic: "chatLetters" } });
      await pair.say({ id: 5, call: "client.focus", params: { visible: true, focused: true, chat: { station: "ws/st", thread: 7, end: false } } });
      const tell = async (name, data, id) => {
        await pair.tell(name, data, id);
        await pair.pass(500);
      };
      await tell("chat-changed", { thread: 7 }, "abcdef.4");
      const counts = revisionPages.map((_, i) => pair.values(i + 1).map((v) => v.letters));
      await revisionView(pair, counts, mode + " original", reportFile, noteFile, []);
      for (const db of [pair.ts.core.inner.data.of(chat.station).sql, pair.sql]) {
        db.exec("CREATE TEMP TABLE touched (log TEXT, n INTEGER)");
        for (const log of ["entry", "letter"]) for (const op of ["INSERT", "UPDATE", "DELETE"]) {
          db.exec(`CREATE TEMP TRIGGER touched_${log}_${op} AFTER ${op} ON ${log} BEGIN INSERT INTO touched VALUES ('${log}', ${op === "DELETE" ? "old" : "new"}.n); END`);
        }
      }
      const reconnect = mode === "resume" || mode === "missed" || mode === "unchanged";
      if (reconnect) await pair.end();
      const moved = { ...noteFile, path: "/shared/note.txt" };
      // The first and second digests exercise '+' and '/' in the standard Base64 alphabet.
      const replacement = mode === "missed" ? { name: reportFile.name, size: 3, path: "" }
        : preview(reportFile.name, "abc", mode === "resume" ? "/shared/report.html" : reportFile.path);
      const legacy = mode === "legacy";
      const changed = mode !== "unchanged" && !legacy;
      for (const a of pair.answers) {
        if (mode === "unchanged") continue;
        const summary = { ...a["GET /threads/7"], entryRevision: 11, ...(!legacy && { letterRevision: 19 }) };
        a["GET /threads"] = [summary];
        a["GET /threads/7"] = summary;
        a["GET /threads/7/entries?revisedAfter=0&limit=8"] = { last: 3, entries: [placed(2, replacement)], ...(!legacy && { revisedThrough: 11 }) };
        a["GET /threads/7/letters?revisedAfter=0&limit=8"] = { last: 1, letters: [memo(moved)], revisedThrough: 19 };
      }
      if (reconnect) {
        await pair.pass(5000);
        for (const paths of await pair.opened()) assert.match(paths.at(-1), /[?&]since=abcdef\.4(?:&|$)/);
      }
      const missed = mode === "missed" || mode === "unchanged";
      await tell(missed ? "missed" : "chat-changed", missed ? {} : { thread: 7 }, "abcdef.5");
      if (missed) assert.ok(pair.answers[0].reads.some((r) => r.path === "/changed/threads?archived=0"));
      const entries = ["/threads/7/entries?revisedAfter=0&limit=8", [2]];
      const letters = ["/threads/7/letters?revisedAfter=0&limit=8", [1]];
      const file = changed ? replacement : reportFile;
      const note = changed ? moved : noteFile;
      await revisionView(pair, counts, mode, file, note, changed ? [entries, letters] : legacy ? [entries] : [], changed ? [["entry", 2], ["letter", 1]] : []);
      if (legacy) return;
      await tell("chat-changed", { thread: 7 }, "abcdef.6");
      await revisionView(pair, counts, mode + " repeated", file, note, [], []);
      if (mode !== "live") return;
      const next = preview(reportFile.name, "two", "/shared/report.html");
      for (const a of pair.answers) {
        a["GET /threads/7"] = { ...a["GET /threads/7"], entryRevision: 25 };
        a["GET /threads"] = [a["GET /threads/7"]];
        a["GET /threads/7/entries?revisedAfter=11&limit=8"] = { last: 3, entries: [placed(2, next)], revisedThrough: 25 };
      }
      await tell("chat-changed", { thread: 7 }, "abcdef.7");
      await revisionView(pair, counts, "next", next, note, [["/threads/7/entries?revisedAfter=11&limit=8", [2]]], [["entry", 2]]);
    } finally {
      pair.close();
    }
  });
}
