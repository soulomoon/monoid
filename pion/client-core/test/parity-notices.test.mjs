// Notices noticed of the chats' rows and the ones a page is shown, the pure Pion core (`present`'s
// `notices_heard.pion`: `NoticesHeard`, `attend_noticed`) against the live TypeScript core (`client/core-ts/src/notices.ts`
// `Notices`, `client/core-ts/src/attend.ts` `Attend.noticed`), through `parity_cli`'s `notices.*` handlers: the same
// writes of a station's rows (each row before and after, its first rows where it starts from), in each of the five
// languages, must notice the same notices (their kind, words, chat, message and link; ids are random in TypeScript and
// counted in Pion) and keep the same of them; and the same notices with the same settings and page must be shown.
//
//   node --test pion/client-core/test/parity-notices.test.mjs   (needs `client/core-ts`'s `node_modules`)

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Effect } from "../../../client/core-ts/node_modules/effect/dist/index.js";

import { Notices } from "../../../client/core-ts/src/notices.ts";
import { Attend } from "../../../client/core-ts/src/attend.ts";
import { parseAttend } from "../../../client/core-ts/src/attend-parse.ts";
import { Workspaces } from "../../../client/core-ts/src/workspace.ts";
import { Runner } from "../../../client/core-ts/src/runtime.ts";
import { FakeHost } from "../../../client/core-ts/src/testing.ts";
import { holdLanguage, setCurrent } from "../../../client/core-ts/src/i18n.ts";

holdLanguage();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");
const pioncBin = process.env.PIONC || path.join(os.homedir(), ".pion/bin/pionc");
const LANGS = ["zh", "zh-TW", "en", "ja", "ko"];

class ParityClient {
  constructor(binPath) {
    this.proc = spawn(binPath, [], { stdio: ["pipe", "pipe", "pipe"] });
    this.proc.stdout.setEncoding("utf8");
    this.buf = "";
    this.queue = [];
    this.stderr = "";
    this.proc.stderr.on("data", (d) => (this.stderr += d.toString("utf8")));
    this.proc.stdout.on("data", (chunk) => {
      this.buf += chunk;
      let nl;
      while ((nl = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, nl);
        this.buf = this.buf.slice(nl + 1);
        const w = this.queue.shift();
        if (w) w.resolve(JSON.parse(line));
      }
    });
    this.proc.on("exit", (code) => {
      while (this.queue.length > 0) this.queue.shift().reject(new Error(`parity_cli exited ${code}: ${this.stderr}`));
    });
  }
  async call(op, args) {
    const resp = await new Promise((resolve, reject) => {
      this.queue.push({ resolve, reject });
      this.proc.stdin.write(`${JSON.stringify({ op, args })}\n`);
    });
    if ("err" in resp) throw new Error(`parity_cli error on ${op}: ${resp.err}`);
    return resp.ok;
  }
  close() {
    this.proc.stdin.end();
    this.proc.kill();
  }
}

let rpc;
let builtBin;
before(() => {
  builtBin = path.join(os.tmpdir(), `pion-client-core-parity-notices-${process.pid}`);
  execFileSync(pioncBin, ["build", "-o", builtBin, "pion/client-core/packages/parity_cli"], { cwd: repoRoot, stdio: "pipe" });
  rpc = new ParityClient(builtBin);
});
after(() => {
  if (rpc) rpc.close();
  if (builtBin && fs.existsSync(builtBin)) fs.unlinkSync(builtBin);
});

function makeRng(seed) {
  let a = seed >>> 0;
  return {
    next() {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    },
    int(lo, hi) {
      return lo + Math.floor(this.next() * (hi - lo + 1));
    },
    pick(xs) {
      return xs[this.int(0, xs.length - 1)];
    },
    chance(p) {
      return this.next() < p;
    },
  };
}

// ── what both cores are given ──

const EMAIL = "lin@example.com";
const MEMBERS = [
  { email: "Alice@Example.com", name: "Alice" },
  { email: "bob@example.com", name: "" },
  { email: EMAIL, name: "Lin" },
];
const SLACK = ["U0SLACK1"];

