// A Task index's chats-only build reads only the chats that moved (comma/stats.ts `Moved`, outflow.ts `ChatKeys`): what
// each write of the store says moved names its chat or session (module.ts `movedOf`); the build asks each station by
// those keys and takes away what it says is gone; one whole build then the keyed ones after leave the index as one
// whole build at the end; past MOVED_MOST, after a change said without keys, and of a station from before keys, it reads
// whole; what it could not read is read again; another station's `comma.changed` says the keys too.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { type WhereIs, changedFor, movedIn, movedOf } from "../src/comma/module.ts";
import { type ChangedKeys, peerChangeNotifier, workspaceRead } from "../src/comma/peer.ts";
import { CommaStats, MOVED_MOST, type MovedSaid, type RevIndex } from "../src/comma/stats.ts";
import { Store, newMessage } from "../src/store/store.ts";
import type { StoreChange } from "../src/store/rows.ts";

type Json = any;

const dirs: string[] = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tempdir = () => {
  const d = mkdtempSync(join(tmpdir(), "comma-keyed-"));
  dirs.push(d);
  return d;
};

const FROM = Date.UTC(2026, 10, 1);
const chat = (thread: number, state: string, title = `Chat ${thread}`) => ({
  thread, surface: "stillfail", title, state, creator: { ref: "ann@x", name: null, email: "ann@x", via: "cloud" },
  createdAt: FROM, lastActiveAt: FROM + thread, archived: false, agents: [{ runtime: "claude", model: null }],
});

/// A station as its reader answers `outflowChats`: its chats now (`truth`), whole a page at a time or by key with
/// `gone` (`keyed` false: a station from before keys, which answers whole whatever is asked); and what was asked of it.
class FakeStation {
  truth = new Map<number, Json>();
  sessions = new Map<string, number[]>();
  asked: Json[] = [];
  keyed: boolean;
  down: boolean;
  constructor(keyed = true, down = false) { this.keyed = keyed; this.down = down; }
  answer(op: string, args: Json): string {
    this.asked.push({ op, args });
    if (this.down) throw new Error("not reachable");
    if (op === "outflowUsage") return JSON.stringify({ rows: [], people: {} });
    const all = [...this.truth.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt || b.thread - a.thread);
    if (this.keyed && (args.threads !== undefined || args.sessions !== undefined)) {
      const asked = new Set<number>(args.threads ?? []);
      for (const k of args.sessions ?? []) for (const t of this.sessions.get(k) ?? []) asked.add(t);
      const chats = all.filter((c) => asked.has(c.thread));
      return JSON.stringify({ since: args.since, chats, gone: [...asked].filter((t) => !this.truth.has(t)).sort((a, b) => a - b) });
    }
    const start = args.before === undefined ? 0 : all.findIndex((c) => `${c.lastActiveAt}.${c.thread}` === args.before) + 1;
    const page = all.slice(start, start + args.limit);
    const more = start + args.limit < all.length;
    return JSON.stringify({ since: args.since, chats: page, more, next: more ? `${page.at(-1)!.lastActiveAt}.${page.at(-1)!.thread}` : null });
  }
}

const readOf = (here: FakeStation, others: Map<string, FakeStation>) => workspaceRead({
  of: () => ({ workspace: "ws", home: true }),
  here: async (op, args) => here.answer(op, args),
  others: async () => [...others.keys()],
  there: async (station, op, args) => others.get(station)!.answer(op, args),
});

/// The Task index as rows by key: what Comma holds of it once every page is sent.
const tasksOf = (index: RevIndex) => new Map(index.since(0, 100_000).filter((r) => !r.removed).map((r) => [r.key, r.json]));

/// A stats index fed by `stations`, its timers run by hand: `start` builds whole as Comma first follows; `changed` is
/// what the store or another station tells; `settle` runs what is due (the second's settle, a retry), never the hourly.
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
  return {
    stats,
    async start() { stats.start(); await stats.settled(); },
    changed: (moved?: MovedSaid) => tell!(true, moved),
    async settle() {
      for (;;) {
        const i = timers.findIndex((t) => t.ms < 60 * 60_000);
        if (i < 0) return;
        timers.splice(i, 1)[0]!.f();
        await stats.settled();
      }
    },
  };
}

