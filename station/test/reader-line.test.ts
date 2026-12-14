// The readers' two lines (read/pool.ts): what the station tells is read by its own reader, whatever devices ask; among
// what devices ask, bulk reads leave room for a chat's.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { catalog, learn } from "../src/accounts/catalog.ts";
import { wall } from "../src/ops/fibers.ts";
import { log } from "../src/ops/log.ts";
import { MbReader, Said, type Ask } from "../src/read/mb-reader.ts";
import { Readers } from "../src/read/pool.ts";
import { Store, newMessage } from "../src/store/store.ts";
import { REFERENCE } from "./reference.ts";
import { Worker } from "node:worker_threads";

/// Readers answering by reader-line-worker.mjs, and its state: how many reads started, which kinds, and the gate.
function gated(size: number) {
  const data = mkdtempSync(join(tmpdir(), "reader-line-"));
  const readers = new Readers(data, size, (at) => new Worker(new URL("./reader-line-worker.mjs", import.meta.url), { workerData: { data: at } }));
  const state = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 3));
  const args = (hold: boolean) => ({ state: state.buffer, hold });
  const started = async (wanted: number) => {
    for (let count = Atomics.load(state, 0); count < wanted; count = Atomics.load(state, 0)) await Atomics.waitAsync(state, 0, count).value;
  };
  const open = async (asked: Promise<string>[]) => {
    Atomics.store(state, 2, 1);
    Atomics.notify(state, 2);
    const settled = await Promise.allSettled(asked);
    readers.close();
    rmSync(data, { recursive: true, force: true });
    return settled;
  };
  return { readers, state, args, started, open };
}

test("a read abandoned while waiting never reaches a reader", { timeout: 30_000 }, async () => {
  const { readers, state, args, started, open } = gated(1);
  const asked = [readers.read("thread", args(true), "en")];
  let settled: PromiseSettledResult<string>[];
  try {
    await started(1);
    const waiting = new AbortController();
    asked.push(readers.read("thread", args(false), "en", { signal: waiting.signal }));
    waiting.abort();
    const already = new AbortController();
    already.abort();
    asked.push(readers.read("thread", args(false), "en", { signal: already.signal }));
  } finally {
    settled = await open(asked);
  }
  assert.deepEqual(settled.map((s) => s.status), ["fulfilled", "rejected", "rejected"]);
  assert.equal(Atomics.load(state, 0), 1, "neither abandoned read started");
});

test("a read abandoned while running cannot return a late answer or hold the next read", { timeout: 30_000 }, async () => {
  const { readers, state, args, started, open } = gated(1);
  const controller = new AbortController();
  const asked = [readers.read("thread", args(true), "en", { signal: controller.signal })];
  let settled: PromiseSettledResult<string>[];
  try {
    await started(1);
    controller.abort();
    asked.push(readers.read("thread", args(false), "en"));
  } finally {
    settled = await open(asked);
  }
  assert.deepEqual(settled.map((s) => s.status), ["rejected", "fulfilled"]);
  assert.equal(Atomics.load(state, 0), 2, "the next read was answered");
});

// On a station (2026-11-02 15:41 UTC) a usage read held one reader for 97 s and sidebar updates the other: what was told of
// two messages just said waited 50 s and 31 s, a push notice 55 s.
test("what the station tells is read while every reader of what devices ask is held", { timeout: 30_000 }, async () => {
  const { readers, state, args, started, open } = gated(2);
  const asked = [readers.read("thread", args(true), "en"), readers.read("thread", args(true), "en"), readers.read("usage", args(true), "en")];
  try {
    await started(2);
    const told = await readers.read("told", args(false), "en", { told: true });
    assert.equal(told, "{}");
    assert.equal(Atomics.load(state, 0), 3, "the device reads still held, the third still waiting");
  } finally {
    const settled = await open(asked);
    assert.ok(settled.every((s) => s.status === "fulfilled"));
  }
});

test("what devices ask is read while the station's own reader is held", { timeout: 30_000 }, async () => {
  const { readers, args, started, open } = gated(2);
  const asked = [readers.read("chatRows", args(true), "en", { told: true })];
  try {
    await started(1);
    assert.equal(await readers.read("thread", args(false), "en"), "{}");
  } finally {
    await open(asked);
  }
});

for (const bulk of ["usage", "openJobs", "changed", "timeline", "aNewRead"]) test(`a chat can be read while ${bulk} reads are held`, { timeout: 30_000 }, async () => {
  const { readers, state, args, started, open } = gated(2);
  // Two bulk reads: one takes a reader, the other waits, leaving the second reader to the chat.
  const asked = [readers.read(bulk, args(true), "en"), readers.read(bulk, args(true), "en")];
  try {
    await started(1);
    assert.equal(await readers.read("thread", args(false), "en"), "{}");
    assert.equal(Atomics.load(state, 1) & 1, 1);
  } finally {
    const settled = await open(asked);
    assert.ok(settled.every((s) => s.status === "fulfilled"), "the waiting bulk read is taken once a reader is free");
  }
  assert.equal(Atomics.load(state, 0), 3);
});