/// A station's rows as written, look by look: each row before and after where it changed (`db/account.ts`), a station
/// seen the first time where it starts from.
function changesOf(script) {
  const was = new Map();
  const looks = [];
  for (const step of script) {
    if (step.keep !== undefined) {
      looks.push({ keep: step.keep });
      for (const st of [...was.keys()]) if (!step.keep.includes(st)) was.delete(st);
      continue;
    }
    const prev = was.get(step.station);
    const now = new Map(step.rows.map((r) => [r.id, r]));
    const rows = [];
    for (const [id, r] of now) if (JSON.stringify(prev?.get(id)) !== JSON.stringify(r)) rows.push({ id, before: prev?.get(id) ?? null, after: r });
    for (const [id, r] of prev ?? []) if (!now.has(id)) rows.push({ id, before: r, after: null });
    was.set(step.station, now);
    looks.push({ station: step.station, rows, first: prev === undefined, now: step.now });
  }
  return looks;
}

/// The TypeScript core's answer: what each look noticed, and the notices kept (every workspace's, then each's).
function tsReplay(looks, lang, values) {
  setCurrent(lang);
  const host = new FakeHost();
  let now = 0;
  const notices = new Notices({
    workspaces: new Workspaces(host, new Runner(host.time.clock)),
    members: () => MEMBERS,
    slackUsers: () => SLACK,
    emailOf: () => EMAIL,
    now: () => now,
  });
  const added = looks.map((l) => {
    if (l.keep !== undefined) {
      notices.keep(l.keep);
      return null;
    }
    now = l.now;
    const rows = l.rows.map((r) => ({ id: r.id, before: r.before ?? undefined, after: r.after ?? undefined }));
    return notices.changed(l.station, rows, l.first);
  });
  return { added, values: values.map((w) => notices.value(w).items) };
}

/// A notice as both cores say it, but for its id (`thread` and `seq` null where none).
const shape = (n) => ({
  kind: n.kind,
  station: n.station,
  workspace: n.workspace,
  stationId: n.stationId,
  session: n.session,
  thread: n.thread ?? null,
  seq: n.seq ?? null,
  title: n.title,
  body: n.body,
  tag: n.tag,
  url: n.url,
  at: n.at,
});

/// The kinds noticed in every suite here, and how many notices each look of each language noticed in all.
const kindsSeen = new Map();

async function agree(script, label, values = [null]) {
  const looks = changesOf(script);
  let told = 0;
  for (const lang of LANGS) {
    const ts = tsReplay(looks, lang, values);
    const pn = await rpc.call("notices.replay", { lang, email: EMAIL, members: MEMBERS, slackUsers: SLACK, looks, values });
    for (let i = 0; i < looks.length; i++) {
      if (looks[i].keep !== undefined) continue;
      assert.deepEqual(pn.added[i].map(shape), ts.added[i].map(shape), `${label} [${lang}] look ${i}`);
      told += ts.added[i].length;
      for (const n of ts.added[i]) kindsSeen.set(n.kind, (kindsSeen.get(n.kind) ?? 0) + 1);
    }
    for (let i = 0; i < values.length; i++) assert.deepEqual(pn.values[i].map(shape), ts.values[i].map(shape), `${label} [${lang}] value(${values[i]})`);
  }
  return told;
}

// ── rows ──

function row(state, seq, unread, by, extra = {}) {
  const [process, declared, outcome] =
    state === "run" ? ["running", null, "completed"] : state === "block" ? ["warm", "block", "completed"] : state === "failed" ? ["warm", null, "failed"] : ["warm", "final", "completed"];
  const need = state === "block" ? { need: { seq, message: { seq, text: "修好了" } } } : {};
  return {
    ...need,
    id: "ds:C1:1.2",
    session: "ds:C1:1.2",
    thread: 7,
    title: "部署挂了",
    mine: true,
    unread,
    connect: null,
    agents: [{ key: "ds:C1:1.2", model: "gpt-6-astra", runtime: "codex", process, pending: 0, lastTurn: { declared, outcome } }],
    last: { agentIdentity: { model: "claude-opus-5-5" }, seq, authorKind: by[0], author: by[1], authorName: null, text: "修好了\n  再看看" },
    ...extra,
  };
}
const agent = ["agent", "ds:C1:1.2"];

