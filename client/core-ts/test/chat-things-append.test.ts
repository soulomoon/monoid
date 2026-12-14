import assert from "node:assert/strict";
import { test } from "node:test";
import { dbName } from "../src/data.ts";
import { Things } from "../src/things.ts";
import { EVICT_AFTER_MS } from "../src/store.ts";
import { work } from "../src/work.ts";
import { SqlError } from "../src/host.ts";
import { run } from "./run.ts";
import { mdKey, olderMdKeys, refreshMarkdown } from "../src/markdown.ts";
import { subscribe, apply, v } from "./helpers.ts";
import { base, started, threadView } from "./station-fixture.ts";

const S = "ws/st";
const message = (n: number, image: boolean) => ({
  n, thread: 7, kind: "message", text: "line", ts: String(n), at: n,
  authorKind: "agent", author: "k1", attachments: image ? [{ name: "shot.png", path: "/shot.png", size: 10 }] : [],
});

test("chat things append reads only the new candidates and preserves older results", async () => {
  const { core, host } = await started();
  try {
    const sql = host.sqls.get(dbName("s1"))!;
    const db = core.inner.data.of(S)!;
    db.putLog("entry", S, "7", Array.from({ length: 50 }, (_, i) => [i + 1, message(i + 1, true)]));
    const before = db.logThings(S, 7, 50);
    const all = sql.all.bind(sql);
    const rows: number[] = [];
    sql.all = (q, params) => {
      const found = all(q, params);
      if (q.includes("json_array_length")) rows.push(found.length);
      return found;
    };
    db.putLog("entry", S, "7", [[51, message(51, false)]]);
    assert.equal(db.logThings(S, 7, 51).size, 50);
    db.putLog("entry", S, "7", [[52, message(52, true)]]);
    assert.equal(db.logThings(S, 7, 52).size, 51);
    assert.equal(before.size, 50);
    assert.deepEqual(rows, [0, 1]);
  } finally {
    core.close();
  }
});

test("chat things append parses no previous message after text or a picture", async () => {
  const entries = Array.from({ length: 50 }, (_, i) => message(i + 1, true));
  const { core, host } = await started({
    ...base(),
    "GET /threads": [threadView(7, 50)],
    "GET /threads/7/entries?limit=50": { first: 1, last: 50, entries },
  });
  try {
    const ui = core.connect();
    const values = new Map();
    subscribe(core, ui, 1, { topic: "chatThings", station: S, thread: 7 });
    await host.time.pass(500, 10);
    apply(host, values);
    const before = v(values, 1);
    // Keep the frame itself untouched by the test client, which applies deltas in place.
    values.set(1, structuredClone(before));
    assert.equal(before.media.length, 50);
    const visits = [];
    for (const n of [51, 52]) {
      work.thingsVisited = 0;
      core.inner.data.putItems("entry", S, "7", [[n, message(n, n === 52)]]);
      await host.time.pass(100, 5);
      apply(host, values);
      visits.push(work.thingsVisited);
    }
    assert.equal(v(values, 1).media[0].seq, 52);
    assert.equal(before.media[0].seq, 50);
    assert.deepEqual(visits, [0, 1]);
  } finally {
    core.close();
  }
});