test("each write of the store says the chat or session it moved; a session gone, any chat", () => {
  const dir = tempdir();
  const store = Store.open(join(dir, "stillfail.db"), join(dir, "archive"));
  const said: StoreChange[] = [];
  const stop = store.subscribe((c) => said.push(c));
  try {
    store.insertSession({ key: "s1", connect: "ember", runtime: "claude", profile: "cc", workspace: "/w", token: "s1", createdAt: 1, lastActiveAt: 1, createdBy: "ann@x" } as Parameters<Store["insertSession"]>[0]);
    const t = store.openThread("ember", "CHAT", "s1", "Title", "ann@x").id;
    store.joinThread(t, "s1", "ember");
    const names = (f: () => void): MovedSaid[] => {
      said.length = 0;
      f();
      return said.map(movedOf).filter((m): m is MovedSaid => m !== null && m !== undefined);
    };
    const namesThread = (label: string, f: () => void) =>
      assert.ok(names(f).some((m) => m.threads?.includes(t)), `${label} names its chat`);
    const namesSession = (label: string, f: () => void) =>
      assert.ok(names(f).some((m) => m.sessions?.includes("s1") || m.threads?.includes(t)), `${label} names its session or chat`);
    let n = 0;
    namesThread("a message (lastActiveAt, unread, participants, first text)", () => {
      store.insertMessage({ ...newMessage(t, "m1", "person", "bob@x", "hello"), at: 10 } as ReturnType<typeof newMessage>);
      n = Number(store.db.prepare("SELECT MAX(n) AS n FROM entries WHERE thread = ?").get(t)!.n);
    });
    namesThread("a card posted (need_human card, system card held)", () => {
      store.insertMessage({ ...newMessage(t, "m2", "agent", "s1", "pick"), at: 20, card: { type: "options", options: [{ label: "Go", action: "close" }], assignee: "ann@x" } } as ReturnType<typeof newMessage>);
    });
    const card = Number(store.db.prepare("SELECT MAX(n) AS n FROM entries WHERE thread = ?").get(t)!.n);
    namesThread("the title set", () => store.setThreadTitle(t, "New"));
    namesThread("a generated title", () => store.setGeneratedTitle(t, "Made"));
    namesThread("archived", () => store.setThreadHidden(t, true, "ann@x"));
    namesThread("brought back", () => store.setThreadHidden(t, false, "ann@x"));
    namesSession("a turn begun (state)", () => store.startTurnFor("u1", "s1", "input", { profile: null, person: "ann@x", thread: t }));
    namesSession("a turn ended (state, attention)", () => store.endTurn("u1", "completed", null, "need_human", null));
    namesThread("a card closed (need_human answered)", () => { assert.equal(store.closeCard("ann@x", t, card, "Go"), true); });
    namesThread("read (unread)", () => store.setRead("ann@x", t, n + 5));
    namesSession("the model changed (agents)", () => store.setSessionModel("s1", "claude-opus-5-5", null));
    assert.equal(movedOf({ type: "sessionRemoved", key: "s1", ws: null }), undefined, "a session gone: any chat (its chats are gone with it)");
    assert.deepEqual(movedOf({ type: "threadRemoved", id: t }), { threads: [t] });
    assert.deepEqual(movedOf({ type: "moved", key: "s1", station: "st2", ws: null, thread: t, there: 9 }), { threads: [t], sessions: ["s1"] });
    assert.equal(movedOf({ type: "moved", key: "s1", station: "st2", ws: null, thread: null, there: null }), undefined);
    assert.equal(movedOf({ type: "usage", sessions: ["s1"] }), null, "spending moves no chat");
  } finally { stop(); store.close(); }
});

test("one whole build then keyed builds of what moved leave the Task index as one whole build now; only keys are asked", async () => {
  const here = new FakeStation();
  const there = new FakeStation();
  for (let t = 1; t <= 30; t++) here.truth.set(t, chat(t, "working"));
  for (let t = 1; t <= 5; t++) there.truth.set(t, chat(t, "all_done"));
  here.sessions.set("s7", [7, 8]);
  const live = rig(here, new Map([["st2", there]]));
  try {
    await live.start();
    // Chats move: a state, a title, one gone, one new, a session's two chats; and on the other station, one.
    here.truth.set(3, chat(3, "need_human"));
    here.truth.set(4, chat(4, "working", "Renamed"));
    here.truth.delete(5);
    here.truth.set(31, chat(31, "working"));
    here.truth.set(7, chat(7, "all_done"));
    here.truth.set(8, chat(8, "ended"));
    there.truth.set(2, chat(2, "need_human"));
    here.asked.length = 0; there.asked.length = 0;
    live.changed({ threads: [3, 4, 5, 31] });
    live.changed({ sessions: ["s7"] });
    live.changed({ station: "st2", threads: [2] });
    await live.settle();
    const chatsAsked = (s: FakeStation) => s.asked.filter((a) => a.op === "outflowChats").map((a) => a.args);
    assert.deepEqual(chatsAsked(here).map((a) => [a.threads, a.sessions]), [[[3, 4, 5, 31], ["s7"]]], "this station asked by key, once");
    assert.deepEqual(chatsAsked(there).map((a) => [a.threads, a.sessions]), [[[2], []]], "the other station asked its one chat");
    assert.equal(here.asked.some((a) => a.op === "outflowUsage"), false);
    // The same as one whole build now.
    const whole = rig(here, new Map([["st2", there]]));
    try {
      await whole.start();
      assert.deepEqual(tasksOf(live.stats.tasks), tasksOf(whole.stats.tasks));
    } finally { whole.stats.close(); }
    assert.equal(tasksOf(live.stats.tasks).has("5"), false, "the chat gone is taken away");
  } finally { live.stats.close(); }
});