test("notices.ts's own cases notice the same in Pion, in every language", async () => {
  const st = "ws/st";
  let n = 0;
  // muted: silent until unmuted, without replaying old ones
  n += await agree([
    { station: st, now: 1, rows: [{ ...row("run", 3, true, agent), muted: true }] },
    { station: st, now: 2, rows: [{ ...row("block", 4, true, agent), muted: true }] },
    { station: st, now: 3, rows: [{ ...row("block", 4, true, agent), muted: false }] },
    { station: st, now: 4, rows: [{ ...row("run", 5, true, agent), muted: false }] },
    { station: st, now: 5, rows: [{ ...row("block", 6, true, agent), muted: false }] },
  ], "muted");
  // a reply seen while running noticed once as the turn settles
  n += await agree([
    { station: st, now: 1, rows: [row(null, 3, true, agent)] },
    { station: st, now: 2, rows: [row("run", 3, true, agent)] },
    { station: st, now: 3, rows: [row(null, 3, true, agent)] },
    { station: st, now: 4, rows: [row("run", 4, true, agent)] },
    { station: st, now: 5, rows: [row(null, 4, true, agent)] },
    { station: st, now: 6, rows: [row("run", 5, true, agent)] },
    { station: st, now: 7, rows: [row(null, 5, false, agent)] },
  ], "settles");
  // a chat of mine noticed as it changes, never for how it was at first; failures told to whoever started it
  const failed = row("failed", 9, true, ["ember", "ember"]);
  failed.last.text = "⚠️ 无法启动 agent：没有 claude\n\n下面是细节";
  const theirs = { ...row("failed", 10, true, ["ember", "ember"]), creator: { email: "other@example.com" } };
  theirs.last.text = "⚠️ 又失败了";
  n += await agree([
    { station: st, now: 1, rows: [row("block", 3, true, agent)] },
    { station: st, now: 2, rows: [row("run", 4, true, agent)] },
    { station: st, now: 3, rows: [row(null, 5, true, agent)] },
    { station: st, now: 4, rows: [row(null, 6, false, ["person", EMAIL])] },
    { station: st, now: 5, rows: [row("block", 7, true, agent)] },
    { station: st, now: 6, rows: [row(null, 8, true, ["person", "alice@example.com"])] },
    { station: st, now: 7, rows: [failed] },
    { station: st, now: 8, rows: [theirs] },
  ], "changes");
  // not mine: nothing; a Slack thread: what waits on them, not what it finished
  n += await agree([
    { station: st, now: 1, rows: [] },
    { station: st, now: 2, rows: [{ ...row("block", 2, true, agent), mine: false }, { ...row("block", 2, true, agent), id: "other", connect: "ds" }] },
    { station: st, now: 3, rows: [{ ...row(null, 3, true, agent), id: "other", connect: "ds" }] },
  ], "not mine");
  // not mine: only what names me, and while it keeps watch what asks or fails for me
  const notMine = (r, extra = {}) => ({ ...r, mine: false, creator: { email: "bob@example.com" }, ...extra });
  const askedMe = (seq, assignee) => ({ seq, options: [{ label: "A" }], message: { seq, text: "合吗？" }, ...(assignee ? { card: { type: "options", options: [], assignee } } : {}) });
  const watched = (r) => ({ ...r, agents: r.agents.map((a) => ({ ...a, watch: { names: ["部署任务"] } })) });
  const failedMine = notMine(row("failed", 9, true, ["ember", "ember"]), { creator: { email: EMAIL } });
  failedMine.last.text = "⚠️ 跑挂了";
  const failedWatched = watched({ ...failedMine, last: { ...failedMine.last, seq: 10 } });
  n += await agree([
    { station: st, now: 1, rows: [notMine(row(null, 2, true, agent))] },
    { station: st, now: 2, rows: [notMine(row(null, 3, true, ["person", "alice@example.com"]))] },
    { station: st, now: 3, rows: [notMine(row("block", 4, false, agent), { decision: askedMe(4) })] },
    { station: st, now: 4, rows: [notMine(row("block", 5, false, agent), { decision: askedMe(5, EMAIL) })] },
    { station: st, now: 5, rows: [notMine(row("block", 6, true, agent), { need: { seq: 6, decider: "bob@example.com", message: { seq: 6, text: "x" } } })] },
    { station: st, now: 6, rows: [notMine(row("block", 7, true, agent), { need: { seq: 7, decider: EMAIL, message: { seq: 7, text: "x" } } })] },
    { station: st, now: 7, rows: [watched(notMine(row("block", 8, false, agent), { decision: askedMe(8) }))] },
    { station: st, now: 8, rows: [failedMine] },
    { station: st, now: 9, rows: [failedWatched] },
  ], "not mine, named or watched");
  // watched, not mine, naming no one (no creator, no assignee, no decider): nothing told
  n += await agree([
    { station: st, now: 1, rows: [watched(notMine(row(null, 2, true, agent), { creator: null }))] },
    { station: st, now: 2, rows: [watched(notMine(row(null, 3, false, agent), { creator: null, decision: askedMe(3) }))] },
    { station: st, now: 3, rows: [watched(notMine(row("block", 4, true, agent), { creator: null, need: { seq: 4, message: { seq: 4, text: "x" } } }))] },
    { station: st, now: 4, rows: [watched(notMine(row(null, 5, false, agent), { creator: null, decision: askedMe(5, EMAIL) }))] },
  ], "watched, not mine, naming no one");
  // each workspace of its own; a station out of sync forgotten
  n += await agree([
    { station: "w1/st", now: 1, rows: [row("run", 3, true, agent)] },
    { station: "w2/st", now: 1, rows: [row("run", 3, true, agent)] },
    { station: "w1/st", now: 2, rows: [row(null, 4, true, agent)] },
    { keep: ["w1/st"] },
    { station: "w2/st", now: 3, rows: [row("block", 5, true, agent)] },
  ], "workspaces", [null, "w1", "w2", "w3"]);
  // a decision newly waiting for me, once; one for someone else, never
  const w = (decision, seq, extra = {}) => ({ ...row("block", seq, false, agent), decision, ...extra });
  const asked = (seq, text, extra = {}) => ({ seq, options: [{ label: "A" }], message: { seq, text }, ...extra });
  n += await agree([
    { station: st, now: 1, rows: [w(asked(3, "旧的？"), 3)] },
    { station: st, now: 2, rows: [w(asked(5, "**部署吗？**\n细节"), 5)] },
    { station: st, now: 3, rows: [w(asked(5, "**部署吗？**\n细节"), 5)] },
    { station: st, now: 4, rows: [w(asked(6, ""), 6)] },
    { station: st, now: 5, rows: [w(asked(7, "给别人的", { card: { type: "options", options: [], assignee: "bob@example.com" } }), 7)] },
    { station: st, now: 6, rows: [w(asked(8, "给我 slack 的", { card: { type: "options", options: [], assignee: "U0SLACK1" } }), 8)] },
    { station: st, now: 7, rows: [w(asked(9, "让过了", { dismissed: true }), 9)] },
  ], "decisions");
  assert.ok(n >= 8, `noticed ${n}`);
});