// Use the production moved line. Only the reader's reply and the wall clock are under test control.
function moved(t: TestContext, size = 2) {
  const dir = mkdtempSync(join(tmpdir(), "reader-moved-"));
  const readers = new Readers(dir, size);
  t.after(() => {
    readers.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let now = 0;
  let work = 0;
  const starts: { ask: Ask; at: number }[] = [];
  const running: { end: number; reply: () => void }[] = [];
  // (the next read given a reader refused, as one whose store could not be opened is)
  let refuse = false;
  t.mock.method(wall, "now", () => now);
  t.mock.method(wall, "after", () => () => {});
  t.mock.method(MbReader.prototype, "postMessage", function(this: MbReader, ask: Ask) {
    const cost = ask.op === "usageWorkload" ? 5000 : 1;
    work += cost;
    starts.push({ ask, at: now });
    const refused = refuse;
    refuse = false;
    running.push({ end: now + cost, reply: () => this.emit("message", refused ? { id: ask.id, status: 500, error: "attach failed" } : { id: ask.id, text: JSON.stringify([ask.op, ask.args.thread]) }) });
  });
  function drain() {
    while (running.length) {
      running.sort((a, b) => a.end - b.end);
      const next = running.shift()!;
      now = next.end;
      next.reply();
    }
    return work;
  }
  return { readers, starts, drain, refuseNext: () => { refuse = true; } };
}

test("bounded chat pages use the free reader during a slow aggregate", async (t) => {
  const { readers, starts, drain } = moved(t);
  const pages = [
    [["after", "12"], ["limit", "50"]], { after: "0", limit: "500" },
    { from: "70", to: "70" }, [["from", "0"], ["to", "499"]],
    { before: "9" }, {},
  ];
  const slow = readers.read("usageWorkload", {}, "en");
  const expected: string[] = [];
  const answers = Array.from({ length: 100 }, (_, i) => {
    const op = i % 2 ? "letters" : "entries";
    expected.push(JSON.stringify([op, i]));
    return readers.read(op, { thread: i, params: pages[Math.floor(i / 2) % pages.length] }, "en");
  });
  const work = drain();
  assert.equal(await slow, '["usageWorkload",null]');
  assert.deepEqual(await Promise.all(answers), expected);
  assert.equal(starts.length, 101);
  assert.equal(work, 5100);
  // All 100 arrive at virtual time zero. Starts are in wait order, even if pages change places.
  const short = starts.slice(1);
  const waits = (group: typeof short) => {
    const at = (p: number) => group[Math.ceil(group.length * p) - 1].at;
    return { count: group.length, p50: at(0.5), p95: at(0.95), max: at(1) };
  };
  const gap = (s: typeof short[number]) => {
    const params = s.ask.args.params;
    const fields = Array.isArray(params) ? Object.fromEntries(params) : params;
    return "after" in fields || "from" in fields;
  };
  const quantiles = { all: waits(short), gapsAndRanges: waits(short.filter(gap)), latestAndBefore: waits(short.filter((s) => !gap(s))) };
  t.diagnostic(JSON.stringify({ calls: starts.length, work, quantiles }));
  assert.deepEqual(quantiles.all, { count: 100, p50: 49, p95: 94, max: 99 });
  assert.deepEqual(quantiles.gapsAndRanges, { count: 68, p50: 65, p95: 96, max: 99 });
  assert.deepEqual(quantiles.latestAndBefore, { count: 32, p50: 16, p95: 31, max: 32 });
});

test("unbounded or ambiguous pages and background pages leave room for the next chat", async (t) => {
  const { readers, starts, drain } = moved(t);
  const bulk = [
    { after: "1" }, { after: "1", limit: 50 }, { after: 1, limit: "50" },
    ...["", "0", "501", "5.0", "1e2", "+1", "-1", " 1", "NaN"].map((limit) => ({ after: "0", limit })),
    { after: "9007199254740992", limit: "1" }, { after: "0", before: "1", limit: "1" },
    { after: "1", from: "1", to: "2", limit: "1" }, { from: "1", to: "2", before: "3" },
    { from: "0", to: "500", limit: "1" }, { from: "1" }, { to: "1" }, { from: "2", to: "1" },
    { from: "-1", to: "1" }, { from: "1", to: 2 }, { from: "9007199254740991", to: "9007199254740992" },
    [["after", "1"], ["limit", "1"], ["limit", "2"]], [["from", "0"], ["from", "1"], ["to", "1"]],
    [["after", "1"], ["limit", "1", "2"]], [["after", "1"], ["limit", "1"], null],
  ];
  const asked = [readers.read("usageWorkload", {}, "en")];
  for (const params of bulk) asked.push(readers.read("entries", { params }, "en"));
  asked.push(readers.read("letters", { params: { from: "1", to: "1" } }, "en", { background: true }));
  asked.push(readers.read("thread", {}, "en"));
  drain();
  await Promise.all(asked);
  assert.deepEqual(starts.slice(0, 2).map((s) => s.ask.op), ["usageWorkload", "thread"]);
  assert.equal(starts[2].at, 5000);
  assert.equal(starts.at(-1)!.ask.op, "letters");
  assert.equal(starts.length, asked.length);
});

for (const size of [1, 2]) test(`bounded pages leave earlier bulk reads in place with ${size} reader(s)`, async (t) => {
  const { readers, starts, drain } = moved(t, size);
  const asked = Array.from({ length: size }, () => readers.read("thread", {}, "en"));
  asked.push(readers.read("usageWorkload", {}, "en"));
  for (let i = 0; i < 10; i++) asked.push(readers.read("entries", { params: { after: "1", limit: "50" } }, "en"));
  asked.push(readers.read("letters", { params: { before: "9" } }, "en"));
  drain();
  await Promise.all(asked);
  assert.deepEqual(starts.slice(size, size + 3).map((s) => s.ask.op), ["letters", "usageWorkload", "entries"]);
  assert.equal(starts[size + 2].at, size === 1 ? 5002 : 2);
  assert.equal(starts.length, asked.length);
});

for (const first of ["entries", "usageWorkload"]) test(`a single gap and a bulk read start together with ${first} first`, async (t) => {
  const { readers, starts, drain } = moved(t);
  const gap = () => readers.read("entries", { params: { from: "4", to: "4" } }, "en");
  const bulk = () => readers.read("usageWorkload", {}, "en");
  const asked = first === "entries" ? [gap(), bulk()] : [bulk(), gap()];
  drain();
  await Promise.all(asked);
  assert.deepEqual(starts.map((s) => s.at), [0, 0]);
});

for (const [kind, page] of [
  ["range", { from: "201", to: "250", aroundTs: "001.0200" }],
  ["gap", { aroundTs: "message-7", after: "1", limit: "50" }],
] as const) {
  for (const shape of ["object", "pairs"]) for (const first of ["entries", "usageWorkload"]) {
    test(`aroundTs ${kind} as ${shape} starts beside a slow aggregate with ${first} first`, async (t) => {
      const { readers, starts, drain } = moved(t);
      const args = { thread: 7, params: shape === "pairs" ? Object.entries(page) : { ...page } };
      const original = structuredClone(args);
      const entries = () => readers.read("entries", args, "en");
      const aggregate = () => readers.read("usageWorkload", {}, "en");
      const asked = first === "entries" ? [entries(), aggregate()] : [aggregate(), entries()];
      assert.equal(drain(), 5001);
      await Promise.all(asked);
      assert.deepEqual(starts.map((s) => s.at), [0, 0]);
      const { thread, params } = starts.find((s) => s.ask.op === "entries")!.ask.args;
      assert.deepEqual({ thread, params }, original);
      assert.deepEqual(args, original);
    });
  }
}

test("an aroundTs page waits behind an interactive read", async (t) => {
  const { readers, starts, drain } = moved(t);
  const asked = [
    readers.read("usageWorkload", {}, "en"),
    readers.read("thread", {}, "en"),
    readers.read("entries", { params: { from: "1", to: "500", aroundTs: "t" } }, "en"),
    readers.read("entries", { params: { before: "9" } }, "en"),
  ];
  assert.equal(drain(), 5003);
  await Promise.all(asked);
  assert.deepEqual(starts.slice(2).map(({ ask, at }) => [ask.args.params, at]), [
    [{ before: "9" }, 1], [{ from: "1", to: "500", aroundTs: "t" }, 2],
  ]);
});

test("aroundTs cannot promote letters, background reads or a page without a bounded fallback", async (t) => {
  const { readers, starts, drain } = moved(t);
  const range = { from: "1", to: "50", aroundTs: "t" };
  const bulk = [
    { ...range, aroundTs: "" }, { ...range, aroundTs: 1 }, { ...range, aroundTs: null },
    { ...range, to: "501" }, { ...range, from: "01" }, { ...range, limit: "1" },
    { from: "1", to: "50", unknown: "t" }, { after: "1", aroundTs: "t" },
    { after: "1", limit: "501", aroundTs: "t" }, { after: "1", limit: 50, aroundTs: "t" },
    [["from", "1"], ["to", "50"], ["aroundTs", "t"], ["aroundTs", "u"]],
    [["after", "1"], ["aroundTs", "t"], ["aroundTs", "u"]],
    [["after", "1"], ["limit", "50"], ["aroundTs", "t", "u"]],
  ];
  const asked = [
    readers.read("usageWorkload", {}, "en"),
    ...bulk.map((params) => readers.read("entries", { params }, "en")),
    readers.read("letters", { params: range }, "en"),
    readers.read("entries", { params: range }, "en", { background: true }),
    readers.read("thread", {}, "en"),
  ];
  assert.equal(drain(), 5000 + asked.length - 1);
  await Promise.all(asked);
  assert.deepEqual(starts.slice(0, 2).map((s) => s.ask.op), ["usageWorkload", "thread"]);
  assert.equal(starts[2].at, 5000);
  assert.equal(starts.at(-1)!.ask.op, "entries");
});

test("with one reader a bounded page still waits and can be cancelled", async (t) => {
  const { readers, starts, drain } = moved(t, 1);
  const controller = new AbortController();
  const slow = readers.read("usageWorkload", {}, "en");
  const page = readers.read("entries", { params: { after: "1", limit: "50" } }, "en", { signal: controller.signal });
  controller.abort();
  drain();
  await assert.rejects(page, /read cancelled/);
  await slow;
  assert.equal(starts.length, 1);
});

test("the Pion reader gets context only when it can use it, as of dispatch", async (t) => {
  const { readers, starts, drain } = moved(t, 1);
  readers.names.set("pat@example.com", "Pat");
  const processes = t.mock.fn(() => new Map([["s", "running"]]));
  const keys = t.mock.fn(() => new Map([["s", "key"]]));
  readers.processes = processes;
  readers.clientKeys = keys;
  const previous = catalog().models;
  t.after(() => { learn(previous); });
  learn({ "example-model": { name: "Example" } });
  const reads = [
    "latestMessages", "usageWorkload", "usageTurns", "usageCalls", "policyChecks", "internalProfileHours", "threadList",
    "memory", "machineSession", "machineSessions", "transcriptState", "tailRead",
  ];
  const answers = reads.map((op) => readers.read(op, {}, "en"));
  drain();
  await Promise.all(answers);
  assert.deepEqual(starts[0].ask.catalog, catalog().models);
  assert.equal(starts.find(({ ask }) => ask.op === "threadList")!.ask.catalog, undefined);
  assert.equal(processes.mock.callCount(), 0);
  assert.equal(keys.mock.callCount(), 0);
  // (an args-only read carries none of them, not even empty: the program would read an empty one as the whole map)
  for (const { ask } of starts) assert.deepEqual(contextOf(ask), {}, ask.op);

  const first = readers.read("threadList", {}, "en");
  const changed = readers.read("changed", { op: "sharedChats", args: {} }, "en");
  const entries = readers.read("entries", { params: {} }, "en");
  const usage = readers.read("usage", {}, "en");
  readers.names.set("pat@example.com", "New name");
  processes.mock.mockImplementation(() => new Map([["s", "idle"]]));
  keys.mock.mockImplementation(() => new Map([["s", "new key"]]));
  drain();
  await Promise.all([first, changed, entries, usage]);
  const [given, ...after] = starts.slice(-3);
  // The first read to use them gets them whole, as of its dispatch; the reads after, while nothing changes, none.
  assert.deepEqual(contextOf(given.ask), { names: [["pat@example.com", "New name"]], processes: [["s", "idle"]], clientKeys: [["s", "new key"]] });
  for (const { ask } of after) assert.deepEqual(contextOf(ask), {}, ask.op);
});

/// The maps of Node's an ask carries, whole or changed.
function contextOf(ask: Ask): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of ["names", "processes", "clientKeys", "namesDelta", "processesDelta", "clientKeysDelta"] as const) if (ask[k] !== undefined) out[k] = ask[k];
  return out;
}

test("the Pion reader is given what changed of Node's maps, and all of them again where it may not hold them", async (t) => {
  const { readers, starts, drain, refuseNext } = moved(t, 1);
  const people = new Map(Array.from({ length: 4 }, (_, i) => [`p${i}@example.com`, `Person ${i}`] as [string, string]));
  for (const [k, v] of people) readers.names.set(k, v);
  let working = new Map([["k-0", "running"], ["k-1", "idle"], ["k-2", "running"]]);
  readers.processes = () => working;
  readers.clientKeys = () => new Map();
  const read = async () => {
    const answer = readers.read("entries", { params: {} }, "en");
    drain();
    await answer;
    return contextOf(starts.at(-1)!.ask);
  };
  assert.deepEqual(await read(), { names: [...people], processes: [...working], clientKeys: [] });
  assert.deepEqual(await read(), {});
  // One name changed, one added, one gone; a session ended and another begun: only those.
  readers.names.set("p1@example.com", "Renamed");
  readers.names.set("p9@example.com", "Nine");
  readers.names.delete("p2@example.com");
  working = new Map([["k-0", "running"], ["k-1", "idle"], ["k-3", "running"]]);
  assert.deepEqual(await read(), {
    namesDelta: [["p1@example.com", "Renamed"], ["p9@example.com", "Nine"], ["p2@example.com", null]],
    processesDelta: [["k-3", "running"], ["k-2", null]],
  });
  assert.deepEqual(await read(), {});
  // Where every one changed, the map whole: never more than it.
  working = new Map([["k-7", "idle"]]);
  assert.deepEqual(await read(), { processes: [["k-7", "idle"]] });
  working = new Map();
  assert.deepEqual(await read(), { processes: [] });
  // A read the program refused may not have reached where it learns them: the next gets all of them whole.
  readers.names.set("p0@example.com", "Changed before a refusal");
  refuseNext();
  await assert.rejects(read(), /attach failed/);
  assert.deepEqual(contextOf(starts.at(-1)!.ask), { namesDelta: [["p0@example.com", "Changed before a refusal"]] });
  assert.deepEqual(await read(), { names: [...readers.names], processes: [], clientKeys: [] });
  assert.deepEqual(await read(), {});
});