test("past MOVED_MOST, a change said without keys, and a station from before keys are read whole", async () => {
  const here = new FakeStation();
  const old = new FakeStation(false);
  for (let t = 1; t <= 80; t++) here.truth.set(t, chat(t, "working"));
  for (let t = 1; t <= 3; t++) old.truth.set(t, chat(t, "working"));
  const live = rig(here, new Map([["st-old", old]]));
  try {
    await live.start();
    const keyedAsks = () => here.asked.filter((a) => a.op === "outflowChats" && a.args.threads !== undefined).length;
    here.asked.length = 0;
    live.changed({ threads: Array.from({ length: MOVED_MOST + 1 }, (_, i) => i + 1) });
    await live.settle();
    assert.equal(keyedAsks(), 0, "more than MOVED_MOST: whole");
    here.asked.length = 0;
    live.changed();
    await live.settle();
    assert.equal(keyedAsks(), 0, "said without keys: whole");
    // The station from before answers whole whatever is asked: its chats not given are gone, its pages read on.
    old.truth.delete(2);
    old.truth.set(9, chat(9, "working"));
    old.asked.length = 0;
    live.changed({ station: "st-old", threads: [2] });
    await live.settle();
    assert.equal(old.asked.filter((a) => a.op === "outflowChats").length, 1);
    const tasks = tasksOf(live.stats.tasks);
    assert.equal(tasks.has("2@st-old"), false, "taken away as a whole read of it");
    assert.equal(tasks.has("9@st-old"), true, "a whole answer is taken whole");
    assert.equal(tasks.has("1@st-old"), true);
    // Another station's `comma.changed` from before keys: all of that station.
    old.asked.length = 0;
    live.changed({ station: "st-old" });
    await live.settle();
    assert.deepEqual(old.asked.filter((a) => a.op === "outflowChats").map((a) => a.args.threads), [undefined]);
  } finally { live.stats.close(); }
});

test("a station not read keeps what moved of it for the next build", async () => {
  const here = new FakeStation();
  const there = new FakeStation();
  const live = rig(here, new Map([["st2", there]]));
  try {
    await live.start();
    there.down = true;
    there.truth.set(1, chat(1, "working"));
    live.changed({ station: "st2", threads: [1] });
    await live.settle();
    assert.equal(tasksOf(live.stats.tasks).has("1@st2"), false, "not read: nothing of it changed");
    there.down = false;
    there.asked.length = 0;
    live.changed({ station: "st2", threads: [] });
    await live.settle();
    assert.ok(there.asked.some((a) => a.op === "outflowChats" && (a.args.threads ?? []).includes(1)), "its keys asked again");
    assert.equal(tasksOf(live.stats.tasks).has("1@st2"), true);
  } finally { live.stats.close(); }
});