test("needs told once while they wait, by what they need, in every language", async () => {
  const st = "ws/st";
  const blocked = (seq, needSeq, need, extra = {}) => ({
    ...row(null, seq, true, agent),
    need: needSeq === null ? undefined : { seq: needSeq, message: { seq: needSeq, text: "要钥匙" } },
    agents: [{ key: "ds:C1:1.2", runtime: "codex", process: "warm", pending: 0, lastTurn: { ending: "block", outcome: "completed", need } }],
    ...extra,
  });
  await agree([
    { station: st, now: 1, rows: [row(null, 1, false, agent)] },
    { station: st, now: 2, rows: [blocked(2, 2, "  要 GitHub 的钥匙  ")] },
    { station: st, now: 3, rows: [blocked(3, 2, "要 GitHub 的钥匙")] },
    { station: st, now: 4, rows: [row("run", 4, false, agent)] },
    { station: st, now: 5, rows: [blocked(5, 2, "要 GitHub 的钥匙")] },
    { station: st, now: 6, rows: [blocked(6, 6, "")] },
    { station: st, now: 7, rows: [blocked(7, 7, "x", { need: { seq: 7, dismissed: true, message: { seq: 7, text: "x" } } })] },
    { station: st, now: 8, rows: [blocked(8, 8, "给别人", { need: { seq: 8, decider: "bob@example.com", message: { seq: 8, text: "x" } } })] },
    { station: st, now: 9, rows: [blocked(9, 9, "<@U123> 你好", { need: { seq: 9, decider: EMAIL.toUpperCase(), message: { seq: 9, text: "x" } } })] },
  ], "needs");
});