test("a reader started again is given Node's maps whole", async (t) => {
  const { readers, starts, drain } = moved(t, 1);
  readers.names.set("pat@example.com", "Pat");
  const read = async () => {
    const answer = readers.read("thread", {}, "en");
    drain();
    await answer;
    return contextOf(starts.at(-1)!.ask);
  };
  assert.deepEqual(await read(), { names: [["pat@example.com", "Pat"]], processes: [], clientKeys: [] });
  assert.deepEqual(await read(), {});
  // (its reader let go, as one idle or short of memory is)
  assert.ok(readers.trimIdle() >= 1);
  assert.deepEqual(await read(), { names: [["pat@example.com", "Pat"]], processes: [], clientKeys: [] });
});

test("Pion and the reference reader return the same messages with different request sizes", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "reader-context-"));
  const store = Store.open(join(dir, "stillfail.db"));
  const program = new Readers(dir, 1);
  const reference = new Readers(dir, 1, REFERENCE);
  try {
    const thread = store.openThread("ember", "CHAT", "one", "One", null).id;
    store.insertMessage(newMessage(thread, "1", "person", "pat@example.com", "one"));
    const asks: Ask[] = [];
    for (const pool of [program, reference]) {
      pool.onGive = (ask) => asks.push(ask);
      pool.names.set("pat@example.com", "Pat");
      pool.processes = () => new Map([["s", "running"]]);
      pool.clientKeys = () => new Map([["s", "key"]]);
    }
    const read = (pool: Readers) => pool.read("latestMessages", { thread, limit: 10 }, "en");
    const result = await read(program);
    assert.match(result, /"one"/);
    assert.deepEqual(JSON.parse(result), JSON.parse(await read(reference)));
    assert.equal(asks.length, 2);
    const [pion, worker] = asks;
    assert.deepEqual([worker.names, worker.processes, worker.clientKeys], [[["pat@example.com", "Pat"]], [["s", "running"]], [["s", "key"]]]);
    const bytes = (ask: Ask) => Buffer.byteLength(JSON.stringify({ ...ask, catalog: undefined }));
    t.diagnostic(JSON.stringify({ pionBytes: bytes(pion), referenceBytes: bytes(worker) }));
    assert.equal(bytes(pion), bytes({ ...worker, names: undefined, processes: undefined, clientKeys: undefined }));
    assert.ok(bytes(pion) < bytes(worker));
  } finally {
    program.close();
    reference.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the Pion reader reads Node's maps given whole, changed or left out as the reference reader is given them whole", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "reader-known-"));
  const store = Store.open(join(dir, "stillfail.db"));
  const program = new Readers(dir, 1);
  const reference = new Readers(dir, 1, REFERENCE);
  t.after(() => {
    program.close();
    reference.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const thread = store.openThread("ember", "CHAT", "one", "One", null).id;
  store.insertMessage(newMessage(thread, "1", "person", "pat@example.com", "one"));
  store.insertMessage(newMessage(thread, "2", "person", "lin@example.com", "two"));
  const asks: Ask[] = [];
  program.onGive = (ask) => asks.push(ask);
  const read = async () => {
    const [a, b] = [await program.read("entries", { thread, params: {} }, "en"), await reference.read("entries", { thread, params: {} }, "en")];
    assert.equal(a, b);
    return { answer: a, given: contextOf(asks.at(-1)!) };
  };
  for (const pool of [program, reference]) {
    pool.names.set("pat@example.com", "Pat");
    pool.names.set("kim@example.com", "Kim");
  }
  const whole = await read();
  assert.ok(whole.answer.includes("\"Pat\""), whole.answer);
  assert.deepEqual(whole.given, { names: [["pat@example.com", "Pat"], ["kim@example.com", "Kim"]], processes: [], clientKeys: [] });
  const left = await read();
  assert.deepEqual(left, { answer: whole.answer, given: {} });
  for (const pool of [program, reference]) {
    pool.names.set("pat@example.com", "Patricia");
    pool.names.set("lin@example.com", "Lin");
  }
  const changed = await read();
  assert.deepEqual(changed.given, { namesDelta: [["pat@example.com", "Patricia"], ["lin@example.com", "Lin"]] });
  assert.ok(changed.answer.includes("\"Patricia\"") && changed.answer.includes("\"Lin\""), changed.answer);
  for (const pool of [program, reference]) pool.names.delete("pat@example.com");
  const gone = await read();
  assert.deepEqual(gone.given, { namesDelta: [["pat@example.com", null]] });
  assert.ok(!gone.answer.includes("Patricia") && gone.answer.includes("\"Lin\""), gone.answer);
});

// On a station (2026-11-03) a device's history sweep (POST /batch, four pages at once, 1 to 4 s each) held the sidebar, a
// session opened and the rest 10 s and more behind it.
test("a history brought on in the background is read after every other read, one page at a time, a reader left beside it", { timeout: 30_000 }, async () => {
  const { readers, state, args, started, open } = gated(2);
  const background = { background: true };
  const pages = [readers.read("timeline", args(true), "en", background), readers.read("timeline", args(true), "en", background)];
  const asked = [...pages];
  try {
    await started(1);
    // One page at a time: the other waits, and the sidebar is read beside it.
    assert.equal(await readers.read("chats", args(false), "en"), "{}");
    assert.equal(Atomics.load(state, 0), 2, "the second page still waits");
    // What a device asks meanwhile goes before the page waiting.
    asked.push(readers.read("session", args(true), "en"));
    await started(3);
    assert.equal(Atomics.load(state, 0), 3, "the session read, the page still waiting");
  } finally {
    const settled = await open(asked);
    assert.ok(settled.every((s) => s.status === "fulfilled"), "the page waiting is read once nothing else is");
  }
  assert.equal(Atomics.load(state, 0), 4);
});

test("a history's pages are read by readers of their own: what devices ask is read beside them", { timeout: 30_000 }, async () => {
  // In line with what devices ask, the sidebar and a chat opened waited 20 s and more behind them on a station (2026-11-03).
  const { readers, state, args, started, open } = gated(2);
  const asked = [readers.read("timeline", args(true), "en"), readers.read("timeline", args(true), "en")];
  try {
    await started(2);
    // Both of the pages' readers held: a bulk read and a chat's are read all the same.
    asked.push(readers.read("usage", args(true), "en"));
    await started(3);
    assert.equal(await readers.read("thread", args(false), "en"), "{}");
  } finally {
    const settled = await open(asked);
    assert.ok(settled.every((s) => s.status === "fulfilled"));
  }
});

test("a stretch of a history filled in brief is read behind the rest; one read whole is not", { timeout: 30_000 }, async () => {
  const { readers, state, args, started, open } = gated(2);
  const stretch = (whole: boolean) => ({ ...args(true), from: "0", to: "999", ...(whole ? {} : { brief: "1" }) });
  const asked = [readers.read("timeline", stretch(false), "en"), readers.read("timeline", stretch(false), "en")];
  try {
    await started(1);
    assert.equal(await readers.read("chats", args(false), "en"), "{}", "the sidebar beside the stretch, the other stretch waiting");
    assert.equal(Atomics.load(state, 0), 2);
    // A step opened: read whole, someone waits on it; it goes before the stretch waiting.
    asked.push(readers.read("timeline", stretch(true), "en"));
    await started(3);
  } finally {
    const settled = await open(asked);
    assert.ok(settled.every((s) => s.status === "fulfilled"));
  }
  assert.equal(Atomics.load(state, 0), 4);
});

test("the sidebar, a session's detail and the jobs up are read beside a slow bulk read, before another waiting", { timeout: 30_000 }, async () => {
  const { readers, state, args, started, open } = gated(2);
  // A slow usage read holds one reader, another waits for the one left.
  const asked = [readers.read("usage", args(true), "en"), readers.read("usage", args(true), "en")];
  try {
    await started(1);
    assert.equal(await readers.read("chats", args(false), "en"), "{}");
    assert.equal(await readers.read("session", args(false), "en"), "{}");
    // So are the jobs up without their chats; with their chats, they are a bulk read (below).
    assert.equal(await readers.read("openJobs", { ...args(false), chats: false }, "en"), "{}");
    assert.equal(Atomics.load(state, 0), 4, "the usage read waiting still waits");
  } finally {
    const settled = await open(asked);
    assert.ok(settled.every((s) => s.status === "fulfilled"));
  }
});

// On a station (2026-11-02) the log waited up to 98 s behind bulk reads, growing until the main connection wrote it itself;
// then, going before them in their readers, it held the one left for a chat 53 s (2026-11-03).
test("the database's log is written into it by a reader of its own, while every device reader is held", { timeout: 30_000 }, async () => {
  const { readers, state, args, started, open } = gated(2);
  const asked = [readers.read("thread", args(true), "en"), readers.read("thread", args(true), "en"), readers.read("usage", args(true), "en")];
  try {
    await started(2);
    assert.equal(await readers.read("checkpoint", args(false), "en"), "{}");
    assert.equal(Atomics.load(state, 0), 3, "the device reads still held, the usage read still waiting");
  } finally {
    const settled = await open(asked);
    assert.ok(settled.every((s) => s.status === "fulfilled"));
  }
});

test("the year's history does not wait for old remote task statistics nor hold a device reader", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "reader-minute-"));
  const store = Store.open(join(dir, "stillfail.db"));
  const readers = new Readers(dir, 1);
  store.db.exec("UPDATE remote_run_progress SET done = 0");
  const history = readers.read("usage", { from: 0, to: 100, tz: 0, reading: false, history: true, viewer: null }, "en");
  try {
    await readers.read("checkpoint", {}, "en");
    const result = JSON.parse(await history);
    assert.deepEqual(result.history.days, []);
    assert.deepEqual(result.rows, []);
    assert.equal(result.history.remoteRuns, undefined, "what is not known yet is left out");
    assert.equal((store.db.prepare("SELECT done FROM remote_run_progress WHERE id = 1").get() as { done: number }).done, 0);
  } finally {
    readers.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the readers of what devices ask and of what streams tell are kept idle, started before either is asked", { timeout: 30_000 }, async () => {
  const { wall } = await import("../src/ops/fibers.ts");
  const after = wall.after;
  const due: (() => void)[] = [];
  wall.after = (_ms, f) => (due.push(f), () => {});
  const { readers, state, args, open } = gated(2);
  try {
    readers.warm();
    const lines = readers as any;
    const [asked, told] = [lines.asked.slots[0], lines.told.slots[0]];
    assert.ok(asked !== undefined && told !== undefined, "started before anything is asked");
    await readers.read("thread", args(false), "en");
    assert.deepEqual([lines.asked.slots.length, lines.told.slots.length], [2, 1], "as many as each line has");
    // A minute idle, every timer due: every one of them is kept.
    for (const f of due.splice(0)) f();
    assert.deepEqual([lines.asked.slots.length, lines.told.slots.length], [2, 1]);
    await readers.read("thread", args(false), "en");
    assert.equal(lines.asked.slots[0], asked, "the same reader answers");
    assert.equal(Atomics.load(state, 0), 2);
  } finally {
    wall.after = after;
    await open([]);
  }
});

