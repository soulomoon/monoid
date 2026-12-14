import assert from "node:assert/strict";
import { test } from "node:test";
import { apply, subscribe, v } from "./helpers.ts";
import { base, started, threadView } from "./station-fixture.ts";

const station = "ws/st";
const message = (n: number, text = "line") => ({ n, thread: 7, kind: "message", text, ts: String(n), at: n, authorKind: "agent", author: "other", attachments: [] });

test("chat entries append keeps old letters apart from the public letters source", async () => {
  const entries = Array.from({ length: 300 }, (_, i) => message(i + 1));
  entries[0] = message(1, "From [A](httpx):\n\nletter");
  const { core, host } = await started({
    ...base(),
    "GET /threads": [threadView(7, 300)],
    "GET /threads/7/entries?limit=50": { first: 1, last: 300, entries },
  });
  try {
    const ui = core.connect();
    const values = new Map();
    subscribe(core, ui, 1, { topic: "chatLetters", station, thread: 7 });
    await host.time.pass(500, 10);
    apply(host, values);
    assert.equal(v(values, 1).chats[0].title, "A");
    const data = core.inner.data;
    const range = data.logRange.bind(data);
    const reads: number[] = [];
    data.logRange = (...args) => {
      const held = range(...args);
      if (args[0] === "entry" && args[3] === 1 && args[4] > 300) reads.push(held.size);
      return held;
    };
    data.putItems("entry", station, "7", [[301, { ...message(301), letter: { title: "B", way: "out" } }]]);
    await host.time.pass(100, 5);
    apply(host, values);
    assert.deepEqual(v(values, 1).chats.map((c: { title: string }) => c.title), ["B", "A"]);
    core.inner.stationTopics.compute({ topic: "letters", station, thread: 7, things: true, legacy: true });
    assert.deepEqual(reads, []);
    subscribe(core, ui, 2, { topic: "letters", station, thread: 7 });
    await host.time.pass(100, 5);
    apply(host, values);
    assert.equal(v(values, 2).entries.length, 301);
  } finally {
    core.close();
  }
});

test("chat entries append checks authorization and rebuilds on edits, direct writes and backfill", async () => {
  const { core, host } = await started({
    ...base(),
    "GET /threads": [threadView(7, 2)],
    "GET /threads/7/entries?limit=50": { first: 1, last: 2, entries: [message(1), message(2)] },
  });
  try {
    const ui = core.connect();
    const values = new Map();
    const topic = { topic: "chatLetters", station, thread: 7 };
    subscribe(core, ui, 1, topic);
    await host.time.pass(500, 10);
    apply(host, values);
    const { data, store } = core.inner;
    const put = async (n: number, e: unknown) => {
      data.putItems("entry", station, "7", [[n, e]]);
      await host.time.pass(100, 5);
      apply(host, values);
    };
    const page = () => v(values, 1);
    assert.deepEqual(page().chats, []);
    await put(3, { n: 3, thread: 7, kind: "edit", target: 1, text: "From [A](httpx):\n\nletter" });
    assert.equal(page().chats[0].title, "A");
    await put(4, { n: 4, thread: 7, kind: "edit", target: 1, text: "line" });
    assert.deepEqual(page().chats, []);
    await put(6, message(6));
    assert.equal(page().whole, false);
    await put(5, message(5, "From [B](httpy):\n\nletter"));
    assert.equal(page().whole, true);
    assert.equal(page().chats[0].title, "B");
    const db = data.of(station)!;
    db.sql.run("UPDATE entry SET json = ? WHERE station = ? AND thread = 7 AND n = 5", [JSON.stringify(message(5)), station]);
    await put(7, message(7, "From [C](httpz):\n\nprivate"));
    assert.deepEqual(page().chats.map((c: { title: string }) => c.title), ["C"]);
    let allowed = false;
    store.setAuthorize((t) => t.station !== station || allowed);
    store.authGen.bumpWorkspace("ws");
    subscribe(core, ui, 2, topic);
    await host.time.pass(100, 5);
    assert.equal(store.value(topic), undefined);
    assert.doesNotMatch(JSON.stringify(host.takeEmitted()), /private/);
    allowed = true;
    store.changed(topic);
    await host.time.pass(100, 5);
    apply(host, values);
    assert.equal(v(values, 2).chats[0].title, "C");
  } finally {
    core.close();
  }
});