test("bodies are one short line: 140 characters, white space made one, marks at the end let go", async () => {
  const st = "ws/st";
  const said = (seq, text, by = agent, extra = {}) => {
    const r = row(null, seq, true, by);
    r.last.text = text;
    return { ...r, ...extra };
  };
  const long = "长".repeat(200);
  const emoji = "🙂".repeat(150);
  await agree([
    { station: st, now: 1, rows: [said(1, "a")] },
    { station: st, now: 2, rows: [said(2, long)] },
    { station: st, now: 3, rows: [said(3, emoji, ["person", "Alice@example.com"])] },
    { station: st, now: 4, rows: [said(4, "", ["person", "bob@example.com"])] },
    { station: st, now: 5, rows: [said(5, "line one\n\n\tline   two  ·:", ["person", "carol@example.com"], { title: "  多 \n 空白  " })] },
    { station: st, now: 6, rows: [said(6, "看 [链接](https://example.com) 和 ![图](a.png) `代码`", ["person", "U0SLACK1"], { title: "" })] },
    { station: st, now: 7, rows: [said(7, "x".repeat(139) + "yz", ["agent", "ds:C1:1.2"], { last: undefined })] },
    { station: st, now: 8, rows: [said(8, "<@U999> 提到", ["person", "dave@example.com"], { thread: null, session: "s 1/2" })] },
  ], "bodies");
});

test("the agent's name a notice says: its model, its identity, another runtime, or as said", async () => {
  const st = "ws/st";
  const by = (seq, last, agents) => ({ ...row(null, seq, true, agent), last: { seq, authorKind: "agent", author: "ds:C1:1.2", text: "好了", ...last }, ...(agents ? { agents } : {}) });
  await agree([
    { station: st, now: 1, rows: [by(1, {})] },
    { station: st, now: 2, rows: [by(2, { agentIdentity: { model: "gpt-6-astra" } })] },
    { station: st, now: 3, rows: [by(3, { agentIdentity: { effort: "high" } })] },
    { station: st, now: 4, rows: [by(4, { authorRuntime: "claude", authorModel: "claude-sonnet-5-5" })] },
    { station: st, now: 5, rows: [by(5, { authorRuntime: "claude" })] },
    { station: st, now: 6, rows: [by(6, { authorName: "小助手" }, [])] },
    { station: st, now: 7, rows: [by(7, {}, [{ key: "ds:C1:1.2", runtime: "dsh", process: "warm", lastTurn: { declared: "final", outcome: "completed" } }])] },
    { station: st, now: 8, rows: [by(8, { author: "other" }, [])] },
  ], "names");
});

test("a workspace keeps its latest 20; every workspace's together, the latest 20 of them in the order of the workspaces", async () => {
  const script = [];
  for (const ws of ["w1", "w2", "w3"]) script.push({ station: `${ws}/st`, now: 0, rows: [row(null, 0, false, agent)] });
  for (let i = 1; i <= 30; i++) {
    const ws = ["w1", "w2", "w3"][i % 3];
    const r = row(null, i, true, i % 2 ? agent : ["person", "alice@example.com"]);
    r.last.text = `第 ${i} 条`;
    script.push({ station: `${ws}/st`, now: 1000 + i, rows: [r] });
  }
  const told = await agree(script, "keep", [null, "w1", "w2", "w3"]);
  assert.equal(told, 30 * LANGS.length);
});

