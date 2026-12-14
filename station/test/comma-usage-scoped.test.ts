// A build for spending reads only the station whose spending changed (comma/stats.ts `MovedSaid.usage`): this
// station's own a minute after its calls were recorded, another station's as its `comma.changed` says `usage`, never
// any station's chats unless they moved too, never a station whose spending was not said to change; it takes away
// only that station's usage rows of the window, leaving the Task index, the chats' rows of the Stats index and every
// other station's rows as they were. A station from before that says nothing of its spending is read with the hourly
// build; one hearing `usage` from a newer station ignores it and reads nothing. A build of spending that failed is
// tried again as one of spending, never as a whole build.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import * as commaModule from "../src/comma/module.ts";
import { type WhereIs, changedFor } from "../src/comma/module.ts";
import { type ChangedKeys, peerChangeNotifier, workspaceRead } from "../src/comma/peer.ts";
import { CommaStats, type MovedSaid, type RevIndex } from "../src/comma/stats.ts";

type Json = any;

const dirs: string[] = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tempdir = () => {
  const d = mkdtempSync(join(tmpdir(), "comma-usage-"));
  dirs.push(d);
  return d;
};

const FROM = Date.UTC(2026, 10, 1);
const HOUR = 60 * 60_000;
const day = () => new Date(Date.now()).toISOString().slice(0, 10);
const chat = (thread: number, state: string) => ({
  thread, surface: "stillfail", title: `Chat ${thread}`, state, creator: { ref: "ann@x", name: null, email: "ann@x", via: "cloud" },
  createdAt: FROM, lastActiveAt: FROM + thread, archived: false, agents: [{ runtime: "claude", model: null }],
});
const spent = (session: string, calls: number, thread = 1) => ({
  day: day(), session, thread, person: "ann@x", account: "cc", runtime: "claude", model: "claude-opus-5-5", fast: false,
  calls, input: 10 * calls, cacheRead: 0, cacheWrite: 0, output: calls, cost: null,
});

/// A station as its reader answers `outflowUsage` and `outflowChats` (whole, or by key with `gone`); what was asked of it.
class FakeStation {
  usage: Json[] = [];
  truth = new Map<number, Json>();
  asked: { op: string; args: Json }[] = [];
  down = false;
  answer(op: string, args: Json): string {
    this.asked.push({ op, args });
    if (this.down) throw new Error("not reachable");
    if (op === "outflowUsage") return JSON.stringify({ rows: this.usage, people: { "ann@x": { email: "ann@x" } } });
    const all = [...this.truth.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt || b.thread - a.thread);
    if (args.threads !== undefined || args.sessions !== undefined) {
      const asked = new Set<number>(args.threads ?? []);
      return JSON.stringify({ since: args.since, chats: all.filter((c) => asked.has(c.thread)), gone: [...asked].filter((t) => !this.truth.has(t)) });
    }
    return JSON.stringify({ since: args.since, chats: all, more: false });
  }
  ops(): string[] { return this.asked.map((a) => a.op); }
}

const readOf = (here: FakeStation, others: Map<string, FakeStation>) => workspaceRead({
  of: () => ({ workspace: "ws", home: true }),
  here: async (op, args) => here.answer(op, args),
  others: async () => [...others.keys()],
  there: async (station, op, args) => others.get(station)!.answer(op, args),
});

/// Every row of an index that is not removed, by key: what Comma holds of it once every page is sent.
const rowsOf = (index: RevIndex) => new Map(index.since(0, 100_000).filter((r) => !r.removed).map((r) => [r.key, r.json]));

/// A stats index fed by `stations`, its timers run by hand: `spent` is this station's store saying its calls were
/// recorded (a minute's settle), `said` another station's `comma.changed` as the module takes it.
function rig(here: FakeStation, others = new Map<string, FakeStation>()) {
  let tell: ((fast?: boolean, moved?: MovedSaid) => void) | null = null;
  const timers: { ms: number; f: () => void }[] = [];
  const stats = CommaStats.at(tempdir(), readOf(here, others), (changed) => { tell = changed; return () => {}; }, undefined, undefined, {
    after: (ms, f) => {
      const t = { ms, f };
      timers.push(t);
      return () => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); };
    },
  });
  const clear = () => { here.asked.length = 0; for (const s of others.values()) s.asked.length = 0; };
  return {
    stats, timers, clear,
    async start() { stats.start(); await stats.settled(); clear(); },
    spent: () => tell!(false),
    moved: (moved?: MovedSaid) => tell!(true, moved),
    said: (peer: string, request: Json) => stats.nudge(commaModule.changedSaid(peer, request)),
    /// Runs one timer due before the hourly build (a settle or a retry); false when there is none.
    async step(): Promise<boolean> {
      const i = timers.findIndex((t) => t.ms < HOUR);
      if (i < 0) return false;
      timers.splice(i, 1)[0]!.f();
      await stats.settled();
      return true;
    },
    async settle() { while (await this.step()); },
    async hourly() {
      const i = timers.findIndex((t) => t.ms === HOUR);
      timers.splice(i, 1)[0]!.f();
      await stats.settled();
    },
  };
}