test("chat entries append: a leading summary never advances letters or people", async () => {
  const { core } = await started();
  try {
    const { data, stationTopics, views } = core.inner;
    const person = (n: number) => ({ ...message(n), authorKind: "person" });
    data.putThread(station, threadView(7, 4));
    data.putItems("entry", station, "7", [[1, person(1)], [2, message(2)], [3, message(3)]]);
    const ranges: number[][] = [];
    const index: number[][] = [];
    const range = data.logRange.bind(data);
    data.logRange = (...args) => {
      if (args[0] === "entry") ranges.push([args[3], args[4]]);
      return range(...args);
    };
    const people = data.peopleOutline.bind(data);
    data.peopleOutline = (...args) => {
      const rows = people(...args);
      index.push(rows.map((m) => m.seq));
      return rows;
    };
    const letters = () => (stationTopics.compute({ topic: "letters", station, thread: 7, legacy: true }) as { ok: { entries: unknown[]; whole: boolean } }).ok;
    views.start({ topic: "chatOutline", station, thread: 7 });
    const outline = () => (views.compute({ topic: "chatOutline", station, thread: 7 }) as { ok: { of: number; count: number; whole: boolean } }).ok;
    assert.equal(letters().whole, false);
    assert.equal(outline().of, 4);
    assert.equal(outline().count, 1);
    data.putItems("entry", station, "7", [[4, person(4)]]);
    assert.equal(outline().whole, true);
    assert.equal(letters().whole, true);
    data.putThread(station, threadView(7, 7));
    assert.equal(letters().whole, false);
    assert.equal(outline().of, 7);
    data.putItems("entry", station, "7", [[5, person(5)], [6, message(6, "From [A](httpx):\n\nletter")]]);
    assert.equal(letters().entries.length, 1);
    assert.equal(letters().whole, false);
    data.putItems("entry", station, "7", [[7, person(7)]]);
    assert.equal(outline().count, 4);
    assert.equal(letters().whole, true);
    assert.deepEqual({ ranges, index }, { ranges: [[1, 3], [4, 4], [5, 6], [7, 7]], index: [[1], [4], [5, 7]] });
    data.putItems("entry", station, "7", [[9, person(9)]]);
    assert.equal(letters().whole, false);
    assert.equal(outline().count, 5);
    data.putItems("entry", station, "7", [[8, { kind: "edit", n: 8, thread: 7, target: 2, text: "From [B](httpb):\n\nedit" }]]);
    assert.equal(letters().whole, true);
    assert.equal(letters().entries.length, 3);
    assert.equal(outline().count, 5);
    data.putItems("entry", station, "7", [[5, message(5)]]);
    assert.equal(outline().count, 4);
  } finally {
    core.close();
  }
});

test("chat entries append ignores a zero edit target but rechecks a possible older letter", async () => {
  const { core } = await started();
  try {
    const { data, stationTopics } = core.inner;
    const letters = () => (stationTopics.compute({ topic: "letters", station, thread: 7, legacy: true }) as { ok: { entries: unknown[] } }).ok.entries;
    data.putItems("entry", station, "7", [[1, message(1)], [2, message(2)], [3, message(3, "From [A](httpx):\n\nletter")]]);
    const before = letters();
    assert.equal(before.length, 1);
    const ranges: number[][] = [];
    const range = data.logRange.bind(data);
    data.logRange = (...args) => {
      if (args[0] === "entry") ranges.push([args[3], args[4]]);
      return range(...args);
    };
    const edit = (n: number, target: number) => ({ n, thread: 7, kind: "edit", target, text: "From [B](httpb):\n\nedit" });
    data.putItems("entry", station, "7", [[4, edit(4, 0)]]);
    assert.deepEqual(letters(), before);
    assert.deepEqual(ranges, [[4, 4]]);
    data.putItems("entry", station, "7", [[5, edit(5, 2)]]);
    assert.deepEqual(letters(), [message(2), before[0], edit(5, 2)]);
    assert.deepEqual(ranges, [[4, 4], [5, 5], [1, 5]]);
  } finally {
    core.close();
  }
});