test("a background read waiting while its line rests is read once it has rested, a timer firing early or not", { timeout: 30_000 }, async () => {
  const { wall } = await import("../src/ops/fibers.ts");
  const [now, after] = [wall.now, wall.after];
  let clock = 1_000;
  // The line's wakes (a reader idle a minute going is not this test's).
  const due: (() => void)[] = [];
  wall.now = () => clock;
  wall.after = (ms, f) => (ms < 60_000 && due.push(f), () => {});
  const { readers, state, args, open } = gated(2);
  try {
    const background = { background: true };
    // The first page takes 50 ms (as the clock says): the line rests 50 ms before the second.
    const first = readers.read("timeline", args(false), "en", background);
    const second = readers.read("timeline", args(false), "en", background);
    clock += 50;
    await first;
    assert.equal(Atomics.load(state, 0), 1, "the second waits while the line rests");
    // A timer firing a moment before the rest is over: the line is looked at again later.
    clock += 49;
    for (const f of due.splice(0)) f();
    assert.equal(Atomics.load(state, 0), 1);
    assert.ok(due.length > 0, "looked at again once it has rested");
    clock += 1;
    for (const f of due.splice(0)) f();
    assert.equal(await second, "{}");
  } finally {
    [wall.now, wall.after] = [now, after];
    await open([]);
  }
});

test("a batch's chat reads, in the background, are read one at a time beside what a device asks, not as it is", { timeout: 30_000 }, async () => {
  const { readers, state, args, started, open } = gated(2);
  const background = { background: true };
  const asked = [readers.read("thread", args(true), "en", background), readers.read("thread", args(true), "en", background)];
  try {
    await started(1);
    // The second waits: one at a time, a reader left for a chat someone opens.
    assert.equal(await readers.read("thread", args(false), "en"), "{}");
    assert.equal(Atomics.load(state, 0), 2, "the second background read still waits");
  } finally {
    const settled = await open(asked);
    assert.ok(settled.every((s) => s.status === "fulfilled"));
  }
  assert.equal(Atomics.load(state, 0), 3);
});

test("a background session list keeps a reader free for an interactive read", { timeout: 30_000 }, async () => {
  const { readers, state, args, started, open } = gated(2);
  const asked = [readers.read("thread", args(true), "en")];
  try {
    await started(1);
    asked.push(readers.read("sessions", args(false), "en", { background: true }));
    assert.equal(await readers.read("thread", args(false), "en"), "{}");
    assert.equal(Atomics.load(state, 0), 2, "the background session list is still waiting");
  } finally { await open(asked); }
});

test("changed sharedChats is interactive while other changed ops stay bulk", { timeout: 30_000 }, async () => {
  const { readers, state, args, started, open } = gated(2);
  // Two bulk usage reads: one runs, one waits, leaving the second reader reserved for interactive and bounded reads.
  const asked = [readers.read("usage", args(true), "en"), readers.read("usage", args(true), "en")];
  try {
    await started(1);
    // POST /changed/shared (`changed` with `op: "sharedChats"`) takes the reserved interactive reader immediately.
    assert.equal(await readers.read("changed", { ...args(false), op: "sharedChats" }, "en"), "{}");
    assert.equal(Atomics.load(state, 0), 2, "sharedChats ran beside the held bulk read");
    // Other changed ops (chats/sessions/threads/usage) stay bulk and must NOT jump onto the reserved reader.
    for (const op of ["chats", "sessions", "threads", "usage"] as const) {
      asked.push(readers.read("changed", { ...args(false), op }, "en"));
    }
    assert.equal(await readers.read("thread", args(false), "en"), "{}");
    assert.equal(Atomics.load(state, 0), 3, "bulk changed ops waited behind bulk while interactive thread ran");
  } finally {
    const settled = await open(asked);
    assert.ok(settled.every((s) => s.status === "fulfilled"));
  }
  assert.equal(Atomics.load(state, 0), 8);
});

test("the mesh's scope directory is read beside a slow statistics read, before a bulk read waiting", { timeout: 30_000 }, async () => {
  const { readers, state, args, started, open } = gated(2);
  // Another station's statistics read holds one reader, a usage read waits for the one left.
  const asked = [readers.read("outflowUsage", args(true), "en"), readers.read("usage", args(true), "en")];
  try {
    await started(1);
    assert.equal(await readers.read("internalMeshControl", args(false), "en"), "{}");
    assert.equal(Atomics.load(state, 0), 2, "the usage read waiting still waits");
  } finally {
    const settled = await open(asked);
    assert.ok(settled.every((s) => s.status === "fulfilled"));
  }
});

test("this station's statistics read for its Comma connect, in the background, leaves a reader for a bulk read", { timeout: 30_000 }, async () => {
  const { readers, state, args, started, open } = gated(2);
  const asked = [readers.read("outflowUsage", args(true), "en", { background: true })];
  try {
    await started(1);
    assert.equal(await readers.read("usage", args(false), "en"), "{}");
    assert.equal(Atomics.load(state, 0), 2, "the usage read ran beside the statistics read");
  } finally {
    const settled = await open(asked);
    assert.ok(settled.every((s) => s.status === "fulfilled"));
  }
});

test("concurrent openJobs reads for the same workspace coalesce into one reader call, isolate aborts, and reset on writes", { timeout: 30_000 }, async () => {
  const { readers, state, args, started, open } = gated(2);
  const wsA = { workspace: "ws-a", home: true };
  const wsB = { workspace: "ws-b", home: true };
  const abortOne = new AbortController();
  const asked: Promise<string>[] = [
    readers.read("openJobs", { ...args(true), viewer: wsA, chats: false }, "en", { signal: abortOne.signal }),
    readers.read("openJobs", { ...args(true), viewer: wsA, chats: false }, "en"),
    readers.read("openJobs", { ...args(true), viewer: wsA, chats: false }, "zh"),
  ];
  let settled: PromiseSettledResult<string>[];
  try {
    await started(1);
    // Aborting one waiter must reject only that waiter and keep the shared read alive for the others.
    abortOne.abort();
    await assert.rejects(asked[0]!, /read cancelled/);
    // A different workspace runs independently rather than joining ws-a's in-flight read.
    asked.push(readers.read("openJobs", { ...args(false), viewer: wsB, chats: false }, "en"));
    await started(2);
    assert.equal(await asked[3], "{}");
    // A store write (`checkpointSoon`) invalidates the in-flight key so a new caller reads a fresh snapshot.
    readers.checkpointSoon();
    asked.push(readers.read("openJobs", { ...args(false), viewer: wsA, chats: false }, "en"));
    await started(3);
    assert.equal(await asked[4], "{}");
    assert.equal(Atomics.load(state, 0), 3, "three ws-a callers shared one read, plus ws-b and post-write read");
  } finally {
    settled = await open(asked);
  }
  assert.deepEqual(settled.map((s) => s.status), ["rejected", "fulfilled", "fulfilled", "fulfilled", "fulfilled"]);
});

test("aborting every waiter of a coalesced openJobs read cancels the underlying read", { timeout: 30_000 }, async () => {
  const { readers, state, args, started, open } = gated(1);
  const viewer = { workspace: "ws-a", home: true };
  const c1 = new AbortController();
  const c2 = new AbortController();
  const asked = [
    readers.read("openJobs", { ...args(true), viewer, chats: false }, "en", { signal: c1.signal }),
    readers.read("openJobs", { ...args(true), viewer, chats: false }, "en", { signal: c2.signal }),
  ];
  let settled: PromiseSettledResult<string>[];
  try {
    await started(1);
    c1.abort();
    c2.abort();
    await assert.rejects(asked[0]!, /read cancelled/);
    await assert.rejects(asked[1]!, /read cancelled/);
    asked.push(readers.read("thread", args(false), "en"));
    await started(2);
    assert.equal(await asked[2], "{}");
  } finally {
    settled = await open(asked);
  }
  assert.deepEqual(settled.map((s) => s.status), ["rejected", "rejected", "fulfilled"]);
  assert.equal(Atomics.load(state, 0), 2, "only one coalesced openJobs started and was cancelled when all waiters aborted");
});