test("chat things append replaces links from an older Markdown reading", async () => {
  const text = "[new](https://example.com/refreshed)";
  const { core, host } = await started({
    ...base(),
    // Keep the stale tree outside the last page. MdAhead always refreshes
    // the latest 50 messages on a log change, even without a subscription.
    "GET /threads": [threadView(7, 100)],
    "GET /threads/7/entries?limit=50": { first: 1, last: 100, entries: [
      { ...message(1, true), text }, ...Array.from({ length: 99 }, (_, i) => message(i + 2, false)),
    ] },
  });
  try {
    const data = core.inner.data;
    const old = olderMdKeys(mdKey(text))[0]!;
    data.mdStore(S, "t:7")!.put(old, JSON.stringify([["p", [["a", ["old"], { href: "https://example.com/stale" }]]]]));
    data.flushMd();
    const requested = new Set<string>();
    data.onOldMd = (_station, _of, source) => { requested.add(source); };
    const values = new Map();
    const ui = core.connect();
    subscribe(core, ui, 1, { topic: "chatThings", station: S, thread: 7 });
    await host.time.pass(500, 10);
    apply(host, values);
    const oldPage = v(values, 1);
    values.set(1, structuredClone(oldPage));
    assert.equal(oldPage.links[0].url, "https://example.com/stale");
    assert.equal(oldPage.media[0].words, "old");
    assert.ok(requested.has(text));
    work.thingsVisited = 0;
    subscribe(core, ui, 2, { topic: "chatThings", station: S, thread: 7, q: "old" });
    await host.time.pass(100, 5);
    apply(host, values);
    assert.equal(v(values, 2).media[0].words, "old");
    assert.equal(work.thingsVisited, 0);
    data.putItems("entry", S, "7", [[101, message(101, false)]]);
    await host.time.pass(100, 5);
    apply(host, values);
    assert.equal(work.thingsVisited, 0);
    refreshMarkdown(text, data.mdStore(S, "t:7")!, old);
    data.mdChanged(S, "t:7");
    await host.time.pass(100, 5);
    apply(host, values);
    assert.equal(v(values, 1).links[0].url, "https://example.com/refreshed");
    assert.equal(v(values, 1).media[0].words, "new");
    assert.equal(work.thingsVisited, 1);
    assert.equal(oldPage.media[0].words, "old");
  } finally {
    core.close();
  }
});

test("chat things append discards uncommitted, aliased, overwritten and truncated rows", async () => {
  const { core } = await started();
  try {
    const row = (n: number, image: boolean) => ({ ...message(n, image), thread: 70 });
    const db = core.inner.data.of(S)!;
    db.putLog("entry", S, "70", [[1, row(1, true)]]);
    await run(db.committed);
    assert.deepEqual(db.logSpan("entry", S, "70"), { min: 1, max: 1, count: 1 });
    const before = db.thingsSnapshot(S, 70, 1);
    const exec = db.sql.exec.bind(db.sql);
    let fail = true;
    db.sql.exec = (q) => {
      if (fail && q === "COMMIT") {
        fail = false;
        throw new SqlError("database or disk is full", "full");
      }
      exec(q);
    };
    try {
      db.putLog("entry", S, "70", [[2, row(2, true)]]);
      const speculative = db.thingsSnapshot(S, 70, 2);
      assert.equal(speculative.after(before)?.length, 1);
      assert.equal(before.after()?.length, 1);
      await run(db.committed);
      assert.equal(fail, false);
      assert.equal(db.thingsSnapshot(S, 70, 2).size, 1);
    } finally {
      db.sql.exec = exec;
    }
    const restored = db.thingsSnapshot(S, 70, 1);
    db.putLog("entry", S, "70", [[1, row(1, false)], [1, row(1, true)]]);
    const replaced = db.thingsSnapshot(S, 70, 1);
    assert.equal(replaced.size, 1);
    assert.equal(replaced.after(restored), null);
    assert.equal(db.sql.all("SELECT json FROM entry WHERE station = ? AND thread = 70 AND n = 1", [S])[0]![0], JSON.stringify(row(1, true)));
    const rev = db.logPutSince("entry", S, "70", 0).rev;
    db.sql.run("UPDATE entry SET json = ? WHERE station = ? AND thread = 70 AND n = 1", [JSON.stringify(row(1, false)), S]);
    assert.equal(db.logPutSince("entry", S, "70", rev).put, null);
    assert.equal(db.logThings(S, 70, 1).size, 0);
    db.putLog("entry", S, "70", [[1, row(1, true)]]);
    assert.equal(db.logThings(S, 70, 1).size, 1);
    db.putLog("entry", S, "070", [[1, row(1, false)]]);
    assert.equal(db.logThings(S, 70, 1).size, 0);
    db.putLog("entry", S, "70", [[2, row(2, true)], [2, row(2, false)]]);
    assert.equal(db.logThings(S, 70, 2).size, 0);
    db.putLog("entry", S, "70", [[2, row(2, true)]]);
    assert.deepEqual([...db.logThings(S, 70, 2).keys()], [2]);
    db.putLog("entry", S, "70", [], 1);
    assert.equal(db.logThings(S, 70, 2).size, 0);
    assert.equal(before.items().size, 1);
  } finally {
    core.close();
  }
});