test("random writes of rows notice the same in both cores", async () => {
  const rng = makeRng(0x4b23);
  const states = ["run", "block", "failed", null];
  const authors = [agent, ["person", EMAIL], ["person", "alice@example.com"], ["person", "U0SLACK1"], ["ember", "ember"], ["station", "s"], ["agent", "other"]];
  const texts = ["好了", "⚠️ 出错了\n\n细节", "", "a  b\n c", "长".repeat(150), "**粗** `码`", "<@U1> hi"];
  let told = 0;
  for (let round = 0; round < 24; round++) {
    const script = [];
    const stations = rng.chance(0.5) ? ["ws/st"] : ["ws/st", "w2/s2"];
    const ids = ["a", "b", "c"];
    let seq = 1;
    for (let step = 0; step < 14; step++) {
      const station = rng.pick(stations);
      const rows = [];
      for (const id of ids) {
        if (rng.chance(0.2)) continue;
        seq += rng.int(0, 2);
        const r = row(rng.pick(states), seq, rng.chance(0.7), rng.pick(authors), { id, session: id, thread: rng.chance(0.9) ? ids.indexOf(id) + 1 : null });
        r.last.text = rng.pick(texts);
        if (rng.chance(0.15)) r.mine = false;
        if (rng.chance(0.1)) r.muted = true;
        if (rng.chance(0.05)) r.connect = "slack";
        if (rng.chance(0.05)) r.opener = { led: true };
        if (rng.chance(0.15)) r.decision = { seq: rng.int(1, 4), options: [{ label: "A" }], message: { seq: 1, text: rng.pick(texts) }, dismissed: rng.chance(0.2) };
        if (rng.chance(0.1)) r.creator = { email: rng.pick([EMAIL, "alice@example.com"]) };
        if (rng.chance(0.1)) delete r.need;
        if (rng.chance(0.1)) r.last = null;
        rows.push(r);
      }
      script.push({ station, now: step + 1, rows });
      if (rng.chance(0.08)) script.push({ keep: stations.slice(0, 1) });
    }
    told += await agree(script, `round ${round}`, [null, "ws", "w2"]);
  }
  assert.ok(told > 0, "something was noticed");
});

// ── what a page is shown (`attend.ts` `noticed`) ──

function tsShown(c) {
  const host = new FakeHost();
  const attend = Effect.runSync(Attend.load(host));
  Effect.runSync(attend.set(c.on, null, c.kinds, null, Object.fromEntries(c.muted.map((w) => [w, false]))));
  // (as a page says it, over the wire: no field of it undefined)
  if (c.page) attend.focus(1, parseAttend("client.focus", JSON.parse(JSON.stringify({ visible: c.visible, focused: c.focused, chat: c.chat }))).focus);
  attend.noticed(c.added, c.listened);
  return attend.value().show.map((n) => n.id);
}

test("what a page is shown of what is noticed: notifications on, listened to, its kind and workspace heard of, not the chat in front", async () => {
  const rng = makeRng(0xa77e);
  const notice = (i) => ({
    id: `n-${i}`,
    kind: rng.pick(["wait", "block", "failed", "done", "message", "billed"]),
    station: rng.pick(["ws/st", "w2/st"]),
    workspace: "",
    stationId: "st",
    session: rng.pick(["s1", "s2", ""]),
    thread: rng.pick([1, 2, null]),
    seq: 3,
    title: "t",
    body: "b",
    tag: "x",
    url: "/",
    at: 1,
  });
  let cases = 0;
  for (let round = 0; round < 400; round++) {
    const added = [];
    for (let i = 0; i < rng.int(0, 5); i++) {
      const n = notice(i);
      n.workspace = n.station.split("/")[0];
      added.push(n);
    }
    const c = {
      added,
      on: rng.chance(0.85),
      listened: rng.chance(0.85),
      muted: rng.chance(0.3) ? ["w2"] : [],
      kinds: { wait: rng.chance(0.8), failed: rng.chance(0.8), done: rng.pick(["off", "away", "always"]), message: rng.chance(0.8), billed: rng.chance(0.5) },
      page: rng.chance(0.8),
      visible: rng.chance(0.7),
      focused: rng.chance(0.7),
      chat: rng.chance(0.6) ? { station: rng.pick(["ws/st", "w2/st"]), thread: rng.pick([1, 2, undefined]), session: rng.pick(["s1", "s2", undefined]) } : null,
    };
    let want;
    try { want = tsShown(c); } catch (e) { throw new Error(`ts: ${e.message} ${JSON.stringify(c)}`); }
    const got = await rpc.call("notices.attend", {
      added: c.added,
      on: c.on,
      listened: c.listened,
      muted: c.muted,
      kinds: c.kinds,
      visible: c.page && c.visible,
      focused: c.page && c.focused,
      chat: c.page ? c.chat : null,
    });
    assert.deepEqual(got, want, `attend round ${round}: ${JSON.stringify(c)}`);
    cases += 1;
  }
  assert.equal(cases, 400);
});

test("every kind of notice was noticed above, alike in both cores", () => {
  for (const k of ["wait", "block", "failed", "done", "message"]) assert.ok((kindsSeen.get(k) ?? 0) > 0, `no ${k}: ${JSON.stringify([...kindsSeen])}`);
  console.log(`# kinds noticed alike: ${JSON.stringify(Object.fromEntries(kindsSeen))}`);
});