test("this station's spending changed: one outflowUsage of it, no outflowChats, no other station read", async () => {
  const here = new FakeStation();
  const there = new FakeStation();
  here.usage = [spent("s1", 1)];
  here.truth.set(1, chat(1, "working"));
  there.usage = [spent("t1", 1)];
  const live = rig(here, new Map([["st2", there]]));
  try {
    await live.start();
    here.usage = [spent("s1", 3)];
    live.spent();
    live.spent();
    await live.settle();
    assert.deepEqual(here.ops(), ["outflowUsage"], "this station: its usage alone, once");
    assert.deepEqual(there.ops(), [], "the other station: nothing");
    assert.match(rowsOf(live.stats.stats).get([...rowsOf(live.stats.stats).keys()].find((k) => k.includes("\u0000s1\u0000"))!)!, /"calls":3/);
  } finally { live.stats.close(); }
});

test("another station says its spending changed: only that station's outflowUsage", async () => {
  const here = new FakeStation();
  const there = new FakeStation();
  const third = new FakeStation();
  there.usage = [spent("t1", 1)];
  const live = rig(here, new Map([["st2", there], ["st3", third]]));
  try {
    await live.start();
    there.usage = [spent("t1", 2)];
    live.said("st2", { method: "comma.changed", workspace: "ws", threads: [], sessions: [], usage: true });
    await live.settle();
    assert.deepEqual([here.ops(), there.ops(), third.ops()], [[], ["outflowUsage"], []]);
    assert.ok([...rowsOf(live.stats.stats).values()].some((j) => j.includes('"calls":2') && j.includes('"station":"st2"')));
    // Its spending and a chat of it moved: its usage, and that chat by key.
    live.clear();
    there.truth.set(4, chat(4, "working"));
    live.said("st2", { method: "comma.changed", workspace: "ws", threads: [4], sessions: [], usage: true });
    await live.settle();
    assert.deepEqual(there.asked.map((a) => [a.op, a.args.threads]), [["outflowUsage", undefined], ["outflowChats", [4]]]);
    assert.deepEqual([here.ops(), third.ops()], [[], []]);
  } finally { live.stats.close(); }
});

test("a station from before says nothing of its spending: no station's usage is read for it, nor for this one's, until the hourly build", async () => {
  const here = new FakeStation();
  const old = new FakeStation();
  old.truth.set(1, chat(1, "working"));
  const live = rig(here, new Map([["st-old", old]]));
  try {
    await live.start();
    old.usage = [spent("o1", 5)];
    old.truth.set(1, chat(1, "all_done"));
    live.said("st-old", { method: "comma.changed", workspace: "ws", threads: [1], sessions: [] });
    await live.settle();
    assert.deepEqual(old.asked.map((a) => [a.op, a.args.threads]), [["outflowChats", [1]]], "its chat that moved alone");
    live.clear();
    here.usage = [spent("s1", 1)];
    live.spent();
    await live.settle();
    assert.deepEqual([here.ops(), old.ops()], [["outflowUsage"], []], "this station's spending reads only this station");
    assert.equal([...rowsOf(live.stats.stats).values()].some((j) => j.includes('"session":"o1"')), false, "not read yet");
    live.clear();
    await live.hourly();
    assert.deepEqual([here.ops(), old.ops()], [["outflowUsage", "outflowChats"], ["outflowUsage", "outflowChats"]], "the hourly build: every station whole");
    assert.equal([...rowsOf(live.stats.stats).values()].some((j) => j.includes('"session":"o1"')), true);
  } finally { live.stats.close(); }
});