test("image order is shared and delivery and upload mappings are overlaid only while remembered", async () => {
  const entries = [message(1, true), message(2, true), message(3, true)];
  const { core, host } = await started({
    ...base(),
    "GET /threads": [threadView(7, 3)],
    "GET /threads/7/entries?limit=50": { first: 1, last: 3, entries },
  });
  try {
    const ui = core.connect();
    const values = new Map();
    const local = core.inner.views.local;
    const read = async (id: number, at?: string) => {
      subscribe(core, ui, id, { topic: "imageNear", station: S, thread: 7, path: "/shot.png", ...(at ? { at } : {}) });
      await host.time.pass(100, 5);
      apply(host, values);
      return v(values, id);
    };
    await host.time.pass(500, 10);
    work.imageVisits = work.thingsVisited = 0;
    assert.equal((await read(1)).index, 0);
    assert.equal(work.imageVisits, 3);
    work.imageVisits = 0;
    local.remember(S, 7, 2, "sent");
    local.uploadedHere(S, "/shot.png", "local");
    const sent = await read(2, "o:sent/f");
    values.set(2, structuredClone(sent));
    assert.equal(sent.index, 1);
    assert.equal(sent.before.upload, "local");
    assert.equal(sent.afterAt, "m:3/f");
    assert.deepEqual(await read(3, "m:2/f"), { count: 3 });
    for (let i = 0; i < 512; i++) local.remember(S, 8, i + 1, "later-" + i);
    for (let i = 0; i < 64; i++) local.uploadedHere(S, "/next" + i + ".png", "next");
    core.inner.data.putItems("entry", S, "7", [[4, message(4, false)]]);
    await host.time.pass(100, 5);
    apply(host, values);
    const restored = await read(4, "m:2/f");
    assert.equal(restored.index, 1);
    assert.equal(restored.after.upload, undefined);
    assert.equal(sent.before.upload, "local");
    assert.equal(work.imageVisits, 0);
    assert.equal(work.thingsVisited, 0);
  } finally {
    core.close();
  }
});

test("a retained image is gated on every read after a workspace authorization change", async () => {
  const { core, host } = await started({
    ...base(),
    "GET /threads": [threadView(7, 2)],
    "GET /threads/7/entries?limit=50": { first: 1, last: 2, entries: [message(1, true), message(2, true)] },
  });
  try {
    const ui = core.connect();
    const store = core.inner.store;
    const topic = { topic: "imageNear", station: S, thread: 7, path: "/shot.png" };
    const values = new Map();
    subscribe(core, ui, 1, topic);
    await host.time.pass(500, 10);
    apply(host, values);
    assert.equal(v(values, 1).count, 2);
    let allowed = false;
    store.setAuthorize((t) => t.station !== S || allowed);
    store.authGen.bumpWorkspace("ws");
    subscribe(core, ui, 2, topic);
    await host.time.pass(100, 5);
    assert.equal(store.value(topic), undefined);
    assert.doesNotMatch(JSON.stringify(host.takeEmitted()), /shot\.png/);
    allowed = true;
    store.changed(topic);
    await host.time.pass(100, 5);
    apply(host, values);
    assert.equal(v(values, 2).count, 2);
  } finally {
    core.close();
  }
});