test("comma.changed says what moved here: kept through the settle and retries, none past MOVED_MOST or once its tries are spent", async () => {
  const timers: { ms: number; f: () => void }[] = [];
  const sent: [string, Json][] = [];
  let failing = new Set<string>();
  const n = peerChangeNotifier({
    workspaces: () => ["ws"],
    others: async () => ["p1", "p2"],
    message: (ws: string, keys: ChangedKeys) => ({ ws, ...(keys === null ? {} : keys) }),
    send: async (peer, msg) => { sent.push([peer, msg]); if (failing.has(peer)) throw new Error("down"); },
    after: (ms, f) => { timers.push({ ms, f }); return () => { const i = timers.findIndex((t) => t.f === f); if (i >= 0) timers.splice(i, 1); }; },
    retryMs: [1, 2],
  });
  const run = async () => { while (timers.length > 0) { timers.shift()!.f(); await new Promise((r) => setImmediate(r)); } };
  try {
    n.nudge({ threads: [4, 2] });
    n.nudge({ sessions: ["s"] });
    await run();
    assert.deepEqual(sent.map(([p, m]) => [p, m.threads, m.sessions]), [["p1", [2, 4], ["s"]], ["p2", [2, 4], ["s"]]]);
    sent.length = 0;
    failing = new Set(["p2"]);
    n.nudge({ threads: [7] });
    await new Promise((r) => setImmediate(r));
    timers.shift()!.f();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    // A retry of p2 is pending; a newer telling takes over before it and says what that one still had to tell.
    assert.ok(timers.some((t) => t.ms === 1), "p2 is to be told again");
    n.nudge({ threads: [8] });
    failing = new Set();
    const settleAt = timers.findIndex((t) => t.ms === 1000);
    timers.splice(settleAt, 1)[0]!.f();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(timers.some((t) => t.ms === 1), false, "the older telling's retry is stopped");
    assert.deepEqual(sent.slice(-2).map(([p, m]) => [p, m.threads]), [["p1", [7, 8]], ["p2", [7, 8]]], "the superseded telling's keys go with the next");
    await run();
    sent.length = 0;
    failing = new Set(["p1"]);
    n.nudge({ threads: [9] });
    await run();
    failing = new Set();
    n.nudge({ threads: [10] });
    await run();
    assert.equal(sent.at(-1)![1].threads, undefined, "after tries spent, the next says any chat");
    sent.length = 0;
    n.nudge({ threads: Array.from({ length: MOVED_MOST + 1 }, (_, i) => i + 1) });
    await run();
    assert.equal(sent.at(-1)![1].threads, undefined, "past MOVED_MOST: any chat");
    sent.length = 0;
    n.nudge();
    await run();
    assert.equal(sent.at(-1)![1].threads, undefined, "said without keys: any chat");
  } finally { n.close(); }
});

test("a station said to have moved nothing is not read, and none left builds nothing; nothing noted is still read whole", async () => {
  const here = new FakeStation();
  const there = new FakeStation();
  here.truth.set(1, chat(1, "working"));
  const live = rig(here, new Map([["st2", there]]));
  try {
    await live.start();
    here.asked.length = 0; there.asked.length = 0;
    live.changed({ station: "st2", threads: [], sessions: [] });
    live.changed({ threads: [], sessions: [] });
    await live.settle();
    assert.deepEqual([here.asked, there.asked], [[], []], "no outflowChats asked of anyone");
    live.stats.build(false);
    await live.stats.settled();
    assert.deepEqual(here.asked.filter((a) => a.op === "outflowChats").map((a) => a.args.threads), [undefined], "nothing noted: whole");
  } finally { live.stats.close(); }
});

test("a station of two workspaces: a change in one tells the other's stations nothing and moves nothing of its index", async () => {
  // s1 and its chat 1 are W1's, s2 and chat 2 W2's; chat 9 is gone (no session), so it is of every workspace.
  const where: WhereIs = {
    sessionWs: (key) => ({ s1: "W1", s2: "W2" } as Record<string, string>)[key],
    chatSessions: (t) => ({ 1: ["s1"], 2: ["s2"] } as Record<number, string[]>)[t] ?? [],
  };
  assert.deepEqual(movedIn("W2", [1], ["s1"], where), { threads: [], sessions: [] }, "W1's move is nothing of W2's index");
  assert.deepEqual(movedIn("W1", [1, 9], ["s1"], where), { threads: [1, 9], sessions: ["s1"] });
  assert.equal(changedFor("W2", { threads: [1], sessions: ["s1"] }, null, where), null, "W2's stations are not told");
  assert.deepEqual(changedFor("W2", { threads: [1], sessions: [] }, { a: 1 }, where), { method: "comma.changed", workspace: "W2", active: { a: 1 }, threads: [], sessions: [] }, "reads to tell: told, with no key");
  assert.deepEqual(changedFor("W2", null, null, where), { method: "comma.changed", workspace: "W2" }, "not known by key: told, any chat");
  const sent: [string, Json][] = [];
  const timers: (() => void)[] = [];
  const n = peerChangeNotifier({
    workspaces: () => ["W1", "W2"],
    others: async (ws) => (ws === "W1" ? ["p1"] : ["p2"]),
    message: (ws, keys) => changedFor(ws, keys, null, where),
    send: async (peer, msg) => { sent.push([peer, msg]); },
    after: (_ms, f) => { timers.push(f); return () => {}; },
  });
  try {
    n.nudge({ threads: [1], sessions: ["s1"] });
    while (timers.length > 0) { timers.shift()!(); await new Promise((r) => setImmediate(r)); }
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(sent.map(([p, m]) => [p, m.threads]), [["p1", [1]]], "only W1's station is told");
  } finally { n.close(); }
});