test("starting, every hour, and a build not knowing what moved still read every station whole", async () => {
  const here = new FakeStation();
  const there = new FakeStation();
  const live = rig(here, new Map([["st2", there]]));
  try {
    live.stats.start();
    await live.stats.settled();
    assert.deepEqual([here.ops(), there.ops()], [["outflowUsage", "outflowChats"], ["outflowUsage", "outflowChats"]], "as Comma first follows");
    live.clear();
    await live.hourly();
    assert.deepEqual([here.ops(), there.ops()], [["outflowUsage", "outflowChats"], ["outflowUsage", "outflowChats"]], "every hour");
    live.clear();
    live.stats.build();
    await live.stats.settled();
    assert.deepEqual([here.ops(), there.ops()], [["outflowUsage", "outflowChats"], ["outflowUsage", "outflowChats"]], "asked to build, not knowing what");
    live.clear();
    live.moved();
    await live.settle();
    assert.deepEqual([here.ops(), there.ops()], [["outflowChats"], ["outflowChats"]], "a chat moved, not known which: every chat, no usage");
  } finally { live.stats.close(); }
});

test("a build of one station's spending takes away its usage rows no longer given and leaves every other row as it was", async () => {
  const here = new FakeStation();
  const there = new FakeStation();
  here.usage = [spent("s1", 1), spent("s2", 1, 2)];
  here.truth.set(1, chat(1, "working"));
  here.truth.set(2, chat(2, "working"));
  there.usage = [spent("t1", 1)];
  there.truth.set(1, chat(1, "working"));
  const live = rig(here, new Map([["st2", there]]));
  try {
    await live.start();
    const stats0 = rowsOf(live.stats.stats);
    const tasks0 = rowsOf(live.stats.tasks);
    const s2 = [...stats0.keys()].find((k) => k.includes("\u0000s2\u0000"))!;
    assert.ok(s2 !== undefined);
    // Its spending now: s2's calls retired, s3's new; its chats and the other station changed too, unsaid.
    here.usage = [spent("s1", 1), spent("s3", 4)];
    here.truth.set(1, chat(1, "all_done"));
    here.truth.delete(2);
    there.usage = [];
    there.truth.set(1, chat(1, "need_human"));
    live.spent();
    await live.settle();
    const stats1 = rowsOf(live.stats.stats);
    const s3 = [...stats1.keys()].find((k) => k.includes("\u0000s3\u0000"))!;
    const expected = new Map(stats0);
    expected.delete(s2);
    expected.set(s3, stats1.get(s3)!);
    assert.deepEqual(stats1, expected, "only this station's usage rows changed");
    assert.deepEqual(rowsOf(live.stats.tasks), tasks0, "the Task index as it was");
    assert.deepEqual([...live.stats.stats.since(0, 100_000)].filter((r) => r.removed).map((r) => r.key), [s2], "one tombstone: the row no longer given");
  } finally { live.stats.close(); }
});

test("comma.changed says spending changed beside what moved; a station from before reads nothing for it", async () => {
  const where: WhereIs = { sessionWs: () => "ws", chatSessions: () => ["s1"] };
  const usageOnly = changedFor("ws", { threads: [], sessions: [] }, null, where, true);
  assert.deepEqual(usageOnly, { method: "comma.changed", workspace: "ws", threads: [], sessions: [], usage: true }, "said with empty keys");
  assert.deepEqual(changedFor("ws", { threads: [1], sessions: [] }, null, where, true), { method: "comma.changed", workspace: "ws", threads: [1], sessions: [], usage: true });
  assert.deepEqual(changedFor("ws", null, null, where, true), { method: "comma.changed", workspace: "ws", usage: true }, "any chat, and spending");
  assert.equal(changedFor("ws", { threads: [], sessions: [] }, null, where, false), null, "nothing moved, nothing spent: not told");
  // A station from before takes what it knows of it (module.ts before `usage`): keys, none of them: it reads nothing.
  const here = new FakeStation();
  const there = new FakeStation();
  const old = rig(here, new Map([["st2", there]]));
  try {
    await old.start();
    old.moved({ station: "st2", threads: usageOnly.threads, sessions: usageOnly.sessions });
    await old.settle();
    assert.deepEqual([here.ops(), there.ops()], [[], []]);
  } finally { old.stats.close(); }
  // A newer station takes an older one's: what moved, never its spending.
  assert.deepEqual(commaModule.changedSaid("st-old", { method: "comma.changed", workspace: "ws", threads: [1], sessions: [] }), { station: "st-old", threads: [1], sessions: [] });
  assert.deepEqual(commaModule.changedSaid("st-old", { method: "comma.changed", workspace: "ws" }), { station: "st-old" });
  assert.deepEqual(commaModule.changedSaid("st2", usageOnly), { station: "st2", threads: [], sessions: [], usage: true });
});