for (const evicted of [false, true]) test(`chat things append refreshes a shared reading ${evicted ? "after eviction" : "during grace"}`, async (t) => {
  const text = `[ready](https://example.com/shared/${evicted ? "gone" : "idle"})`;
  const page = (thread: number) => ({ first: 1, last: 100, entries: [
    { ...message(1, true), thread, text }, ...Array.from({ length: 99 }, (_, i) => ({ ...message(i + 2, false), thread })),
  ] });
  const { core, host } = await started({
    ...base(), "GET /threads": [threadView(7, 100), threadView(8, 100)],
    "GET /threads/7/entries?limit=50": page(7), "GET /threads/8/entries?limit=50": page(8),
  });
  try {
    const data = core.inner.data;
    const old = olderMdKeys(mdKey(text))[0]!;
    data.mdStore(S, "t:7")!.put(old, JSON.stringify([["p", [["a", ["waiting"], { href: "https://example.com/waiting" }]]]]));
    data.flushMd();
    const owners = new Set<string>();
    const queue = data.onOldMd!;
    data.onOldMd = (_st, of, source) => { if (source === text) owners.add(of); };
    const values = new Map();
    const ui = core.connect();
    const open = (id: number, thread: number) => subscribe(core, ui, id, { topic: "chatThings", station: S, thread });
    open(1, 7);
    open(2, 8);
    await host.time.pass(500, 10);
    apply(host, values);
    for (const id of [1, 2]) assert.equal(v(values, id).media[0].words, "waiting");
    assert.deepEqual(owners, new Set(["t:7", "t:8"]));
    const topic = { topic: "chatThings", station: S, thread: 7 };
    const stale = core.inner.store.get(topic) as { media: { words: string }[] };
    const sample = (phase: string, visits: number, sent: unknown[]) => {
      const live = core.inner.store.liveTopics().filter((t) => t.topic === "chatThings").map((t) => t.thread);
      const frames = host.emitted.map(([, m]) => ["id" in m ? m.id : null, "value" in m ? "value" : "delta" in m ? "delta" : "other"]);
      t.diagnostic(JSON.stringify({ phase, live, frames, visits: work.thingsVisited }));
      assert.equal(work.thingsVisited, visits);
      assert.deepEqual(frames, sent);
      apply(host, values);
      work.thingsVisited = 0;
    };
    Object.freeze(stale.media[0]);
    Object.freeze(stale.media);
    Object.freeze(stale);
    work.thingsVisited = 0;
    core.receive(ui, { id: 1, kind: "unsubscribe", unsubscribe: true });
    const active = () => core.inner.store.liveTopics().some((t) => t.topic === "chatThings" && t.thread === 7);
    assert.equal(active(), true);
    await host.time.pass(evicted ? EVICT_AFTER_MS + 1_000 : 100, evicted ? 100 : 5);
    sample("before queue", 0, []);
    assert.equal(active(), !evicted);
    assert.equal(core.inner.store.subscribed(topic), false);
    data.onOldMd = queue;
    for (const of of owners) queue(S, of, text);
    await host.time.pass(500, 10);
    // chatThings keeps its observer for one minute. During grace a
    // refresh reaches both observers, but only the subscribed client.
    sample("refreshed", evicted ? 1 : 2, [[2, "delta"]]);
    assert.equal(v(values, 2).media[0].words, "ready");
    open(3, 7);
    await host.time.pass(100, 5);
    sample("resubscribed", evicted ? 1 : 0, [[3, "value"]]);
    assert.equal(v(values, 3).media[0].words, "ready");
    assert.equal(stale.media[0].words, "waiting");
    data.putItems("entry", S, "7", [[101, message(101, true)]]);
    await host.time.pass(100, 5);
    apply(host, values);
    assert.equal(v(values, 3).media.length, 2);
    assert.equal(work.thingsVisited, 1);
    assert.equal(stale.media.length, 1);
  } finally {
    core.close();
  }
});

test("chat things append retains titles, last spelling and independent repeated link and pull frames", () => {
  const things = new Things();
  let seq = 0;
  const add = (href: string, title = href) => things.append([{ seq: ++seq, md: [["p", [["a", [title], { href }]]]] }]);
  const a = "https://example.com/a", b = "https://example.com/b";
  add(a, "first");
  add(b, "second");
  add("https://example.com/c", "third");
  add("https://github.com/Acme/App/pull/3");
  add("https://github.com/Acme/App/pull/4");
  const old = things.values();
  add(b);
  add(a);
  add(a, "latest");
  add("https://github.com/acme/APP/pull/3");
  const page = things.values();
  assert.deepEqual(page.links.map(({ title, count }) => [title, count]), [["latest", 3], ["second", 2], ["third", 1]]);
  assert.deepEqual(page.pulls.map(({ repository, count }) => [repository, count]), [["acme/APP", 2], ["Acme/App", 1]]);
  assert.deepEqual(old.links.map(({ title, count }) => [title, count]), [["third", 1], ["second", 1], ["first", 1]]);
  assert.equal(old.pulls[1]!.repository, "Acme/App");
});