// The first telling is held in flight until it is refused, after a newer one took over; what the newer one said.
async function supersededInFlight(first: { threads: number[] } | undefined): Promise<Json> {
  const timers: (() => void)[] = [];
  const sent: Json[] = [];
  const held: ((e: Error) => void)[] = [];
  const n = peerChangeNotifier({
    workspaces: () => ["ws"],
    others: async () => ["p1"],
    message: (ws: string, keys: ChangedKeys) => ({ ws, ...(keys === null ? {} : keys) }),
    send: (_peer, msg) => { sent.push(msg); return sent.length === 1 ? new Promise((_, no) => { held.push(no); }) : Promise.resolve(); },
    after: (_ms, f) => { timers.push(f); return () => { const i = timers.indexOf(f); if (i >= 0) timers.splice(i, 1); }; },
    retryMs: [1, 2],
  });
  const tick = async () => { for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r)); };
  try {
    n.nudge(first);
    timers.shift()!();
    await tick();
    assert.equal(held.length, 1, "the first telling is in flight");
    n.nudge({ threads: [2] });
    timers.shift()!();
    await tick();
    held[0]!(new Error("down"));
    await tick();
    assert.equal(sent.length, 2);
    assert.deepEqual(timers, [], "nothing left to retry: the refused telling was superseded");
    return sent[1];
  } finally { n.close(); }
}

test("a telling superseded in flight, then refused: the newer says both tellings' chats", async () => {
  assert.deepEqual((await supersededInFlight({ threads: [1] })).threads, [1, 2]);
});

test("a telling of any chat superseded in flight, then refused: the newer says any chat too", async () => {
  assert.equal((await supersededInFlight(undefined)).threads, undefined);
});

test("MOVED_MOST applies to one station at a time, including on retry", async () => {
  const here = new FakeStation(), a = new FakeStation(), b = new FakeStation(), idle = new FakeStation();
  const peers = new Map([["a", a], ["b", b], ["idle", idle]]);
  const all = [here, a, b, idle];
  for (const s of all) for (let t = 1; t <= 80; t++) s.truth.set(t, chat(t, "working"));
  const keys = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
  const clear = () => { for (const s of all) s.asked.length = 0; };
  const asks = () => all.map((s) => s.asked.map(({ op, args }) =>
    op === "outflowUsage" ? "usage" : args.threads === undefined ? "whole" : args.threads.length + args.sessions.length));
  const live = rig(here, peers), whole = rig(here, peers);
  try {
    await live.start();
    await whole.start();
    clear();
    for (let i = 0; i < 1000; i++) live.changed({ station: "a", threads: [1] });
    live.changed({ station: "b", threads: [] });
    await live.settle();
    assert.deepEqual(asks(), [[], [1], [], []]);
    clear();
    a.truth.delete(1);
    b.truth.set(2, chat(2, "need_human"));
    live.changed({ station: "b", threads: keys(33) });
    live.changed({ station: "a", threads: keys(32) });
    await live.settle();
    assert.deepEqual(asks(), [[], [32], [33], []]);
    clear();
    a.truth.set(81, chat(81, "working"));
    b.truth.delete(3);
    live.changed({ station: "a", threads: keys(64) });
    live.changed({ station: "a", sessions: ["s"] });
    live.changed({ station: "b", threads: [3] });
    live.changed({ station: "idle", threads: [], usage: true });
    await live.settle();
    assert.deepEqual(asks(), [[], ["whole"], [1], ["usage"]]);
    clear();
    b.down = true;
    b.truth.delete(4);
    live.changed({ station: "a", threads: keys(64) });
    live.changed({ station: "b", threads: [4], usage: true });
    await live.settle();
    assert.deepEqual(a.asked.map((q) => q.args.threads), [keys(64)]);
    assert.ok(tasksOf(live.stats.tasks).has("4@b"));
    b.down = false;
    clear();
    live.stats.rebuildIfUnread();
    await live.stats.settled();
    assert.deepEqual(asks(), [[], [], ["usage", 1], []]);
    // Stats keeps historical chats, so compare two indexes built from the same initial snapshot.
    whole.stats.build();
    await whole.stats.settled();
    assert.deepEqual(tasksOf(live.stats.tasks), tasksOf(whole.stats.tasks));
    assert.deepEqual(tasksOf(live.stats.stats), tasksOf(whole.stats.stats));
  } finally { live.stats.close(); whole.stats.close(); }
});