test("the notifier tells spending a minute after it changed, with what moved, and again with a newer telling when not taken", async () => {
  const timers: { ms: number; f: () => void }[] = [];
  const sent: [string, Json][] = [];
  let failing = new Set<string>();
  const n = peerChangeNotifier({
    workspaces: () => ["ws"],
    others: async () => ["p1"],
    message: (ws: string, keys: ChangedKeys, usage: boolean) => ({ ws, ...(keys === null ? {} : keys), ...(usage ? { usage: true } : {}) }),
    send: async (peer, msg) => { sent.push([peer, msg]); if (failing.has(peer)) throw new Error("down"); },
    after: (ms, f) => { timers.push({ ms, f }); return () => { const i = timers.findIndex((t) => t.f === f); if (i >= 0) timers.splice(i, 1); }; },
    retryMs: [1],
  });
  const tick = async () => { for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r)); };
  const run = async () => { while (timers.length > 0) { timers.shift()!.f(); await tick(); } };
  try {
    n.usage();
    n.usage();
    assert.deepEqual(timers.map((t) => t.ms), [60_000], "one settle of a minute");
    n.nudge({ threads: [3] });
    timers.splice(timers.findIndex((t) => t.ms === 60_000), 1)[0]!.f();
    await tick();
    assert.deepEqual(sent, [["p1", { ws: "ws", threads: [3], sessions: [], usage: true }]], "spending and what moved, told once");
    assert.deepEqual(timers, [], "the chats' settle is taken with it");
    sent.length = 0;
    // Spending alone refused, and its one retry too: the next telling says spending again, beside what moved since.
    failing = new Set(["p1"]);
    n.usage();
    await run();
    failing = new Set();
    sent.length = 0;
    n.nudge({ threads: [5] });
    await run();
    assert.deepEqual(sent, [["p1", { ws: "ws", threads: [5], sessions: [], usage: true }]], "spending again, never any chat");
    // A chat and spending refused, its tries spent: the next says spending again, and any chat.
    failing = new Set(["p1"]);
    n.usage();
    n.nudge({ threads: [6] });
    await run();
    failing = new Set();
    sent.length = 0;
    n.nudge({ threads: [7] });
    await run();
    assert.deepEqual(sent, [["p1", { ws: "ws", usage: true }]]);
  } finally { n.close(); }
});

test("a build of spending that could not read its station is tried again as one of spending, never whole", async () => {
  const here = new FakeStation();
  const there = new FakeStation();
  const live = rig(here, new Map([["st2", there]]));
  try {
    await live.start();
    there.down = true;
    live.said("st2", { method: "comma.changed", workspace: "ws", threads: [], sessions: [], usage: true });
    assert.equal(await live.step(), true);
    assert.deepEqual([here.ops(), there.ops()], [[], ["outflowUsage"]]);
    there.down = false;
    there.usage = [spent("t9", 1)];
    live.clear();
    assert.equal(await live.step(), true, "a retry is due");
    assert.deepEqual([here.ops(), there.ops()], [[], ["outflowUsage"]], "the retry reads that station's usage alone");
    assert.ok([...rowsOf(live.stats.stats).values()].some((j) => j.includes('"session":"t9"')));
    // This station's own read failing (the whole read refused): tried again as its spending alone.
    live.clear();
    here.down = true;
    live.spent();
    assert.equal(await live.step(), true);
    assert.deepEqual([here.ops(), there.ops()], [["outflowUsage"], []]);
    here.down = false;
    live.clear();
    live.stats.rebuildIfUnread();
    await live.stats.settled();
    assert.deepEqual([here.ops(), there.ops()], [["outflowUsage"], []], "rebuilt on reconnect: its spending alone");
  } finally { live.stats.close(); }
});

test("this station's spending does not begin again the whole build's tries spent on a station not answering", async () => {
  const here = new FakeStation();
  const there = new FakeStation();
  there.down = true;
  const live = rig(here, new Map([["st2", there]]));
  try {
    await live.start();
    let tries = 0;
    while (await live.step()) tries++;
    assert.equal(tries, 6, "the whole build tried again until its tries were spent");
    live.clear();
    live.spent();
    assert.equal(await live.step(), true, "the minute's settle");
    // (the station not answering: its chats, kept from the whole build, are asked again; never its spending)
    assert.deepEqual([here.ops(), there.ops()], [["outflowUsage"], ["outflowChats"]], "this station's spending");
    assert.equal(await live.step(), false, "no whole build tried again");
    live.clear();
    live.spent();
    await live.settle();
    assert.deepEqual([here.ops(), there.ops()], [["outflowUsage"], ["outflowChats"]], "nor a minute later");
  } finally { live.stats.close(); }
});