test("chat things append follows held rows when the summary arrives first", async (t) => {
  const entries = Array.from({ length: 100 }, (_, i) => message(i + 1, true));
  const { core, host } = await started({
    ...base(), "GET /threads": [threadView(7, 100)],
    "GET /threads/7/entries?limit=50": { first: 1, last: 100, entries },
  });
  try {
    const ui = core.connect();
    const values = new Map();
    const data = core.inner.data;
    const read = async () => {
      await host.time.pass(100, 5);
      apply(host, values);
      return v(values, 1);
    };
    subscribe(core, ui, 1, { topic: "chatThings", station: S, thread: 7 });
    subscribe(core, ui, 2, { topic: "imageNear", station: S, thread: 7, path: "/shot.png" });
    const first = await read();
    assert.equal(first.media.length, 100);
    values.set(1, structuredClone(first));
    const freeze = (item: unknown): void => {
      if (item && typeof item === "object" && !Object.isFrozen(item)) {
        Object.freeze(item);
        for (const child of Object.values(item)) freeze(child);
      }
    };
    freeze(first);
    const published = core.inner.store.get({ topic: "chatThings", station: S, thread: 7 }) as { media: { seq: number }[] };
    freeze(published);
    const retained = structuredClone(published);
    const visits = [];
    for (let n = 101; n <= 105; n++) {
      work.thingsVisited = work.imageVisits = work.logRows = 0;
      if (n <= 103) {
        data.putThread(S, threadView(7, n === 103 ? 105 : n));
        const pending = await read();
        assert.equal(pending.whole, false);
        assert.equal(pending.media.length, n - 1);
      }
      data.putItems("entry", S, "7", [[n, message(n, true)]]);
      const page = await read();
      assert.equal(page.media.length, n);
      assert.equal(v(values, 2).count, n);
      assert.equal(page.whole, n < 103 || n === 105);
      visits.push([work.thingsVisited, work.imageVisits, work.logRows]);
    }
    assert.equal(first.media.length, 100);
    assert.equal(first.media[0].seq, 100);
    assert.deepEqual(published, retained);
    data.putItems("entry", S, "7", [[107, message(107, true)]]);
    assert.equal((await read()).whole, false);
    data.putItems("entry", S, "7", [[106, { thread: 7, n: 106, kind: "edit", target: 1, text: "removed", attachments: [] }]]);
    const filled = await read();
    assert.equal(filled.whole, true);
    assert.equal(filled.media.length, 105);
    assert.equal(filled.media.at(-1).seq, 2);
    assert.equal(v(values, 2).count, 105);
    t.diagnostic(JSON.stringify(visits));
    assert.deepEqual(visits.map(([things, images]) => [things, images]), Array.from({ length: 5 }, () => [1, 1]));
    assert.ok(visits.every(([, , rows]) => rows <= 2));
  } finally {
    core.close();
  }
});

test("chat things append imports keep synced rows and take the last new value", async () => {
  const { core } = await started();
  try {
    const db = core.inner.data.of(S)!;
    const row = (n: number, image: boolean, text: string) => ({ ...message(n, image), thread: 70, text });
    const synced = row(1, true, "synced");
    const last = row(2, true, "last");
    db.putLog("entry", S, "70", [[1, synced]]);
    await run(db.committed);
    const held = db.logRange("entry", S, "70", 1, 1);
    const before = db.thingsSnapshot(S, 70, 1);
    assert.deepEqual(db.logSpan("entry", S, "70"), { min: 1, max: 1, count: 1 });
    db.putLog("entry", S, "70", [
      [1, row(1, false, "first import")], [1, row(1, false, "second import")],
      [2, row(2, false, "first")], [2, last],
    ], null, true);
    await run(db.committed);
    assert.deepEqual([...held], [[1, synced]]);
    assert.deepEqual([...before.items().keys()], [1]);
    assert.deepEqual(db.logSpan("entry", S, "70"), { min: 1, max: 2, count: 2 });
    const expected = [[1, synced], [2, last]];
    assert.deepEqual([...db.logRange("entry", S, "70", 1, 2)], expected);
    assert.deepEqual([...db.logThings(S, 70, 2)], expected);
    assert.deepEqual(db.sql.all("SELECT json FROM entry WHERE station = ? AND thread = 70 ORDER BY n", [S]).map(([json]) => JSON.parse(json as string)), [synced, last]);
  } finally {
    core.close();
  }
});