test("background slow-read warnings ignore intentional rest waits, tag slow background executions, and keep foreground wait warnings", { timeout: 30_000 }, async () => {
  const { wall } = await import("../src/ops/fibers.ts");
  const { hearLines } = await import("../src/ops/log.ts");
  const [now, after] = [wall.now, wall.after];
  let clock = 1_000;
  const due: (() => void)[] = [];
  const slowLogs: Record<string, unknown>[] = [];
  wall.now = () => clock;
  wall.after = (ms, f) => (ms < 60_000 && due.push(f), () => {});
  hearLines((line) => {
    if (line.level === "WARN" && line.at === "readers" && line.message === "a read went slowly") {
      slowLogs.push(line.fields);
    }
  });
  const bg = gated(2);
  const fg = gated(1);
  try {
    // 1. Slow background timeline read (> SLOW_MS) warns with `background: true` and arms `line.rested`.
    const first = bg.readers.read("timeline", { ...bg.args(true), key: "s1" }, "en", { background: true });
    await bg.started(1);
    clock += 2_500;
    // 2. Next fast background read queues while the first finishes and then sleeps through the 2.5 s rest window.
    const second = bg.readers.read("timeline", { ...bg.args(false), key: "s2" }, "en", { background: true });
    Atomics.store(bg.state, 2, 1);
    Atomics.notify(bg.state, 2);
    assert.equal(await first, "{}");
    assert.equal(slowLogs.length, 1);
    assert.equal(slowLogs[0]!.op, "timeline");
    assert.equal(slowLogs[0]!.background, true);
    assert.equal(slowLogs[0]!.waitedMs, 0);
    assert.equal(slowLogs[0]!.ms, 2_500);
    assert.equal(Atomics.load(bg.state, 0), 1, "the second background read rests before running");
    clock += 2_500;
    for (const f of due.splice(0)) f();
    assert.equal(await second, "{}");
    assert.equal(Atomics.load(bg.state, 0), 2);
    assert.equal(slowLogs.length, 1, "fast background read delayed only by rest does not emit a slow-read warning");

    // 3. Foreground reads still warn when queued past SLOW_MS even if their own execution is fast, without `background`.
    const fg1 = fg.readers.read("thread", fg.args(true), "en");
    await fg.started(1);
    const fg2 = fg.readers.read("thread", fg.args(false), "en");
    clock += 2_500;
    Atomics.store(fg.state, 2, 1);
    Atomics.notify(fg.state, 2);
    assert.equal(await fg1, "{}");
    assert.equal(await fg2, "{}");
    assert.equal(slowLogs.length, 3);
    assert.equal(slowLogs[1]!.op, "thread");
    assert.equal(slowLogs[1]!.background, undefined);
    assert.equal(slowLogs[1]!.ms, 2_500);
    assert.equal(slowLogs[2]!.op, "thread");
    assert.equal(slowLogs[2]!.background, undefined);
    assert.equal(slowLogs[2]!.waitedMs, 2_500);
    assert.equal(slowLogs[2]!.ms, 0);
  } finally {
    hearLines(null);
    [wall.now, wall.after] = [now, after];
    await bg.open([]);
    await fg.open([]);
  }
});

test("tailRead runs on its own tail line while both pages slots are held (mbReader and reference), and trimIdle/close clean it up", { timeout: 5_000 }, async () => {
  // 1. Production routing path (`mbReader !== null`): gated stub binary over local TCP gate.
  const dir = mkdtempSync(join(tmpdir(), "reader-line-tail-"));
  const stub = join(dir, "stub-reader.cjs");
  writeFileSync(
    stub,
    `#!/usr/bin/env node
const net = require("node:net");
const readline = require("node:readline");
process.stdout.write(JSON.stringify({ ready: { loadedMs: 1, openedMs: 1 } }) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const ask = JSON.parse(line);
  const reply = () => process.stdout.write(JSON.stringify({ id: ask.id, text: JSON.stringify({ op: ask.op, pid: process.pid }) }) + "\\n");
  if (ask.args && ask.args.gatePort) {
    const sock = net.connect(ask.args.gatePort, "127.0.0.1", () => {
      sock.write(JSON.stringify({ op: ask.op, pid: process.pid }) + "\\n");
    });
    sock.once("data", () => { sock.destroy(); reply(); });
    sock.once("error", () => reply());
    return;
  }
  reply();
});
`,
    "utf8",
  );
  chmodSync(stub, 0o755);

  const sockets: Socket[] = [];
  let heldCount = 0;
  let onHeld: (() => void) | null = null;
  const waitHeld = (wanted: number) =>
    heldCount >= wanted
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          onHeld = () => { if (heldCount >= wanted) { onHeld = null; resolve(); } };
        });
  const server = createServer((sock) => {
    sockets.push(sock);
    let buf = "";
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      if (buf.includes("\n")) {
        heldCount++;
        onHeld?.();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const gatePort = (server.address() as { port: number }).port;

  const readers = Object.assign(new Readers(dir, 2), { mbReader: stub });
  const asked: Promise<string>[] = [];
  try {
    // Occupy both `this.pages` slots with slow `timeline` and `transcriptState` reads.
    asked.push(
      readers.read("timeline", { key: "sess-a", gatePort }, "en"),
      readers.read("transcriptState", { key: "sess-b", gatePort }, "en"),
    );
    await waitHeld(2);
    // `tailRead` must run immediately on `this.tail` without waiting for `this.pages`.
    const tailText = await readers.read("tailRead", { runtime: "claude", state: {} }, "zh", { told: true });
    const tailRes = JSON.parse(tailText) as { op: string; pid: number };
    assert.equal(tailRes.op, "tailRead");
    const lines = readers as any;
    assert.equal(lines.tail.slots.length, 1, "tailRead spawned a dedicated tail slot");
    assert.equal(lines.pages.slots.length, 2, "both pages slots remain held");
    // `trimIdle()` must reclaim the idle `this.tail` slot immediately without touching held `this.pages` slots.
    const trimmed = readers.trimIdle();
    assert.ok(trimmed >= 1, "trimIdle reclaimed idle tail slot");
    assert.equal(lines.tail.slots.length, 0, "tail slot removed by trimIdle");
    assert.equal(lines.pages.slots.length, 2, "held pages slots untouched by trimIdle");
  } finally {
    for (const s of sockets) s.write("go\n");
    await Promise.allSettled(asked);
    readers.close();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }

  // 2. Reference routing path (`mbReader === null`): `tailRead` also uses `this.tail` and is reclaimed by `trimIdle()`.
  const ref = gated(2);
  const refAsked = [
    ref.readers.read("timeline", ref.args(true), "en"),
    ref.readers.read("timeline", ref.args(true), "en"),
  ];
  try {
    await ref.started(2);
    assert.equal(await ref.readers.read("tailRead", ref.args(false), "zh", { told: true }), "{}");
    const refLines = ref.readers as any;
    assert.equal(refLines.tail.slots.length, 1, "reference tailRead uses dedicated tail line");
    assert.ok(ref.readers.trimIdle() >= 1, "reference trimIdle reclaims idle tail slot");
    assert.equal(refLines.tail.slots.length, 0, "reference tail slot removed by trimIdle");
  } finally {
    const settled = await ref.open(refAsked);
    assert.ok(settled.every((s) => s.status === "fulfilled"));
  }
});

test("concurrent identical timeline reads coalesce into one reader call, isolate aborts, separate foreground/background, and do not cache across completions", { timeout: 30_000 }, async () => {
  const { readers, state, args, started, open } = gated(2);
  const abortOne = new AbortController();
  const baseArgs = (hold: boolean, extra: Record<string, unknown> = {}) => ({
    ...args(hold),
    key: "sess-1",
    before: "100",
    limit: "50",
    ...extra,
  });
  const asked: Promise<string>[] = [
    readers.read("timeline", baseArgs(true), "en", { signal: abortOne.signal }),
    readers.read("timeline", baseArgs(true), "en"),
    readers.read("timeline", baseArgs(true), "en"),
  ];
  let settled: PromiseSettledResult<string>[];
  try {
    await started(1);
    // Aborting one waiter rejects only that caller and keeps the shared timeline read running.
    abortOne.abort();
    await assert.rejects(asked[0]!, /read cancelled/);
    // A store write (`checkpointSoon`) must NOT clear `inFlightTimeline` (transcript lives on disk).
    readers.checkpointSoon();
    asked.push(readers.read("timeline", baseArgs(true), "en"));
    // A different foreground key/param runs independently rather than coalescing with `sess-1`.
    asked.push(readers.read("timeline", baseArgs(false, { before: "200" }), "en"));
    await started(2);
    assert.equal(await asked[4], "{}");
    // A background read with identical args must NOT coalesce with the in-flight foreground read.
    asked.push(readers.read("timeline", baseArgs(false), "en", { background: true }));
    // A `filling` background read (`from`+`to`+`brief=1`) must NOT coalesce with a foreground read for the same key.
    asked.push(readers.read("timeline", { ...args(false), key: "sess-1", from: "0", to: "100", brief: "1" }, "en"));
    asked.push(readers.read("timeline", { ...args(false), key: "sess-1", from: "0", to: "100" }, "en"));
    // Wait for the foreground `from`+`to` read (takes the free pages slot immediately).
    await started(3);
    assert.equal(await asked[7], "{}");
    assert.equal(Atomics.load(state, 0), 3, "4 identical sess-1 callers shared 1 call, plus before=200 and foreground from+to");
  } finally {
    settled = await open(asked);
  }
  assert.deepEqual(settled.map((s) => s.status), ["rejected", "fulfilled", "fulfilled", "fulfilled", "fulfilled", "fulfilled", "fulfilled", "fulfilled"]);
  assert.equal(Atomics.load(state, 0), 5, "both background reads (same-args background and filling) ran separately once pages slot freed");

  // After completion, a new identical timeline request must start a fresh read (no cross-request cache).
  const fresh = gated(2);
  try {
    assert.equal(await fresh.readers.read("timeline", { ...fresh.args(false), key: "sess-1", before: "100", limit: "50" }, "en"), "{}");
    assert.equal(await fresh.readers.read("timeline", { ...fresh.args(false), key: "sess-1", before: "100", limit: "50" }, "en"), "{}");
    assert.equal(Atomics.load(fresh.state, 0), 2, "sequential identical timeline reads are not cached");
  } finally {
    await fresh.open([]);
  }
});

test("aborting every waiter of a coalesced timeline read cancels the underlying read", { timeout: 30_000 }, async () => {
  const { readers, state, args, started, open } = gated(2);
  const c1 = new AbortController();
  const c2 = new AbortController();
  const asked = [
    readers.read("timeline", { ...args(true), key: "sess-cancel", before: "10" }, "en", { signal: c1.signal }),
    readers.read("timeline", { ...args(true), key: "sess-cancel", before: "10" }, "en", { signal: c2.signal }),
  ];
  let settled: PromiseSettledResult<string>[];
  try {
    await started(1);
    // Because the two identical callers share 1 pages slot, another session's timeline runs immediately on the 2nd slot.
    asked.push(readers.read("timeline", { ...args(false), key: "sess-other" }, "en"));
    await started(2);
    assert.equal(await asked[2], "{}");
    c1.abort();
    c2.abort();
    await assert.rejects(asked[0]!, /read cancelled/);
    await assert.rejects(asked[1]!, /read cancelled/);
    // A subsequent read for the same key must start a fresh underlying call.
    asked.push(readers.read("timeline", { ...args(false), key: "sess-cancel", before: "10" }, "en"));
    await started(3);
    assert.equal(await asked[3], "{}");
  } finally {
    settled = await open(asked);
  }
  assert.deepEqual(settled.map((s) => s.status), ["rejected", "rejected", "fulfilled", "fulfilled"]);
  assert.equal(Atomics.load(state, 0), 3, "both waiters shared 1 call which cancelled when all aborted, plus sess-other and fresh call");
});

test("sessionPlace, machineSessions, and machineSession run on the dedicated places line with room reservation, payload enrichment, and trimIdle cleanup", { timeout: 15_000 }, async () => {
  // 1. Production routing path (`mbReader !== null`): gated stub binary echoing `ask.args`.
  const dir = mkdtempSync(join(tmpdir(), "reader-line-places-"));
  const stub = join(dir, "stub-places-reader.cjs");
  writeFileSync(
    stub,
    `#!/usr/bin/env node
const net = require("node:net");
const readline = require("node:readline");
process.stdout.write(JSON.stringify({ ready: { loadedMs: 1, openedMs: 1 } }) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const ask = JSON.parse(line);
  const reply = () => process.stdout.write(JSON.stringify({ id: ask.id, text: JSON.stringify({ op: ask.op, pid: process.pid, args: ask.args }) }) + "\\n");
  if (ask.args && ask.args.gatePort) {
    const sock = net.connect(ask.args.gatePort, "127.0.0.1", () => {
      sock.write(JSON.stringify({ op: ask.op, pid: process.pid }) + "\\n");
    });
    sock.once("data", () => { sock.end(); reply(); });
    sock.once("error", () => reply());
    return;
  }
  reply();
});
`,
    "utf8",
  );
  chmodSync(stub, 0o755);

  const sockets: Socket[] = [];
  let heldCount = 0;
  const heldWaiters: Array<() => void> = [];
  const waitHeld = (wanted: number) =>
    heldCount >= wanted
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          const check = () => { if (heldCount >= wanted) resolve(); else heldWaiters.push(check); };
          heldWaiters.push(check);
        });
  const server = createServer((sock) => {
    sock.on("error", () => {});
    sockets.push(sock);
    let buf = "";
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      if (buf.includes("\n")) {
        heldCount++;
        for (const fn of heldWaiters.splice(0)) fn();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const gatePort = (server.address() as { port: number }).port;

  const readers = Object.assign(new Readers(dir, 2), { mbReader: stub });
  const asked: Promise<string>[] = [];
  try {
    // Two slow `machineSessions` reads: with `places.room = true`, the 1st takes slot 1 and the 2nd waits,
    // reserving slot 2 for interactive `sessionPlace`.
    const ms1 = readers.read("machineSessions", { gatePort }, "en");
    const ms2 = readers.read("machineSessions", { gatePort }, "en");
    asked.push(ms1, ms2);
    await waitHeld(1);

    // Interactive `sessionPlace` takes the reserved 2nd slot immediately and receives `placeOf` enrichment (`env` + `now`).
    const placeRes = JSON.parse(await readers.read("sessionPlace", { key: "sess-p1", path: "README.md", lang: "en" }, "en")) as {
      op: string;
      args: { env?: { home?: unknown; homedir?: unknown; mac?: unknown }; now?: unknown };
    };
    assert.equal(placeRes.op, "sessionPlace");
    assert.equal(typeof placeRes.args.env?.home, "string", "sessionPlace still receives placeOf env.home");
    assert.equal(typeof placeRes.args.env?.homedir, "string", "sessionPlace still receives placeOf env.homedir");
    assert.equal(typeof placeRes.args.env?.mac, "boolean", "sessionPlace still receives placeOf env.mac");
    assert.equal(typeof placeRes.args.now, "number", "sessionPlace still receives placeOf now");
    assert.equal(heldCount, 1, "second machineSessions stayed queued while interactive sessionPlace used the reserved slot");

    // Interactive `machineSession` also uses the reserved 2nd slot immediately and receives `roots` + normalized `lang`.
    const singleRes = JSON.parse(await readers.read("machineSession", { id: "m-1", lang: "zh" }, "en")) as {
      op: string;
      args: { roots?: unknown; lang?: unknown };
    };
    assert.equal(singleRes.op, "machineSession");
    assert.ok(singleRes.args.roots !== undefined && typeof singleRes.args.roots === "object", "machineSession still receives machineRoots()");
    assert.equal(singleRes.args.lang, "zh");
    assert.equal(heldCount, 1, "second machineSessions stayed queued while interactive machineSession used the reserved slot");

    // Now occupy BOTH `this.places` slots (1st with held `machineSessions`, 2nd with a held `sessionPlace`).
    const placeHeld = readers.read("sessionPlace", { key: "sess-p2", path: "big.txt", lang: "en", gatePort }, "en");
    asked.push(placeHeld);
    await waitHeld(2);

    // Bulk DB reads on `this.moved`, `this.pages`, and `this.tail` must all complete without waiting on `this.places`.
    for (const [op, opArgs, opts] of [
      ["policyChecks", {}, {}],
      ["turnNotices", {}, {}],
      ["changed", { op: "threads", args: {} }, {}],
      ["timeline", { key: "sess-t1" }, {}],
      ["tailRead", { runtime: "claude", state: {} }, { told: true }],
    ] as const) {
      const res = JSON.parse(await readers.read(op, opArgs, "en", opts)) as { op: string };
      assert.equal(res.op, op, `${op} completed while both places slots were held`);
    }

    // Hold a `this.moved` read, release `this.places`, and verify `machineSessions` received `roots` (`machineRoots()`).
    asked.push(readers.read("policyChecks", { gatePort }, "en"));
    await waitHeld(3);
    const movedSock = sockets[2]!;
    // Release only the 2 held `places` sockets first (ms1 + held sessionPlace), then release ms2 once it connects.
    sockets[0]!.write("go\n");
    sockets[1]!.write("go\n");
    await waitHeld(4);
    sockets[3]!.write("go\n");
    const ms1Res = JSON.parse(await ms1) as { op: string; args: { roots?: unknown } };
    const ms2Res = JSON.parse(await ms2) as { op: string; args: { roots?: unknown } };
    await placeHeld;
    assert.equal(ms1Res.op, "machineSessions");
    assert.ok(ms1Res.args.roots !== undefined && typeof ms1Res.args.roots === "object", "machineSessions still receives machineRoots()");
    assert.ok(ms2Res.args.roots !== undefined && typeof ms2Res.args.roots === "object");

    // `trimIdle()` must reclaim idle `this.places` slots without touching the held `this.moved` slot.
    const lines = readers as any;
    assert.ok(lines.places.slots.length >= 1, "places has idle slots before trimIdle");
    const trimmed = readers.trimIdle();
    assert.ok(trimmed >= 1, "trimIdle reclaimed idle places slots");
    assert.equal(lines.places.slots.length, 0, "places slots removed by trimIdle");
    assert.ok(lines.moved.slots.some((s: { held: unknown }) => s.held !== null), "held moved slot untouched by trimIdle");
    movedSock.write("go\n");
  } finally {
    for (const s of sockets) if (!s.destroyed) s.write("go\n");
    await Promise.allSettled(asked);
    readers.close();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }

  // 2. Reference routing path (`mbReader === null`): `places` isolates from `asked`/`pages`/`tail` and is reclaimed by `trimIdle()`.
  const ref = gated(2);
  const refAsked = [
    ref.readers.read("machineSessions", ref.args(true), "en"),
    ref.readers.read("sessionPlace", { ...ref.args(true), key: "s-ref", path: "a.ts" }, "en"),
  ];
  try {
    await ref.started(2);
    assert.equal(await ref.readers.read("policyChecks", ref.args(false), "en"), "{}");
    assert.equal(await ref.readers.read("timeline", ref.args(false), "en"), "{}");
    assert.equal(await ref.readers.read("tailRead", ref.args(false), "en", { told: true }), "{}");
    const refLines = ref.readers as any;
    assert.equal(refLines.places.slots.length, 2, "reference places holds both slots");
  } finally {
    const settled = await ref.open(refAsked);
    assert.ok(settled.every((s) => s.status === "fulfilled"));
  }

  const refTrim = gated(2);
  try {
    assert.equal(await refTrim.readers.read("sessionPlace", { ...refTrim.args(false), key: "s-trim", path: "b.ts" }, "en"), "{}");
    const refTrimLines = refTrim.readers as any;
    assert.equal(refTrimLines.places.slots.length, 1, "reference sessionPlace spawned a places slot");
    assert.ok(refTrim.readers.trimIdle() >= 1, "reference trimIdle reclaims idle places slot");
    assert.equal(refTrimLines.places.slots.length, 0, "reference places slot removed by trimIdle");
  } finally {
    await refTrim.open([]);
  }
});

test("concurrent identical sessionPlace reads coalesce into one reader call, isolate aborts, ignore checkpointSoon, and do not cache across completions", { timeout: 30_000 }, async () => {
  const { readers, state, args, started, open } = gated(2);
  const abortOne = new AbortController();
  const makeArgs = (hold: boolean, extra: Record<string, unknown> = {}) => ({
    ...args(hold),
    key: "sess-1",
    path: "src/index.ts",
    ...extra,
  });
  const asked: Promise<string>[] = [
    readers.read("sessionPlace", makeArgs(true), "en", { signal: abortOne.signal }),
    readers.read("sessionPlace", makeArgs(true), "en"),
    readers.read("sessionPlace", makeArgs(true, { lang: "en" }), "zh"),
  ];
  let settled: PromiseSettledResult<string>[];
  try {
    await started(1);
    // Aborting one waiter rejects only that waiter and keeps the shared read alive.
    abortOne.abort();
    await assert.rejects(asked[0]!, /read cancelled/);
    // `checkpointSoon()` must NOT clear `inFlightSessionPlace` (files live on disk).
    readers.checkpointSoon();
    asked.push(readers.read("sessionPlace", makeArgs(true), "en"));
    // Different `key`, `path`, or resolved `lang` must NOT coalesce with the in-flight read.
    asked.push(readers.read("sessionPlace", makeArgs(false, { key: "sess-2" }), "en"));
    await started(2);
    assert.equal(await asked[4], "{}");
    asked.push(readers.read("sessionPlace", makeArgs(false, { path: "src/other.ts" }), "en"));
    await started(3);
    assert.equal(await asked[5], "{}");
    asked.push(readers.read("sessionPlace", makeArgs(false), "zh"));
    await started(4);
    assert.equal(await asked[6], "{}");
    assert.equal(Atomics.load(state, 0), 4, "4 identical callers shared 1 call, plus distinct key, path, and lang");
  } finally {
    settled = await open(asked);
  }
  assert.deepEqual(settled.map((s) => s.status), ["rejected", "fulfilled", "fulfilled", "fulfilled", "fulfilled", "fulfilled", "fulfilled"]);

  // After completion, a subsequent identical `sessionPlace` must start a fresh read (no cross-completion cache).
  const fresh = gated(2);
  try {
    assert.equal(await fresh.readers.read("sessionPlace", { ...fresh.args(false), key: "sess-1", path: "src/index.ts" }, "en"), "{}");
    assert.equal(await fresh.readers.read("sessionPlace", { ...fresh.args(false), key: "sess-1", path: "src/index.ts" }, "en"), "{}");
    assert.equal(Atomics.load(fresh.state, 0), 2, "sequential identical sessionPlace reads are not cached");
  } finally {
    await fresh.open([]);
  }
});

test("aborting every waiter of a coalesced sessionPlace read cancels the underlying read", { timeout: 30_000 }, async () => {
  const { readers, state, args, started, open } = gated(2);
  const c1 = new AbortController();
  const c2 = new AbortController();
  const asked = [
    readers.read("sessionPlace", { ...args(true), key: "sess-cancel", path: "a.ts" }, "en", { signal: c1.signal }),
    readers.read("sessionPlace", { ...args(true), key: "sess-cancel", path: "a.ts" }, "en", { signal: c2.signal }),
  ];
  let settled: PromiseSettledResult<string>[];
  try {
    await started(1);
    c1.abort();
    c2.abort();
    await assert.rejects(asked[0]!, /read cancelled/);
    await assert.rejects(asked[1]!, /read cancelled/);
    asked.push(readers.read("sessionPlace", { ...args(false), key: "sess-cancel", path: "a.ts" }, "en"));
    await started(2);
    assert.equal(await asked[2], "{}");
  } finally {
    settled = await open(asked);
  }
  assert.deepEqual(settled.map((s) => s.status), ["rejected", "rejected", "fulfilled"]);
  assert.equal(Atomics.load(state, 0), 2, "both waiters shared 1 call which cancelled when all aborted, plus fresh call");
});

test("slow changed read warning includes inner list field while non-changed reads omit it", { timeout: 30_000 }, async () => {
  const { wall } = await import("../src/ops/fibers.ts");
  const { hearLines } = await import("../src/ops/log.ts");
  const [now, after] = [wall.now, wall.after];
  let clock = 1_000;
  const slowLogs: Record<string, unknown>[] = [];
  wall.now = () => clock;
  wall.after = () => () => {};
  hearLines((line) => {
    if (line.level === "WARN" && line.at === "readers" && line.message === "a read went slowly") {
      slowLogs.push(line.fields);
    }
  });
  const { readers, state, args, started, open } = gated(2);
  try {
    const slowChanged = readers.read("changed", { ...args(true), op: "threads", args: {} }, "en");
    await started(1);
    clock += 2_500;
    Atomics.store(state, 2, 1);
    Atomics.notify(state, 2);
    assert.equal(await slowChanged, "{}");

    // Reset gate for a non-changed slow read.
    Atomics.store(state, 2, 0);
    const slowThread = readers.read("thread", args(true), "en");
    await started(2);
    clock += 2_500;
    Atomics.store(state, 2, 1);
    Atomics.notify(state, 2);
    assert.equal(await slowThread, "{}");

    assert.equal(slowLogs.length, 2);
    assert.equal(slowLogs[0]!.op, "changed");
    assert.equal(slowLogs[0]!.list, "threads");
    assert.equal(slowLogs[1]!.op, "thread");
    assert.equal(slowLogs[1]!.list, undefined);
  } finally {
    hearLines(null);
    [wall.now, wall.after] = [now, after];
    await open([]);
  }
});

test("sharedOf, turnNotices, saidNotices, recentChatList, and searchChatList run beside a held usageWorkload bulk read", { timeout: 30_000 }, async () => {
  const { readers, state, args, started, open } = gated(2);
  // Two bulk usageWorkload reads: one holds the bulk slot, the second waits, leaving the reserved slot for interactive reads.
  const asked = [readers.read("usageWorkload", args(true), "en"), readers.read("usageWorkload", args(true), "en")];
  try {
    await started(1);
    for (const [op, opArgs] of [
      ["sharedOf", args(false)],
      ["turnNotices", args(false)],
      ["saidNotices", args(false)],
      ["recentChatList", { ...args(false), ws: null, home: null }],
      ["searchChatList", args(false)],
    ] as const) {
      assert.equal(await readers.read(op, opArgs, "en"), "{}", `${op} must not queue behind usageWorkload`);
    }
    assert.equal(Atomics.load(state, 0), 6, "all five interactive ops ran while the second usageWorkload stayed queued");
  } finally {
    const settled = await open(asked);
    assert.ok(settled.every((s) => s.status === "fulfilled"));
  }
  assert.equal(Atomics.load(state, 0), 7);
});

test("memory runs on the places line, leaves a places slot for interactive sessionPlace, and never starves moved DB reads", { timeout: 30_000 }, async () => {
  // 1. Reference routing path (`mbReader === null`): `memory` uses `places`, leaves room for `sessionPlace`, and keeps `asked` free.
  const ref = gated(2);
  const refAsked = [ref.readers.read("memory", ref.args(true), "en"), ref.readers.read("memory", ref.args(true), "en")];
  try {
    await ref.started(1);
    assert.equal(await ref.readers.read("sessionPlace", { ...ref.args(false), key: "s-mem", path: "a.ts" }, "en"), "{}");
    assert.equal(await ref.readers.read("usageWorkload", ref.args(false), "en"), "{}");
    assert.equal(await ref.readers.read("sharedOf", ref.args(false), "en"), "{}");
    assert.equal(Atomics.load(ref.state, 0), 4, "second memory stayed queued on places while interactive sessionPlace and DB reads completed");
    const lines = ref.readers as any;
    assert.equal(lines.places.slots.length, 2, "memory spawned places slots, not moved/asked slots");
  } finally {
    const settled = await ref.open(refAsked);
    assert.ok(settled.every((s) => s.status === "fulfilled"));
  }

  // 2. Native `--data` routing path (`mbReader !== null`): two held `memory` reads on `places` leave `moved` (`sharedOf`, `usageWorkload`) completely free.
  const dir = mkdtempSync(join(tmpdir(), "reader-memory-lane-"));
  const fake = join(dir, "fake-memory-reader");
  writeFileSync(
    fake,
    `#!/usr/bin/env node
const net = require("node:net");
const rl = require("node:readline").createInterface({ input: process.stdin });
process.stdout.write(JSON.stringify({ ready: { engine: "pion" } }) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  const done = () => process.stdout.write(JSON.stringify({ id: req.id, text: JSON.stringify({ op: req.op }) }) + "\\n");
  if (req.args && req.args.gatePort) {
    const s = net.connect(req.args.gatePort, "127.0.0.1");
    s.on("data", () => { s.end(); done(); });
  } else {
    done();
  }
});
`,
    "utf8",
  );
  chmodSync(fake, 0o755);
  const sockets: Socket[] = [];
  let heldCount = 0;
  let releasing = false;
  let notifyHeld: (() => void) | null = null;
  const server = createServer((s) => {
    sockets.push(s);
    heldCount++;
    notifyHeld?.();
    notifyHeld = null;
    if (releasing) s.write("go\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const gatePort = (server.address() as { port: number }).port;
  const waitHeld = async (n: number) => {
    while (heldCount < n) await new Promise<void>((resolve) => { notifyHeld = resolve; });
  };
  const readers = new Readers(dir, 2);
  readers.mbReader = fake;
  const asked: Promise<string>[] = [];
  try {
    // Hold 1st `memory` on `places`, queue 2nd `memory` (bulk), verify interactive `sessionPlace` still uses reserved `places` slot.
    asked.push(readers.read("memory", { gatePort }, "en"));
    asked.push(readers.read("memory", { gatePort }, "en"));
    await waitHeld(1);
    const spRes = JSON.parse(await readers.read("sessionPlace", { key: "s-1", path: "a.ts" }, "en")) as { op: string };
    assert.equal(spRes.op, "sessionPlace");
    assert.equal(heldCount, 1, "second memory waited on places while interactive sessionPlace ran");

    // Hold a `usageWorkload` on `moved` (bulk) AND verify `sharedOf` + `turnNotices` + `saidNotices` + `recentChatList` + `searchChatList` all run immediately on `moved`'s reserved slot.
    asked.push(readers.read("usageWorkload", { gatePort }, "en"));
    asked.push(readers.read("usageWorkload", { gatePort }, "en"));
    await waitHeld(2);
    for (const [op, opArgs, opts] of [
      ["sharedOf", {}, { told: true }],
      ["turnNotices", {}, {}],
      ["saidNotices", {}, {}],
      ["recentChatList", { ws: null, home: null }, {}],
      ["searchChatList", {}, {}],
    ] as const) {
      const res = JSON.parse(await readers.read(op, opArgs, "en", opts)) as { op: string };
      assert.equal(res.op, op, `${op} ran on moved's reserved interactive slot while usageWorkload and memory were held`);
    }
    assert.equal(heldCount, 2, "second memory and second usageWorkload both stayed queued");
  } finally {
    releasing = true;
    for (const s of sockets) if (!s.destroyed) s.write("go\n");
    await Promise.allSettled(asked);
    readers.close();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const privateText = "fixture-private-text";
const success = { body: Buffer.from(privateText) };
const ready = { openedMs: 0, loadedMs: 0, slowUs: 200000 };
const times = { readerUs: 2300000, readerCpuUs: 410000, attachUs: 310000 };
const timingKeys = ["readerUs", "readerCpuUs", "attachUs", "readerUnderUs"];

// One pool slot, with its two clocks and its worker replies under test control.
function timedReader(t: TestContext) {
  let now = 0;
  const asks: Ask[] = [];
  const logs: { message: string; fields: Record<string, unknown> }[] = [];
  class Endpoint extends EventEmitter {
    postMessage(ask: Ask) { asks.push(ask); now += 3; }
    async terminate() { return 0; }
    async getHeapStatistics() { return { used_heap_size: 0 }; }
  }
  const worker = new Endpoint();
  const dir = mkdtempSync(join(tmpdir(), "reader-timing-"));
  const readers = new Readers(dir, 1, () => worker);
  t.after(() => { readers.close(); rmSync(dir, { recursive: true, force: true }); });
  t.mock.method(wall, "now", () => now);
  t.mock.method(wall, "mono", () => now);
  t.mock.method(wall, "after", () => () => {});
  t.mock.method(log, "warn", (_area: string, message: string, fields: Record<string, unknown>) => logs.push({ message, fields }));
  const slow = () => logs.filter(row => row.message === "a read went slowly").map(row => row.fields);
  return { asks, worker, logs, readers, slow, at: (ms: number) => { now = ms; } };
}

for (const childSlow of [true, false]) test("one slot: first callback late and next read queued, measured child slow=" + childSlow, async t => {
  const f = timedReader(t);
  const first = f.readers.read("policyChecks", { hint: privateText }, "en");
  const second = f.readers.read("threadList", {}, "en");
  assert.deepEqual(f.asks.map(a => a.op), ["policyChecks"]);
  f.at(1200);
  f.worker.emit("message", { ready: { ...ready, extra: privateText } });
  // The same dispatch and delivery on both paths. Only the child's duration changes.
  f.at(3000);
  f.worker.emit("message", { id: f.asks[0].id, ...success, ...(childSlow ? times : {}) });
  assert.deepEqual(f.asks.map(a => a.op), ["policyChecks", "threadList"]);
  f.at(3004);
  f.worker.emit("message", { id: f.asks[1].id, ...success });
  assert.deepEqual(await Promise.all([first, second]), [privateText, privateText]);
  assert.deepEqual(f.slow().map(r => [r.op, r.waitedMs, r.ms]), [["policyChecks", 0, 3000], ["threadList", 2997, 4]]);
  assert.equal(f.logs.length, 3);
  const [firstWarning, secondWarning] = f.slow();
  assert.deepEqual([firstWarning.giveToPostMs, firstWarning.giveToReadyMs, firstWarning.giveToAnswerMs], [3, 1200, 3000]);
  assert.deepEqual([secondWarning.giveToPostMs, secondWarning.giveToReadyMs, secondWarning.giveToAnswerMs, secondWarning.readerUnderUs], [3, undefined, 4, 200000]);
  const child = Object.fromEntries(Object.entries(firstWarning).filter(([key]) => timingKeys.includes(key)));
  assert.deepEqual(child, childSlow ? times : { readerUnderUs: 200000 });
  assert.ok(!JSON.stringify(f.logs).includes(privateText));
});

test("ready capability, legacy answers, malformed timing and both errors", async t => {
  const cases = [
    ["no handshake", undefined, success, {}],
    ["old reader", { openedMs: 0, loadedMs: 0 }, success, {}],
    ["invalid startup time", { ...ready, loadedMs: -1 }, success, {}],
    ["invalid threshold", { ...ready, slowUs: "200000" }, success, {}],
    ["old text reply", ready, { text: privateText }, {}],
    ["unknown field", ready, { ...success, extra: privateText }, {}],
    ["invalid elapsed time", ready, { ...success, readerUs: privateText }, {}],
    ["CPU without elapsed time", ready, { ...success, readerCpuUs: 1 }, {}],
    ["attach longer than elapsed time", ready, { ...success, ...times, attachUs: 3100000 }, {}],
    ["elapsed time outside clock tolerance", ready, { ...success, readerUs: 3001001 }, {}],
    ["elapsed time at clock tolerance", ready, { ...success, readerUs: 3001000 }, { readerUs: 3001000 }],
    ["CPU at clock tolerance", ready, { ...success, readerUs: 200000, readerCpuUs: 201000 }, { readerUs: 200000, readerCpuUs: 201000 }],
    ["invalid etag", ready, { ...success, etag: 4 }, {}],
    ["CPU outside tolerance", ready, { ...success, readerUs: 300000, readerCpuUs: 900000 }, { readerUs: 300000 }],
    ["uncoded failure", ready, { status: 500, error: privateText, ...times }, times],
    ["coded failure", ready, { status: 404, error: privateText, errorCode: { key: "station.refused.chat.gone" } }, { readerUnderUs: 200000 }],
    ["invalid error code", ready, { status: 404, error: privateText, errorCode: privateText }, {}],
    ["SQL without elapsed time", ready, { ...success, sql: "synthetic fingerprint" }, {}],
  ] as const;
  for (const [name, cap, answer, expected] of cases) await t.test(name, async sub => {
    const f = timedReader(sub);
    const result = f.readers.read("policyChecks", {}, "en").then(() => "ok", () => "error");
    if (cap !== undefined) f.worker.emit("message", { ready: cap });
    f.at(3000);
    f.worker.emit("message", { id: f.asks[0].id, ...answer });
    assert.equal(await result, "status" in answer ? "error" : "ok");
    assert.equal(f.slow().length, 1);
    const child = Object.fromEntries(Object.entries(f.slow()[0]).filter(([key]) => timingKeys.includes(key)));
    assert.deepEqual(child, expected);
    assert.ok(!JSON.stringify(f.logs).includes(privateText));
  });
});

test("synchronous reply precedes post return", async t => {
  const f = timedReader(t);
  t.mock.method(f.worker, "postMessage", (ask: Ask) => {
    f.worker.emit("message", { ready });
    f.at(3000);
    f.worker.emit("message", { id: ask.id, ...success });
  });
  assert.equal(await f.readers.read("policyChecks", {}, "en"), privateText);
  assert.equal(f.slow().length, 1);
  assert.equal(f.slow()[0].giveToAnswerMs, 3000);
  assert.ok(!("giveToPostMs" in f.slow()[0]));
});

test("retired reader ignores late answer", async t => {
  const f = timedReader(t);
  const stop = new AbortController();
  const rejected = assert.rejects(f.readers.read("policyChecks", {}, "en", { signal: stop.signal }), /cancel/i);
  f.worker.emit("message", { ready });
  f.at(3000);
  stop.abort();
  f.worker.emit("message", { id: f.asks[0].id, ...success, ...times });
  f.worker.emit("exit", 0);
  await rejected;
  assert.deepEqual(f.slow(), []);
});

test("an unsolicited id receives no timing", t => {
  const f = timedReader(t);
  void f.readers.read("policyChecks", {}, "en").catch(() => {});
  f.worker.emit("message", { ready });
  f.at(3000);
  f.worker.emit("message", { id: f.asks[0].id + 1, ...success });
  assert.deepEqual(f.slow(), []);
});

test("background queue time alone leaves the slow warning count unchanged", async t => {
  const f = timedReader(t);
  const a = f.readers.read("policyChecks", {}, "en");
  const b = f.readers.read("threadList", {}, "en", { background: true });
  f.worker.emit("message", { ready });
  f.at(3000);
  f.worker.emit("message", { id: f.asks[0].id, ...success });
  f.at(3004);
  f.worker.emit("message", { id: f.asks[1].id, ...success });
  await Promise.all([a, b]);
  assert.deepEqual(f.slow().map(r => r.op), ["policyChecks"]);
});

for (const [name, initial] of [
  ["legacy then advertised", { ready: { loadedMs: 0, openedMs: 0 } }],
  ["mixed envelope", { ready, id: 99 }],
  ["malformed then advertised", { ready: null }],
  ["two advertisements", { ready }],
] as const) test("duplicate handshake keeps duration unknown: " + name, async t => {
  const f = timedReader(t);
  const pending = f.readers.read("policyChecks", {}, "en");
  f.worker.emit("message", initial);
  f.worker.emit("message", { ready });
  f.at(3000);
  f.worker.emit("message", { id: f.asks[0].id, ...success });
  await pending;
  assert.equal(f.slow().length, 1);
  assert.ok(!("readerUnderUs" in f.slow()[0]));
});

test("Said passes a zero byte frame immediately with an empty Buffer", async t => {
  const f = timedReader(t);
  const pending = f.readers.readBytes("policyChecks", {}, "en");
  const said = new Said(frame => {
    assert.ok(frame && typeof frame === "object");
    if ("body" in frame) {
      assert.ok(Buffer.isBuffer(frame.body));
      assert.equal(frame.body.length, 0);
      assert.ok(!("bytes" in frame));
    }
    f.worker.emit("message", frame);
  });
  said.push(Buffer.from(JSON.stringify({ ready }) + "\n"));
  f.at(3000);
  said.push(Buffer.from(JSON.stringify({ id: f.asks[0].id, bytes: 0 }) + "\n"));
  assert.equal((await pending).length, 0);
  assert.equal(f.slow()[0].readerUnderUs, 200000);
});
